import { extractArticlePage, extractYouTubePage, seekVideoPage } from './lib/extractors.js';
import { listModels, rankModels, generate, probeModel, GeminiError } from './lib/gemini.js';
import { emptyStats, recordOutcome, planModels, backupAfterMs, pickProbes, raceModels, failureKind, describeModel } from './lib/models.js';
import { buildRequest, countWords, DEFAULT_STYLE } from './lib/prompt.js';
import { renderMarkdown, copySummary } from './lib/markdown.js';
import { readPdf, looksLikePdfUrl, PdfError } from './lib/pdf.js';
import { GEMINI_VOICES, rankTtsModels, BrowserReader } from './lib/tts.js';
import { Player } from './lib/player.js';

const $ = (id) => document.getElementById(id);
const VERSION = chrome.runtime.getManifest().version;

// When to give up on a model completely. A backup model starts much sooner than this (see lib/models.js),
// so these only matter when every model is slow. Measured live (Dec 2026): healthy models start writing within
// a few seconds; overloaded ones refuse at once (HTTP 503) or stay silent for minutes.
const TIMEOUTS = { connect: 20000, firstText: 60000, stall: 60000 };
const VIDEO_TIMEOUTS = { connect: 30000, firstText: 150000, stall: 60000 }; // Gemini watching a whole video
const SLOW_HINT_AFTER = 10000;

// When opened as a fallback window (no side panel support), the panel is tied to one tab.
const fixedTabId = Number(new URLSearchParams(location.search).get('tabId')) || null;

let myWindowId = null;
let view = { tabId: null, url: '', key: '', title: '' }; // the tab the panel is showing
let settingsOpen = false;
let pinned = null; // { tabId, url, key, source }: a summary shown instead of the tab's page
let lastRequestTs = 0;
let lastDetailsState = '';
const entries = new Map(); // key -> summary entry (in progress or finished)

/* ------------------------------------------------------------------ */
/* Helpers                                                              */
/* ------------------------------------------------------------------ */

function youTubeVideoId(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)youtube\.com$/.test(u.hostname)) return null;
    if (u.pathname === '/watch') return u.searchParams.get('v');
    const m = u.pathname.match(/^\/(?:shorts|live)\/([\w-]{11})/);
    return m ? m[1] : null;
  } catch { return null; }
}

// A short fingerprint of a selection, to key its summary.
function hashText(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// Which summary a request is for: the tab's page, a selection, or a link.
function keyForSource(source, tabUrl) {
  if (source?.type === 'selection') return `sel:${hashText(source.text)}`;
  if (source?.type === 'link') return keyFor(source.url);
  return keyFor(tabUrl);
}

function keyFor(url) {
  const id = youTubeVideoId(url);
  if (id) return `yt:${id}`;
  return (url || '').split('#')[0];
}

function canRead(url) {
  return /^https?:\/\//.test(url || '') &&
    !/^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/.test(url);
}

async function getSettings() {
  const { apiKey = '', model = 'auto', summaryStyle = '', includeComments = true, summaryLength = 'detailed' } =
    await chrome.storage.local.get(['apiKey', 'model', 'summaryStyle', 'includeComments', 'summaryLength']);
  // summaryStyle is '' while the default instructions are in use.
  return { apiKey: apiKey.trim(), model, summaryStyle, includeComments, summaryLength };
}

const fmtSecs = (ms) => {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const browserName = () => {
  const brands = navigator.userAgentData?.brands?.map((b) => `${b.brand} ${b.version}`).filter((b) => !/Not.A.Brand/i.test(b));
  return brands?.join(', ') || (navigator.userAgent.match(/Chrome\/[\d.]+/) || ['unknown'])[0];
};
const withTimeout = (promise, ms, message) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new UserError(message)), ms))]);

class UserError extends Error {}

/* ------------------------------------------------------------------ */
/* Progress log (shown live, and copyable for troubleshooting)          */
/* ------------------------------------------------------------------ */

function log(entry, msg) {
  entry.log.push({ t: Date.now() - entry.startedAt, msg });
  scheduleRender();
}

// A "stage" is what the status line shows, with a timer since it started.
function stage(entry, label, { slowHint = '' } = {}) {
  entry.stage = { label, since: Date.now(), slowHint };
  log(entry, label);
}

function detailsReport(entry) {
  const lines = [
    `Summarize This v${VERSION} · ${new Date(entry.startedAt).toLocaleString()} · ${browserName()}`,
    `Page: ${entry.url}`,
    '',
    ...(entry.log || []).map((l) => `[${(l.t / 1000).toFixed(1)}s] ${l.msg}`),
  ];
  if (entry.phase === 'working') lines.push(`[${((Date.now() - entry.startedAt) / 1000).toFixed(1)}s] (still running)`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Rendering                                                            */
/* ------------------------------------------------------------------ */

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

// Keep timers ticking while anything is in progress.
setInterval(() => {
  if ([...entries.values()].some((e) => e.phase === 'working')) scheduleRender();
}, 1000);

async function render() {
  $('view-settings').hidden = !settingsOpen;
  $('view-summary').hidden = settingsOpen;

  const entry = entries.get(view.key);
  const isYT = view.key.startsWith('yt:');
  $('page-title').textContent = entry?.title || view.title || '';
  $('page-title').title = entry?.title || view.title || '';
  const badge = $('kind-badge');
  badge.hidden = !entry && (!view.url || !canRead(view.url));
  badge.textContent = view.key.startsWith('sel:') ? 'Selection' : isYT ? 'Video' : entry?.kind === 'pdf' ? 'PDF' : 'Page';

  // Showing something other than this tab's page (a selection, a link, or one from Recent)
  const pinnedBar = $('pinned-bar');
  pinnedBar.hidden = !pinned;
  if (pinned) {
    const otherPage = entry?.url && keyFor(entry.url) !== keyFor(view.url) && !view.key.startsWith('sel:');
    $('pinned-label').textContent = view.key.startsWith('sel:') ? 'Summary of the text you selected.' : 'Summary of a linked page.';
    $('btn-open-pinned').hidden = !otherPage;
  }

  const working = entry?.phase === 'working';
  $('btn-run').disabled = working || (!pinned && !canRead(view.url));
  const done = entry?.phase === 'done' && !!entry.markdown;
  $('after-actions').hidden = !done;
  if (done) $('btn-length').textContent = entry.length === 'brief' ? 'More detail' : 'Make it shorter';
  $('btn-copy').disabled = !entry?.markdown || working;

  // Status line with timers
  $('status').hidden = !working;
  if (working && entry.stage) {
    const now = Date.now();
    const inStage = now - entry.stage.since;
    $('status-text').textContent = `${entry.stage.label}… ${fmtSecs(inStage)}`;
    $('status-total').textContent = now - entry.startedAt > inStage + 1000 ? `total ${fmtSecs(now - entry.startedAt)}` : '';
    const slow = entry.stage.slowHint && inStage > SLOW_HINT_AFTER;
    $('slow-hint').hidden = !slow;
    $('slow-hint').textContent = slow ? entry.stage.slowHint : '';
  }

  $('notice').hidden = !entry?.notice;
  $('notice').textContent = entry?.notice || '';
  $('error').hidden = !entry?.error;
  $('error-text').textContent = entry?.error || '';
  $('error-help').textContent = entry?.errorHelp || '';
  $('error-help').hidden = !entry?.errorHelp;

  $('summary').innerHTML = entry?.markdown ? renderMarkdown(entry.markdown, { timestamps: isYT }) : '';
  if (entry?.phase === 'done' && entry.markdown) player.load({ key: view.key, markdown: entry.markdown, title: entry.title });
  $('reader').hidden = !(entry?.phase === 'done' && entry.markdown) && !player.active;

  // Details: open while working or after an error, closed after success (user can toggle).
  const details = $('details');
  details.hidden = !entry?.log?.length;
  if (entry?.log?.length) {
    $('details-log').textContent = detailsReport(entry);
    const state = `${entry.key}|${entry.startedAt}|${entry.phase}`;
    if (state !== lastDetailsState) {
      details.open = entry.phase !== 'done';
      lastDetailsState = state;
    }
  }

  const meta = $('meta');
  if (entry?.phase === 'done' && entry.meta) {
    const m = entry.meta;
    const parts = [];
    if (m.sourceWords) parts.push(`${m.usesVideo ? '≈' : ''}${m.sourceWords.toLocaleString()} words → ${m.summaryWords.toLocaleString()}`);
    if (m.length === 'brief') parts.push('brief');
    if (m.source) parts.push(m.source);
    if (m.model) parts.push(m.model);
    if (m.seconds) parts.push(`${m.seconds}s`);
    meta.textContent = parts.join(' · ');
    meta.hidden = false;
  } else {
    meta.hidden = true;
  }

  // Empty state
  const empty = $('empty');
  if (!entry) {
    const { apiKey } = await getSettings();
    empty.hidden = false;
    if (!apiKey) {
      empty.innerHTML = `
        <h2>One-time setup (about 2 minutes)</h2>
        <ol>
          <li>Open <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Google AI Studio</a> and sign in with a Google account.</li>
          <li>Click <b>Create API key</b> and copy it. It's free.</li>
          <li>Paste it in Settings.</li>
        </ol>
        <button class="primary-btn" id="empty-open-settings">Open settings</button>`;
      $('empty-open-settings').onclick = () => openSettings();
    } else if (!canRead(view.url)) {
      empty.innerHTML = `<p>Extensions can't read this page (browser settings pages, the extension store, local
        files…). Open an article, a PDF or a YouTube video.</p>`;
    } else {
      const what = isYT ? 'video' : looksLikePdfUrl(view.url) ? 'PDF' : 'page';
      empty.innerHTML = `<p>Summarize this ${what} with the
        <b>↻</b> button above, the toolbar icon, or <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd>.
        You can also select text or a link, right-click it, and choose <b>Summarize</b>.</p>
        <button class="primary-btn" id="empty-run">Summarize ${what}</button>`;
      $('empty-run').onclick = () => summarize(view.tabId, { force: true });
    }
    if (apiKey) empty.append(recentList());
    const update = await updateNotice();
    if (update) empty.append(update);
  } else {
    empty.hidden = true;
  }
}

/* ------------------------------------------------------------------ */
/* History: finished summaries, kept across browser restarts (the 50 most recent) */
/* ------------------------------------------------------------------ */

// One storage key per summary ("sum:<page>"), so panels finishing at the same time don't clash.
async function loadCache() {
  const all = await chrome.storage.local.get(null);
  for (const [k, v] of Object.entries(all)) if (k.startsWith('sum:')) entries.set(v.key, v);
}

async function saveToCache(entry) {
  const { controller, ...plain } = entry;
  await chrome.storage.local.set({ [`sum:${entry.key}`]: { ...plain, savedAt: Date.now() } });
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith('sum:')).sort((a, b) => all[b].savedAt - all[a].savedAt);
  if (keys.length > 50) await chrome.storage.local.remove(keys.slice(50));
}

// The most recent summaries, shown under the Summarize button.
function recentList() {
  const box = document.createElement('div');
  const recent = [...entries.values()]
    .filter((e) => e.phase === 'done' && e.markdown && e.key !== view.key)
    .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))
    .slice(0, 8);
  if (!recent.length) return box;
  box.className = 'recent';
  box.innerHTML = '<h3>Recent summaries</h3><ul></ul>';
  for (const e of recent) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'recent-item';
    btn.textContent = e.title || e.url || 'Summary';
    btn.title = e.url || '';
    const when = document.createElement('span');
    when.textContent = e.savedAt ? new Date(e.savedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
    btn.append(when);
    btn.onclick = () => { pinned = { tabId: view.tabId, url: view.url, key: e.key }; syncToActiveTab(); };
    li.append(btn);
    box.querySelector('ul').append(li);
  }
  return box;
}

// Another tab's panel may finish a summary of the same page: show it here too.
chrome.storage.local.onChanged.addListener((changes) => {
  for (const [k, { newValue }] of Object.entries(changes)) {
    if (k.startsWith('sum:') && newValue && entries.get(newValue.key)?.phase !== 'working') {
      entries.set(newValue.key, newValue);
      if (newValue.key === view.key) scheduleRender();
    }
  }
});

/* ------------------------------------------------------------------ */
/* Models                                                               */
/* ------------------------------------------------------------------ */

async function rankedModels(apiKey, { refresh = false } = {}) {
  const { modelsCache } = await chrome.storage.local.get('modelsCache');
  if (!refresh && modelsCache?.forKey === apiKey.slice(-6) && Date.now() - modelsCache.ts < 24 * 3600e3) {
    return modelsCache.list;
  }
  const list = rankModels(await listModels(apiKey));
  await chrome.storage.local.set({ modelsCache: { ts: Date.now(), forKey: apiKey.slice(-6), list } });
  return list;
}

// What each model did recently (see lib/models.js). Kept per API key.
async function loadStats(apiKey) {
  const { modelStats } = await chrome.storage.local.get('modelStats');
  return modelStats?.forKey === apiKey.slice(-6) ? modelStats : { ...emptyStats(), forKey: apiKey.slice(-6) };
}

// Read, update, write, one at a time: a race reports a winner and a loser at the same moment, and two
// overlapping updates would otherwise lose one of them.
let statsQueue = Promise.resolve();
function noteOutcome(apiKey, model, outcome) {
  statsQueue = statsQueue.then(async () => {
    const stats = await loadStats(apiKey);
    recordOutcome(stats, model, outcome);
    await chrome.storage.local.set({ modelStats: stats });
  }).catch((e) => console.warn('Could not save the model record', e));
  return statsQueue;
}

function outcomeOfError(e) {
  if (!(e instanceof GeminiError) || !e.retryable) return null; // not the model's fault (bad key, blocked content…)
  return { type: 'fail', kind: failureKind(e), reason: e.timeout ? 'no answer' : e.status ? `HTTP ${e.status}` : 'error' };
}

async function modelPlan(settings) {
  const ranked = await rankedModels(settings.apiKey);
  if (!ranked.length) throw new UserError('No suitable Gemini models are available for this API key.');
  const stats = await loadStats(settings.apiKey);
  return { ranked, stats, order: planModels({ ranked, stats, fixed: settings.model }) };
}

// After a summary: quietly re-check better models that are new, haven't been seen in a while, or were set
// aside after failing, so a model that recovered moves back up. Never while you're waiting.
async function recheckInBackground(apiKey, ranked, usedModel) {
  const stats = await loadStats(apiKey);
  const probes = pickProbes({ ranked, stats, usedModel });
  await Promise.all(probes.map(async (model) => {
    const r = await probeModel(apiKey, model);
    const outcome = r.ok ? { type: 'ok', replyMs: r.replyMs, probe: true } : outcomeOfError(r.error);
    if (outcome) await noteOutcome(apiKey, model, { ...outcome, probe: true });
    console.info(`Background check of ${model}: ${r.ok ? `answered in ${(r.replyMs / 1000).toFixed(1)}s` : r.error.message}`);
  }));
}

/* ------------------------------------------------------------------ */
/* Summarize                                                            */
/* ------------------------------------------------------------------ */

// source: what to summarize instead of the tab's page: { type: 'selection', text, title, url } or { type: 'link', url, title }
// length: 'brief' | 'detailed' for this summary (default: the setting)
async function summarize(tabId, { force = false, resumed = false, source = null, length = null } = {}) {
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { return; }
  const key = keyForSource(source, tab.url);
  const existing = entries.get(key);
  if (source) showPinned(tab, key, source);
  if (existing?.phase === 'working') return;
  if (existing && existing.phase === 'done' && !force) return render();

  const settings = await getSettings();
  if (!settings.apiKey) { openSettings(); return; }

  const url = source?.type === 'link' ? source.url : source?.url || tab.url;
  const isYT = key.startsWith('yt:');
  const entry = {
    key, url, title: source?.title || (source ? '' : tab.title), phase: 'working', source,
    length: length || settings.summaryLength,
    markdown: '', notice: '', error: '', errorHelp: '', meta: null,
    log: [], startedAt: Date.now(), stage: null,
    controller: new AbortController(),
  };
  entries.set(key, entry);
  const signal = entry.controller.signal;
  if (key === view.key) player.stop();
  const heartbeat = startHeartbeat(key, tabId, { source, length });

  try {
    if (!source && !canRead(tab.url)) throw new UserError("Extensions can't read this page.");

    if (resumed) log(entry, 'The previous run was interrupted (the panel was closed or unloaded), so it was restarted');

    // 1. Read the page (or the selection, or the linked page)
    stage(entry, source?.type === 'selection' ? 'Reading the selection' : isYT ? 'Getting the transcript' : 'Reading the page');
    let page;
    if (source?.type === 'selection') {
      page = { kind: 'article', url, title: entry.title || 'Selected text', site: '', mainText: source.text, commentsText: '' };
    } else if (source?.type === 'link') {
      page = await readLink(source.url, isYT);
    } else {
      page = await readTab(tab, isYT);
    }
    if (!page) throw new UserError("Couldn't read this page (the page returned nothing).");
    if (page.error) throw new UserError(page.error);
    entry.title = page.title || entry.title;
    entry.kind = page.kind;

    if (page.kind === 'pdf') {
      log(entry, `PDF: "${page.title}", ${page.pages || '?'} pages, ${(page.pdfBase64.length * 0.75 / 1048576).toFixed(1)} MB`);
    } else if (isYT) {
      const words = page.transcript ? countWords(page.transcript.replace(/\[\d+(?::\d+)+\]/g, '')) : 0;
      log(entry, `Video: "${page.title}" by ${page.channel || '?'}, ${fmtSecs((page.durationSec || 0) * 1000)}`);
      log(entry, page.transcript
        ? `Transcript: via ${page.transcriptSource}, ${words.toLocaleString()} words`
        : 'Transcript: none found');
      log(entry, `Chapters: ${page.chapters?.length || 0} · comments: ${page.commentCount || 0}`);
    } else {
      log(entry, `Main text: ${countWords(page.mainText || '').toLocaleString()} words` +
        `${page.mainTruncated ? ' (truncated)' : ''} · comments: ${countWords(page.commentsText || '').toLocaleString()} words`);
    }
    if (page.notes?.length) log(entry, `Extraction notes: ${page.notes.join('; ')}`);

    // 2. Build the request
    const req = buildRequest(page, { style: settings.summaryStyle, includeComments: settings.includeComments, length: entry.length });
    if (!req) {
      const err = new UserError('Found almost no readable text on this page.');
      if (!source) err.help = 'If you can see the text, select it, right-click it, and choose "Summarize selection".';
      throw err;
    }
    log(entry, `Instructions: ${settings.summaryStyle ? `custom (${countWords(settings.summaryStyle)} words)` : 'default'}` +
      ` · comments: ${settings.includeComments ? 'on' : 'off'} · length: ${req.length}`);
    if (req.isPdf) log(entry, 'Sending the PDF itself to Gemini');
    if (req.usesVideo && page.durationSec > 45 * 60) {
      throw new UserError(
        "This video has no transcript (often the case for music or no-speech videos), and it's too long " +
        'for Gemini to watch directly on the free tier.');
    }
    if (req.usesVideo) {
      entry.notice = 'No transcript was available, so Gemini is watching the video directly. This is slower, ' +
        'uses more of the free quota, and may fail for very long videos.';
      log(entry, 'Sending the video itself to Gemini (no transcript)');
    }

    // 3. Ask Gemini: the best model for you right now, with a backup if it's slow (see lib/models.js)
    stage(entry, 'Choosing a model');
    const { ranked, stats, order } = await modelPlan(settings);
    log(entry, 'Model order: ' + order.slice(0, 4).map((o) => `${o.id} (${describeModel(stats, o.id)})`).join('; '));
    const waiting = [];
    const showWaiting = () => stage(entry, waiting.length > 1
      ? `Waiting for ${waiting[0]}, with ${waiting[1]} as backup` : `Waiting for ${waiting[0]}`, {
      slowHint: 'Free-tier models are sometimes slow or queued. If this one stays silent, another model is started ' +
        'in parallel and whichever writes first is used.',
    });
    let result;
    try {
      result = await raceModels({
        order: order.map((o) => o.id),
        signal,
        backupAfter: (model) => backupAfterMs(stats, model, { slowRequest: req.slow }),
        isFatal: (e) => !(e instanceof GeminiError) || !e.retryable,
        run: (model, sig, emit) => generate({
          apiKey: settings.apiKey, model, req, signal: sig,
          timeouts: req.slow ? VIDEO_TIMEOUTS : TIMEOUTS,
          onText: emit,
          onLog: (msg) => log(entry, `${model}: ${msg}`),
        }),
        onEvent: (ev) => {
          if (ev.type === 'restart') {
            waiting.push(ev.model);
            stage(entry, `Starting over with ${ev.model}`, {
              slowHint: 'The previous model broke off mid-answer, so its partial summary was discarded and another model is writing it from the start.',
            });
          } else if (ev.type === 'start' || ev.type === 'backup') {
            if (ev.type === 'backup') log(entry, `${waiting[0]} hasn't started writing yet, so ${ev.model} is started as a backup`);
            waiting.push(ev.model);
            showWaiting();
          } else if (ev.type === 'win') {
            entry.markdown = '';
            waiting.length = 0;
            stage(entry, `${ev.model} is writing`);
            noteOutcome(settings.apiKey, ev.model, { type: 'ok', replyMs: ev.ms });
          } else if (ev.type === 'text') {
            entry.markdown += ev.chunk;
            scheduleRender();
          } else if (ev.type === 'slow') {
            log(entry, `${ev.model}: stopped (no text after ${(ev.ms / 1000).toFixed(1)}s, the backup was faster)`);
            noteOutcome(settings.apiKey, ev.model, { type: 'slow', waitedMs: ev.ms });
          } else if (ev.type === 'fail') {
            const e = ev.error;
            log(entry, `✗ ${ev.model}: ${e.message}${e.raw && !e.message.includes(e.raw) ? ` [Gemini: ${e.raw}]` : ''}`);
            const outcome = outcomeOfError(e);
            if (outcome) noteOutcome(settings.apiKey, ev.model, outcome);
            if (ev.midAnswer) {
              // Half a summary isn't useful: clear it, and the next model starts over.
              entry.markdown = '';
              log(entry, `${ev.model} broke off mid-answer, so its partial summary was discarded`);
              scheduleRender();
            } else {
              const i = waiting.indexOf(ev.model);
              if (i >= 0) waiting.splice(i, 1);
              if (waiting.length) showWaiting();
            }
          }
        },
      });
    } catch (e) {
      if (!e.failures) throw e;
      const failures = e.failures.map((f) => f.error);
      const allLimits = failures.every((f) => f.status === 429);
      const overloaded = failures.every((f) => f.timeout || f.status === 503 || f.status === 500);
      const err = new UserError(
        allLimits ? 'All available Gemini models hit their free-tier limits.'
          : overloaded ? `Google's free Gemini models are overloaded right now (${failures.length} models tried; they either said "high demand" or never answered).`
            : `All ${failures.length} Gemini models failed. Last error: ${failures.at(-1)?.message}`);
      err.help = allLimits
        ? 'Per-minute limits reset within a minute; daily limits reset at midnight Pacific time. Try again later.'
        : overloaded
          ? "This is on Google's side and usually passes within minutes to an hour. Press ↻ to try again later."
          : 'Open the details below and copy them so the problem can be diagnosed.';
      throw err;
    }
    const usedModel = result.model;
    recheckInBackground(settings.apiKey, ranked, usedModel).catch((e) => console.warn('Background model check failed', e));

    entry.phase = 'done';
    entry.meta = {
      model: usedModel,
      sourceWords: req.sourceWords,
      usesVideo: req.usesVideo || req.isPdf, // the source length is an estimate
      length: req.length,
      summaryWords: (entry.markdown.match(/\S+/g) || []).length,
      seconds: Math.round((Date.now() - entry.startedAt) / 1000),
      source: page.kind === 'pdf' ? `PDF, ${page.pages || '?'} pages`
        : isYT ? (page.transcriptSource ? `from ${page.transcriptSource}` : 'from video') : '',
    };
    log(entry, `✓ Done with ${usedModel}: ${entry.meta.summaryWords} words`);
    await saveToCache(entry);
  } catch (e) {
    entry.phase = 'error';
    if (e.name === 'AbortError') {
      entry.error = entry.markdown ? 'Stopped. The summary below is incomplete.' : 'Stopped.';
      log(entry, 'Stopped by you');
    } else {
      console.error(e);
      entry.error = (e instanceof UserError || e instanceof GeminiError) ? e.message : `Unexpected error: ${e.message}`;
      if (entry.markdown) entry.error += ' The summary below is incomplete.';
      entry.errorHelp = e.help || (e instanceof GeminiError && e.status === 400
        ? 'Gemini rejected the request. Copy the details below so it can be fixed.' : '');
      log(entry, `✗ ${entry.error}${e.raw && !entry.error.includes(e.raw) ? ` [Gemini: ${e.raw}]` : ''}`);
      if (!(e instanceof UserError) && !(e instanceof GeminiError) && e.stack) log(entry, e.stack.split('\n').slice(0, 3).join(' | '));
    }
  } finally {
    delete entry.controller;
    heartbeat.stop();
    scheduleRender();
  }
}

// Reads the tab's page. PDFs are downloaded and sent to Gemini as they are.
async function readTab(tab, isYT) {
  if (!isYT && looksLikePdfUrl(tab.url)) {
    const pdf = await readPdfOrExplain(tab.url);
    if (pdf) return pdf;
  }
  try {
    const [res] = await withTimeout(
      chrome.scripting.executeScript({ target: { tabId: tab.id }, func: isYT ? extractYouTubePage : extractArticlePage }),
      45000, 'Reading the page took more than 45s and was stopped. Try reloading the page.');
    return res?.result;
  } catch (e) {
    if (e instanceof UserError) throw e;
    // The browser's PDF viewer can't be scripted: if this is a PDF without ".pdf" in its address, read the file.
    const pdf = isYT ? null : await readPdfOrExplain(tab.url).catch(() => null);
    if (pdf) return pdf;
    throw new UserError(`Couldn't read this page: ${e.message}`);
  }
}

async function readPdfOrExplain(url) {
  try {
    return await readPdf(url, { credentials: 'include' });
  } catch (e) {
    throw new UserError(e instanceof PdfError ? e.message : `Couldn't download the PDF: ${e.message}`);
  }
}

// Reads a linked page without leaving this one: PDFs are downloaded; other pages load in a background tab.
async function readLink(url, isYT) {
  if (!isYT && looksLikePdfUrl(url)) {
    const pdf = await readPdfOrExplain(url);
    if (pdf) return pdf;
  }
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await withTimeout(new Promise((resolve) => {
      const check = (id, info) => {
        if (id === tab.id && info.status === 'complete') { chrome.tabs.onUpdated.removeListener(check); resolve(); }
      };
      chrome.tabs.onUpdated.addListener(check);
    }), 30000, 'The linked page took more than 30s to load.');
    await new Promise((r) => setTimeout(r, 800)); // let pages that build their content with JavaScript finish
    const loaded = await chrome.tabs.get(tab.id);
    return await readTab(loaded, isYT);
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* Interrupted summaries                                                */
/* If the browser unloads a hidden panel mid-summary, the panel restarts the job when it comes back.  */
/* ------------------------------------------------------------------ */

// One storage key per job, so panels running in parallel never overwrite each other.
const jobKey = (key) => `job:${key}`;

function startHeartbeat(key, tabId, extra = {}) {
  const beat = () => chrome.storage.session.set({ [jobKey(key)]: { tabId, beat: Date.now(), ...extra } });
  beat();
  const timer = setInterval(beat, 2000);
  return {
    stop: () => { clearInterval(timer); return chrome.storage.session.remove(jobKey(key)); },
  };
}

async function resumeInterrupted() {
  const job = (await chrome.storage.session.get(jobKey(view.key)))[jobKey(view.key)];
  if (!job || entries.get(view.key)?.phase === 'working' || Date.now() - job.beat < 6000) return false;
  await summarize(view.tabId, { force: true, resumed: true, source: job.source || null, length: job.length || null });
  return true;
}

/* ------------------------------------------------------------------ */
/* Connection test (Settings → Test Gemini connection)                  */
/* ------------------------------------------------------------------ */

// Sends a tiny request to every model at once, records how each one did (so Automatic uses the result right
// away), and prints a report. Also runs quietly after you save a new key, so the first summary starts informed.
async function checkModels({ quiet = false } = {}) {
  const out = $('diag-out');
  const btn = $('btn-diagnose');
  const lines = [];
  const print = (s) => { lines.push(s); if (!quiet) out.textContent = lines.join('\n'); };
  if (!quiet) { out.hidden = false; $('btn-copy-diag').hidden = true; }
  btn.disabled = true;

  const apiKey = ($('api-key').value || (await getSettings()).apiKey).trim();
  print(`Summarize This v${VERSION} · ${new Date().toLocaleString()} · ${browserName()}`);
  if (!apiKey) { print('No API key entered.'); btn.disabled = false; return; }
  print(`API key: …${apiKey.slice(-4)} (${apiKey.length} characters)`);

  try {
    const ranked = await rankedModels(apiKey, { refresh: true });
    const before = await loadStats(apiKey);
    const toCheck = ranked.filter((r) => planModels({ ranked, stats: before }).find((p) => p.id === r.id)?.state !== 'unavailable').slice(0, 10);
    print(`Checking ${toCheck.length} models at once (one tiny request each)…`);
    const results = await Promise.all(toCheck.map(async (r) => ({ id: r.id, ...(await probeModel(apiKey, r.id)) })));
    print('');
    for (const r of results) {
      const outcome = r.ok ? { type: 'ok', replyMs: r.replyMs, probe: true } : outcomeOfError(r.error);
      if (outcome) await noteOutcome(apiKey, r.id, { ...outcome, probe: true });
      print(r.ok
        ? `✓ ${r.id.padEnd(30)} started writing in ${(r.replyMs / 1000).toFixed(1)}s`
        : `✗ ${r.id.padEnd(30)} ${r.error.message}${r.error.raw && !r.error.message.includes(r.error.raw) ? ` [Gemini: ${r.error.raw.slice(0, 160)}]` : ''}`);
    }
    const { model } = await getSettings();
    const { stats, order } = await modelPlan({ apiKey, model });
    print('');
    print(`Model setting: ${model === 'auto' ? 'Automatic' : model}`);
    print(`Next summary will use ${order[0].id}${order[1] ? `, with ${order[1].id} as backup if it's slow` : ''}.`);
    print('Order: ' + order.slice(0, 6).map((o) => `${o.id} (${describeModel(stats, o.id)})`).join('; '));
  } catch (e) {
    print(`✗ ${e.message}`);
    if (e.raw && !e.message.includes(e.raw)) print(`  Gemini said: ${e.raw}`);
  }

  const last = entries.get(view.key);
  if (last?.log?.length) {
    print('');
    print('--- Last summary attempt on the current tab ---');
    print(detailsReport(last));
  }
  if (!quiet) {
    print('');
    print('Done. Use "Copy report" to share it (it never contains your full API key).');
    $('btn-copy-diag').hidden = false;
  }
  btn.disabled = false;
  if (settingsOpen) updateModelHelp(await getSettings());
}

/* ------------------------------------------------------------------ */
/* Following the active tab                                             */
/* ------------------------------------------------------------------ */

async function syncToActiveTab() {
  let tab = null;
  if (fixedTabId) {
    tab = await chrome.tabs.get(fixedTabId).catch(() => null);
  } else {
    [tab] = await chrome.tabs.query({ active: true, windowId: myWindowId });
  }
  if (!tab) return null;
  // A selection, link or Recent summary stays on screen until you go to another page or tab.
  if (pinned && (pinned.tabId !== tab.id || pinned.url !== (tab.url || ''))) pinned = null;
  const newKey = pinned ? pinned.key : keyFor(tab.url || '');
  if (player.active && player.key !== newKey) player.stop(); // the page changed under the reader
  view = { tabId: tab.id, url: tab.url || '', key: newKey, title: tab.title || '' };
  scheduleRender();
  return tab;
}

function showPinned(tab, key, source) {
  pinned = { tabId: tab.id, url: tab.url || '', key, source };
  syncToActiveTab();
}

async function handleRequest(req) {
  if (!req || req.ts <= lastRequestTs || Date.now() - req.ts > 15000) return;
  if (fixedTabId ? req.tabId !== fixedTabId : req.windowId !== myWindowId) return;
  lastRequestTs = req.ts;
  settingsOpen = false;
  let source = req.source || null;
  if (source?.type === 'selection') {
    // The right-click menu gets the selection without line breaks: read it from the page when possible.
    try {
      const [res] = await chrome.scripting.executeScript({ target: { tabId: req.tabId }, func: () => String(getSelection()) });
      if (res?.result && res.result.trim().length >= source.text.trim().length * 0.8) source = { ...source, text: res.result.trim() };
    } catch { /* the menu's copy is fine */ }
  }
  await syncToActiveTab();
  await summarize(req.tabId, { source }); // shows the saved summary if there is one
}

/* ------------------------------------------------------------------ */
/* Settings                                                             */
/* ------------------------------------------------------------------ */

// The settings page has one Save button for everything. `savedForm` is what the form looked like when it was
// last loaded or saved, so Save is only enabled when something changed (and Back can warn about losing edits).
let savedForm = null;

function formValues() {
  return {
    apiKey: $('api-key').value.trim(),
    model: $('model').value || 'auto',
    includeComments: $('include-comments').checked,
    summaryLength: $('summary-length').value,
    summaryStyle: $('summary-style').value.trim(),
    readSource: $('read-source').value,
    readVoice: $('read-voice').value,
    readBrowserVoice: $('read-browser-voice').value,
  };
}

const sameForm = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isDirty = () => !!savedForm && !sameForm(formValues(), savedForm);

function updateSettingsState() {
  const style = $('summary-style').value.trim();
  const isDefault = !style || style === DEFAULT_STYLE.trim();
  $('style-badge').textContent = isDefault ? 'Default' : 'Custom';
  $('style-badge').classList.toggle('custom', !isDefault);
  $('btn-reset-style').disabled = isDefault;
  const dirty = isDirty();
  discardArmed = false;
  $('btn-save').disabled = !dirty;
  if (dirty) setSettingsMsg('Unsaved changes', '');
  else if ($('settings-msg').textContent.startsWith('Unsaved changes')) setSettingsMsg('', '');
}

function setSettingsMsg(text, kind) {
  const msg = $('settings-msg');
  msg.textContent = text;
  msg.className = `settings-msg ${kind || ''}`;
}

async function openSettings() {
  settingsOpen = true;
  const s = await getSettings();
  $('api-key').value = s.apiKey;
  $('include-comments').checked = s.includeComments;
  $('summary-length').value = s.summaryLength;
  $('summary-style').value = s.summaryStyle || DEFAULT_STYLE;
  setSettingsMsg('', '');
  savedForm = null;
  render();
  await fillVoiceSettings();
  await fillModelSelect(s, false);
  savedForm = formValues();
  updateSettingsState();
}

// Leaving settings with unsaved edits warns first; leaving again right after discards them.
// (A confirm() dialog isn't reliable inside a side panel.) Returns false if we stayed.
let discardArmed = false;
function leaveSettings() {
  if (settingsOpen && isDirty() && !discardArmed) {
    discardArmed = true;
    setSettingsMsg('Unsaved changes: click Save, or leave again to discard them.', 'bad');
    return false;
  }
  settingsOpen = false;
  savedForm = null;
  discardArmed = false;
  render();
  return true;
}

/* ------------------------------------------------------------------ */
/* Read aloud                                                           */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Update check: once a day, compare with the version on GitHub          */
/* ------------------------------------------------------------------ */

const REPO = 'MartinaPepiciello/SummarizeThis';
const newer = (a, b) => {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
};
async function latestVersion() {
  const { updateCheck } = await chrome.storage.local.get('updateCheck');
  if (updateCheck && Date.now() - updateCheck.ts < 24 * 3600e3) return updateCheck.latest;
  let latest = updateCheck?.latest || null;
  try {
    const res = await fetch(`https://raw.githubusercontent.com/${REPO}/main/manifest.json`, { cache: 'no-store' });
    if (res.ok) latest = (await res.json()).version || latest;
  } catch { /* offline: try again tomorrow */ }
  await chrome.storage.local.set({ updateCheck: { ts: Date.now(), latest } });
  return latest;
}
let latestPromise = null;
async function updateNotice() {
  latestPromise ||= latestVersion();
  const latest = await latestPromise;
  if (!latest || !newer(latest, VERSION)) return null;
  const p = document.createElement('p');
  p.className = 'update-note';
  p.innerHTML = `Version ${latest} is available (you have ${VERSION}).
    <a href="https://github.com/${REPO}#updating" target="_blank" rel="noopener">How to update</a>`;
  return p;
}

// The player (lib/player.js) reads the summary shown in this panel.
const player = new Player($('reader'), {
  settings: async () => {
    const [{ apiKey }, v] = await Promise.all([getSettings(), getVoiceSettings()]);
    return { apiKey, source: v.readSource, voice: v.readVoice, browserVoice: v.readBrowserVoice };
  },
  ttsModels: async (apiKey) => {
    const { ttsModels } = await chrome.storage.local.get('ttsModels');
    if (ttsModels?.forKey === apiKey.slice(-6) && Date.now() - ttsModels.ts < 24 * 3600e3) return ttsModels.list;
    const list = rankTtsModels(await listModels(apiKey));
    await chrome.storage.local.set({ ttsModels: { ts: Date.now(), forKey: apiKey.slice(-6), list } });
    return list;
  },
  onSpeed: (speed) => chrome.storage.local.set({ readSpeed: speed }),
  artwork: chrome.runtime.getURL('icons/icon128.png'),
});

async function getVoiceSettings() {
  const { readSource = 'gemini', readVoice = 'Kore', readBrowserVoice = '', readSpeed = 1 } =
    await chrome.storage.local.get(['readSource', 'readVoice', 'readBrowserVoice', 'readSpeed']);
  return { readSource, readVoice, readBrowserVoice, readSpeed: Number(readSpeed) };
}

async function fillVoiceSettings() {
  const v = await getVoiceSettings();
  $('read-source').value = v.readSource;
  const gv = $('read-voice');
  if (!gv.length) for (const [id, label] of GEMINI_VOICES) gv.add(new Option(label, id));
  gv.value = v.readVoice;
  const fill = () => {
    const bv = $('read-browser-voice');
    bv.length = 0;
    bv.add(new Option('Default voice', ''));
    for (const voice of BrowserReader.voices()) bv.add(new Option(`${voice.name} (${voice.lang})`, voice.name));
    bv.value = v.readBrowserVoice;
    // Voices arriving late isn't an edit by the user.
    if (savedForm) { savedForm.readBrowserVoice = bv.value; updateSettingsState(); }
  };
  fill();
  speechSynthesis.onvoiceschanged = fill; // voices load asynchronously
  toggleVoiceOpts();
}

function toggleVoiceOpts() {
  const gemini = $('read-source').value === 'gemini';
  $('read-gemini-opts').hidden = !gemini;
  $('read-browser-opts').hidden = gemini;
}

/* ------------------------------------------------------------------ */
/* Closing this tab's panel                                             */
/* ------------------------------------------------------------------ */

async function closePanel() {
  player.stop();
  if (fixedTabId && chrome.sidePanel) {
    try {
      if (chrome.sidePanel.close) await chrome.sidePanel.close({ tabId: fixedTabId });
      else await chrome.sidePanel.setOptions({ tabId: fixedTabId, enabled: false });
      return;
    } catch { /* fall through */ }
    try { await chrome.sidePanel.setOptions({ tabId: fixedTabId, enabled: false }); return; } catch { /* fall through */ }
  }
  window.close(); // fallback window mode
}

// "Automatic currently picks X": what the next summary would use, from the model records.
async function updateModelHelp(s) {
  try {
    const { stats, order } = await modelPlan({ ...s, model: 'auto' });
    const first = order[0];
    $('model-help').textContent = first.state === 'unknown'
      ? `Automatic will start with ${first.id} and learn which models answer fastest for you.`
      : `Automatic currently picks ${first.id} (${describeModel(stats, first.id)}).`;
  } catch (e) {
    $('model-help').textContent = `Couldn't load models: ${e.message}`;
  }
}

async function fillModelSelect(s, refresh) {
  const select = $('model');
  select.length = 1; // keep "Automatic"
  if (!s.apiKey) { $('model-help').textContent = 'Save a key to load the models available to you.'; return; }
  try {
    const list = await rankedModels(s.apiKey, { refresh });
    for (const m of list) select.add(new Option(`${m.label} (${m.id})`, m.id));
    await updateModelHelp(s);
  } catch (e) {
    $('model-help').textContent = `Couldn't load models: ${e.message}`;
  }
  if (s.model !== 'auto' && ![...select.options].some((o) => o.value === s.model)) {
    select.add(new Option(s.model, s.model));
  }
  select.value = s.model;
}

async function saveSettings() {
  const v = formValues();
  const before = savedForm || {};
  const keyChanged = v.apiKey !== before.apiKey;
  $('btn-save').disabled = true;

  // A new key is checked before anything is saved, so a typo doesn't replace a working key.
  if (v.apiKey && keyChanged) {
    setSettingsMsg('Checking key…', '');
    try {
      await rankedModels(v.apiKey, { refresh: true });
    } catch (e) {
      setSettingsMsg(e.message, 'bad');
      $('btn-save').disabled = false;
      return;
    }
  }

  // The default instructions are stored as '' so that future improvements to the default reach this user.
  const style = !v.summaryStyle || v.summaryStyle === DEFAULT_STYLE.trim() ? '' : v.summaryStyle;
  if (!style) $('summary-style').value = DEFAULT_STYLE; // an emptied box goes back to the default
  await chrome.storage.local.set({
    apiKey: v.apiKey,
    model: v.model,
    includeComments: v.includeComments,
    summaryLength: v.summaryLength,
    summaryStyle: style,
    readSource: v.readSource,
    readVoice: v.readVoice,
    readBrowserVoice: v.readBrowserVoice,
  });
  if (keyChanged) await fillModelSelect({ apiKey: v.apiKey, model: v.model }, false);
  if (keyChanged && v.apiKey) {
    checkModels({ quiet: true }).then(() => {
      if ($('settings-msg').textContent.startsWith('Saved. The key works.')) setSettingsMsg('Saved. The key works.', 'ok');
    });
  }
  savedForm = formValues();
  updateSettingsState();

  const summaryChanged = v.includeComments !== before.includeComments || v.summaryLength !== before.summaryLength ||
    (style || DEFAULT_STYLE.trim()) !== (before.summaryStyle || DEFAULT_STYLE.trim());
  setSettingsMsg(
    !v.apiKey ? 'Saved. Add an API key to start summarizing.'
      : keyChanged ? 'Saved. The key works. Checking which models answer fastest…'
      : summaryChanged ? 'Saved. Click ↻ to re-summarize a page with the new settings.'
      : 'Saved.',
    v.apiKey ? 'ok' : '');
}

/* ------------------------------------------------------------------ */
/* Wiring                                                               */
/* ------------------------------------------------------------------ */

async function copyWithFeedback(button, text, label) {
  await navigator.clipboard.writeText(text);
  const old = button.textContent;
  button.textContent = 'Copied!';
  setTimeout(() => { button.textContent = label || old; }, 1200);
}

// ↻ summarizes again whatever is shown: this page, or the selection or link on screen.
const shownSource = () => entries.get(view.key)?.source || pinned?.source || null;
$('btn-run').onclick = () => { if (leaveSettings()) summarize(view.tabId, { force: true, source: shownSource() }); };
$('btn-length').onclick = () => {
  const entry = entries.get(view.key);
  if (entry) summarize(view.tabId, { force: true, source: shownSource(), length: entry.length === 'brief' ? 'detailed' : 'brief' });
};
$('btn-unpin').onclick = () => { pinned = null; syncToActiveTab(); };
$('btn-open-pinned').onclick = () => {
  const entry = entries.get(view.key);
  if (entry?.url) chrome.tabs.update(view.tabId, { url: entry.url });
};
$('btn-close').onclick = closePanel;
$('read-source').onchange = toggleVoiceOpts;
$('btn-settings').onclick = () => (settingsOpen ? leaveSettings() : openSettings());
$('btn-cancel-settings').onclick = leaveSettings;
$('btn-save').onclick = saveSettings;
$('view-settings').addEventListener('input', updateSettingsState);
$('view-settings').addEventListener('change', updateSettingsState);
$('btn-reset-style').onclick = () => {
  $('summary-style').value = DEFAULT_STYLE;
  updateSettingsState();
};
$('btn-diagnose').onclick = () => checkModels();
$('btn-copy-diag').onclick = () => copyWithFeedback($('btn-copy-diag'), $('diag-out').textContent, 'Copy report');
$('btn-copy-details').onclick = () => {
  const entry = entries.get(view.key);
  if (entry) copyWithFeedback($('btn-copy-details'), detailsReport(entry), 'Copy details');
};
$('btn-show-key').onclick = () => {
  const input = $('api-key');
  input.type = input.type === 'password' ? 'text' : 'password';
  $('btn-show-key').textContent = input.type === 'password' ? 'Show' : 'Hide';
};
$('btn-stop').onclick = () => entries.get(view.key)?.controller?.abort();
$('btn-copy').onclick = async () => {
  const entry = entries.get(view.key);
  if (!entry?.markdown) return;
  await copySummary(entry);
  const btn = $('btn-copy');
  btn.title = 'Copied!';
  btn.style.color = 'var(--accent)';
  setTimeout(() => { btn.title = 'Copy summary'; btn.style.color = ''; }, 1200);
};

// Clicking a [12:34] timestamp jumps the video there.
$('summary').addEventListener('click', (e) => {
  const a = e.target.closest('a.ts');
  if (!a) return;
  e.preventDefault();
  const t = Number(a.dataset.t);
  if (pinned) {
    const id = view.key.startsWith('yt:') ? view.key.slice(3) : null;
    if (id) chrome.tabs.create({ url: `https://www.youtube.com/watch?v=${id}&t=${t}s` });
    return;
  }
  chrome.scripting.executeScript({ target: { tabId: view.tabId }, func: seekVideoPage, args: [t] }).catch(() => {});
});

chrome.tabs.onActivated.addListener(({ windowId }) => {
  if (!fixedTabId && windowId === myWindowId) syncToActiveTab();
});
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (tabId === view.tabId && (info.url || info.title)) syncToActiveTab();
});
chrome.storage.session.onChanged.addListener((changes) => {
  if (changes.request?.newValue) handleRequest(changes.request.newValue);
});

(async function init() {
  myWindowId = (await chrome.windows.getCurrent()).id;
  await loadCache();
  await syncToActiveTab();
  player.setSpeed((await getVoiceSettings()).readSpeed);
  const { request } = await chrome.storage.session.get('request');
  const handled = request && request.tabId === view.tabId && Date.now() - request.ts < 15000;
  if (handled) await handleRequest(request);
  else await resumeInterrupted();
  render();
})();
