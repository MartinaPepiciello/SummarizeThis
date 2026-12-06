import { extractArticlePage, extractYouTubePage, seekVideoPage } from './lib/extractors.js';
import { listModels, rankModels, streamGenerate, thinkingConfigFor, GeminiError } from './lib/gemini.js';
import { buildRequest, countWords } from './lib/prompt.js';
import { renderMarkdown } from './lib/markdown.js';
import { GEMINI_VOICES, rankTtsModels, speechChunks, GeminiReader, BrowserReader } from './lib/tts.js';

const $ = (id) => document.getElementById(id);
const VERSION = chrome.runtime.getManifest().version;

// How long to wait before giving up on a model and trying the next one.
// Measured live (Dec 2026): healthy models start replying within ~2s even for a 30-minute video;
// overloaded ones either refuse at once (HTTP 503) or stay silent for minutes.
const TIMEOUTS = { connect: 20000, firstText: 120000, stall: 60000 };
const SLOW_HINT_AFTER = 10000;

// When opened as a fallback window (no side panel support), the panel is tied to one tab.
const fixedTabId = Number(new URLSearchParams(location.search).get('tabId')) || null;

let myWindowId = null;
let view = { tabId: null, url: '', key: '', title: '' }; // the tab the panel is showing
let settingsOpen = false;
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
  const { apiKey = '', model = 'auto' } = await chrome.storage.local.get(['apiKey', 'model']);
  return { apiKey: apiKey.trim(), model };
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
  badge.hidden = !view.url || !canRead(view.url);
  badge.textContent = isYT ? 'Video' : 'Page';

  const working = entry?.phase === 'working';
  $('btn-run').disabled = working || !canRead(view.url);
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
  $('reader').hidden = !(entry?.phase === 'done' && entry.markdown) && !reader;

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
      empty.innerHTML = `<p>Extensions can't read this page (browser pages, the extension store, the built-in PDF viewer…).
        Open an article or a YouTube video.</p>`;
    } else {
      empty.innerHTML = `<p>Summarize ${isYT ? 'this video' : 'this page'} with the
        <b>↻</b> button above, the toolbar icon, or <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd>.</p>
        <button class="primary-btn" id="empty-run">Summarize ${isYT ? 'video' : 'page'}</button>`;
      $('empty-run').onclick = () => summarize(view.tabId, { force: true });
    }
  } else {
    empty.hidden = true;
  }
}

/* ------------------------------------------------------------------ */
/* Cache (survives closing/reopening the panel, cleared when the browser closes) */
/* ------------------------------------------------------------------ */

// One storage key per summary ("sum:<page>"), so panels finishing at the same time don't clash.
async function loadCache() {
  const all = await chrome.storage.session.get(null);
  for (const [k, v] of Object.entries(all)) if (k.startsWith('sum:')) entries.set(v.key, v);
}

async function saveToCache(entry) {
  const { controller, ...plain } = entry;
  await chrome.storage.session.set({ [`sum:${entry.key}`]: { ...plain, savedAt: Date.now() } });
  const all = await chrome.storage.session.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith('sum:')).sort((a, b) => all[b].savedAt - all[a].savedAt);
  if (keys.length > 40) await chrome.storage.session.remove(keys.slice(40));
}

// Another tab's panel may finish a summary of the same page: show it here too.
chrome.storage.session.onChanged.addListener((changes) => {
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

// Models that recently failed are tried last for a while, so a congested model only costs a wait once.
async function getModelHealth() {
  const { modelHealth = {} } = await chrome.storage.local.get('modelHealth');
  const now = Date.now();
  for (const k of Object.keys(modelHealth)) if (modelHealth[k].until < now) delete modelHealth[k];
  return modelHealth;
}

async function recordModelResult(model, error) {
  const health = await getModelHealth();
  if (!error) {
    delete health[model];
  } else {
    const raw = error.raw || '';
    let ms = 0;
    if (error.status === 404 || /limit:\s*0\b/.test(raw)) ms = 24 * 3600e3;           // not usable with this key
    else if (error.status === 429) ms = /per.?day|PerDay/i.test(raw) ? 6 * 3600e3 : 60e3; // daily vs per-minute limit
    else if (error.timeout || error.status >= 500) ms = 10 * 60e3;                       // overloaded
    if (!ms) return;
    health[model] = { until: Date.now() + ms, at: Date.now(), reason: error.message };
  }
  await chrome.storage.local.set({ modelHealth: health });
}

// Fallback order: two strong Flash models, then alternate with lighter Flash-Lite ones. When the free tier
// is congested the big models tend to fail together, while the Lite ones still answer within seconds.
async function modelsToTry(settings, entry = null, n = 5) {
  const all = (await rankedModels(settings.apiKey)).map((m) => m.id);
  if (!all.length) throw new UserError('No suitable Gemini models are available for this API key.');
  const health = await getModelHealth();
  const ranked = all.filter((id) => !health[id]);
  const benched = all.filter((id) => health[id]);

  const flash = ranked.filter((id) => /flash/.test(id) && !/lite/.test(id));
  const lite = ranked.filter((id) => /lite/.test(id));
  const mixed = [...flash.slice(0, 2)];
  for (let i = 0; i < ranked.length; i++) {
    if (lite[i]) mixed.push(lite[i]);
    if (flash[i + 2]) mixed.push(flash[i + 2]);
  }
  for (const id of ranked) if (!mixed.includes(id)) mixed.push(id);
  mixed.push(...benched); // still worth a try if everything else fails

  if (benched.length && entry) {
    log(entry, 'Trying last (failed recently): ' + benched.map((id) =>
      `${id} (${Math.round((Date.now() - health[id].at) / 60000)} min ago)`).join(', '));
  }
  // A model you picked goes first, unless it failed in the last few minutes; then it is tried right after
  // the first healthy fallback, so an overloaded favourite doesn't cost a wait on every summary.
  let order = mixed;
  if (settings.model !== 'auto') {
    const rest = mixed.filter((id) => id !== settings.model);
    order = health[settings.model] ? [rest[0], settings.model, ...rest.slice(1)].filter(Boolean) : [settings.model, ...rest];
    if (health[settings.model] && entry) log(entry, `Your chosen model ${settings.model} failed recently, so it goes second`);
  }
  return order.slice(0, n);
}

/**
 * Runs one model, streaming text into onText. Handles the "this model doesn't accept the
 * thinking setting" case by retrying once without it.
 */
async function runModel({ entry, apiKey, model, req, signal, onText, timeouts = TIMEOUTS }) {
  const thinking = thinkingConfigFor(model);
  const attempts = thinking ? [{ ...req.generationConfig, thinkingConfig: thinking }, req.generationConfig] : [req.generationConfig];
  for (let i = 0; i < attempts.length; i++) {
    const config = attempts[i];
    const tag = config.thinkingConfig ? `, thinking: ${config.thinkingConfig.thinkingLevel || config.thinkingConfig.thinkingBudget + ' tokens'}` : '';
    stage(entry, `Waiting for ${model} to answer`, {
      slowHint: `Still no answer. If nothing arrives within ${timeouts.connect / 1000}s of sending, this model is skipped and the next one is tried.`,
    });
    log(entry, `Request: ~${req.approxTokens.toLocaleString()} input tokens${tag}`);
    try {
      for await (const chunk of streamGenerate({
        apiKey, model, system: req.system, parts: req.parts, generationConfig: config, signal, timeouts,
        onProgress: (ev) => {
          if (ev.type === 'connected') {
            log(entry, `Connected: HTTP ${ev.status} after ${(ev.ms / 1000).toFixed(1)}s`);
            stage(entry, `${model} is reading`, {
              slowHint: `Gemini accepted the request but hasn't started writing. Free-tier requests are sometimes slow or queued. After ${timeouts.firstText / 1000}s this model is skipped and the next one is tried.`,
            });
          } else if (ev.type === 'thinking') {
            stage(entry, `${model} is thinking`, {
              slowHint: `The model is reasoning before it writes. After ${timeouts.firstText / 1000}s in total without text, it is skipped.`,
            });
          } else if (ev.type === 'text') {
            stage(entry, `${model} is writing`);
          } else if (ev.type === 'done') {
            const u = ev.usage || {};
            log(entry, `Finished: reason ${ev.finish || 'none'}` +
              (u.promptTokenCount ? `, ${u.promptTokenCount.toLocaleString()} input tokens` : '') +
              (u.candidatesTokenCount ? `, ${u.candidatesTokenCount.toLocaleString()} output tokens` : '') +
              (u.thoughtsTokenCount ? `, ${u.thoughtsTokenCount.toLocaleString()} thinking tokens` : ''));
          }
        },
      })) {
        onText(chunk);
      }
      return;
    } catch (e) {
      const thinkingRejected = e instanceof GeminiError && e.status === 400 && i === 0 && attempts.length > 1 && /think/i.test(e.raw);
      if (thinkingRejected) {
        log(entry, `${model} doesn't accept the thinking setting (${e.raw}); retrying without it`);
        continue;
      }
      throw e;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Summarize                                                            */
/* ------------------------------------------------------------------ */

async function summarize(tabId, { force = false, resumed = false } = {}) {
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { return; }
  const key = keyFor(tab.url);
  const existing = entries.get(key);
  if (existing?.phase === 'working') return;
  if (existing && existing.phase === 'done' && !force) return render();

  const settings = await getSettings();
  if (!settings.apiKey) { openSettings(); return; }

  const isYT = key.startsWith('yt:');
  const entry = {
    key, url: tab.url, title: tab.title, phase: 'working',
    markdown: '', notice: '', error: '', errorHelp: '', meta: null,
    log: [], startedAt: Date.now(), stage: null,
    controller: new AbortController(),
  };
  entries.set(key, entry);
  const signal = entry.controller.signal;
  if (key === view.key) stopReading();
  const heartbeat = startHeartbeat(key, tabId);

  try {
    if (!canRead(tab.url)) throw new UserError("Extensions can't read this page.");

    if (resumed) log(entry, 'The previous run was interrupted (the panel was closed or unloaded), so it was restarted');

    // 1. Read the page
    stage(entry, isYT ? 'Getting the transcript' : 'Reading the page');
    let page;
    try {
      const [res] = await withTimeout(
        chrome.scripting.executeScript({ target: { tabId }, func: isYT ? extractYouTubePage : extractArticlePage }),
        45000, 'Reading the page took more than 45s and was stopped. Try reloading the page.');
      page = res?.result;
    } catch (e) {
      if (e instanceof UserError) throw e;
      throw new UserError(`Couldn't read this page: ${e.message}`);
    }
    if (!page) throw new UserError("Couldn't read this page (the page returned nothing).");
    if (page.error) throw new UserError(page.error);
    entry.title = page.title || entry.title;

    if (isYT) {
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
    const req = buildRequest(page);
    if (!req) throw new UserError('Found almost no readable text on this page.');
    req.approxTokens = Math.round(
      (req.system.length + req.parts.reduce((n, p) => n + (p.text?.length || 0), 0)) / 4) +
      (req.usesVideo ? Math.round((page.durationSec || 0) * 100) : 0);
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

    // 3. Ask Gemini, falling back to the next model on limits, outages or timeouts
    stage(entry, 'Choosing a model');
    const models = await modelsToTry(settings, entry);
    log(entry, `Models to try, in order: ${models.join(', ')}`);
    const failures = [];
    let usedModel = null;
    for (const model of models) {
      entry.markdown = '';
      try {
        await runModel({
          entry, apiKey: settings.apiKey, model, req, signal,
          onText: (chunk) => { entry.markdown += chunk; scheduleRender(); },
        });
        usedModel = model;
        recordModelResult(model, null);
        break;
      } catch (e) {
        if (e instanceof GeminiError) recordModelResult(model, e);
        if (e instanceof GeminiError && e.retryable && !entry.markdown) {
          log(entry, `✗ ${e.message}${e.raw && !e.message.includes(e.raw) ? ` [Gemini: ${e.raw}]` : ''}`);
          failures.push({ model, e });
          continue;
        }
        throw e;
      }
    }
    if (usedModel && /lite/.test(usedModel) && failures.some((f) => !/lite/.test(f.model))) {
      entry.notice = (entry.notice ? entry.notice + ' ' : '') +
        `The main Gemini models were busy, so the lighter ${usedModel} wrote this. It may be a little less ` +
        'detailed; press ↻ later for a fuller summary.';
    }
    if (!usedModel) {
      const allLimits = failures.every((f) => f.e.status === 429);
      const overloaded = failures.every((f) => f.e.timeout || f.e.status === 503 || f.e.status === 500);
      const err = new UserError(
        allLimits ? 'All available Gemini models hit their free-tier limits.'
          : overloaded ? `Google's free Gemini models are overloaded right now (${failures.length} models tried; they either said "high demand" or never answered).`
            : `All ${failures.length} Gemini models failed. Last error: ${failures.at(-1)?.e.message}`);
      err.help = allLimits
        ? 'Per-minute limits reset within a minute; daily limits reset at midnight Pacific time. Try again later.'
        : overloaded
          ? 'This is on Google\'s side and usually passes within minutes to an hour. Press ↻ to try again later. You can also pick a specific (e.g. "Lite") model in Settings.'
          : 'Open the details below and copy them so the problem can be diagnosed.';
      throw err;
    }

    entry.phase = 'done';
    entry.meta = {
      model: usedModel,
      sourceWords: req.sourceWords,
      usesVideo: req.usesVideo,
      summaryWords: (entry.markdown.match(/\S+/g) || []).length,
      seconds: Math.round((Date.now() - entry.startedAt) / 1000),
      source: isYT ? (page.transcriptSource ? `from ${page.transcriptSource}` : 'from video') : '',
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

/* ------------------------------------------------------------------ */
/* Interrupted summaries                                                */
/* If the browser unloads a hidden panel mid-summary, the panel restarts the job when it comes back.  */
/* ------------------------------------------------------------------ */

// One storage key per job, so panels running in parallel never overwrite each other.
const jobKey = (key) => `job:${key}`;

function startHeartbeat(key, tabId) {
  const beat = () => chrome.storage.session.set({ [jobKey(key)]: { tabId, beat: Date.now() } });
  beat();
  const timer = setInterval(beat, 2000);
  return {
    stop: () => { clearInterval(timer); return chrome.storage.session.remove(jobKey(key)); },
  };
}

async function resumeInterrupted() {
  const job = (await chrome.storage.session.get(jobKey(view.key)))[jobKey(view.key)];
  if (!job || entries.get(view.key)?.phase === 'working' || Date.now() - job.beat < 6000) return false;
  await summarize(view.tabId, { force: true, resumed: true });
  return true;
}

/* ------------------------------------------------------------------ */
/* Connection test (Settings → Test Gemini connection)                  */
/* ------------------------------------------------------------------ */

const TEST_TEXT = `In 1854, John Snow traced a cholera outbreak in London's Soho district to a single water pump on Broad Street.
At the time, most doctors believed cholera spread through "miasma", or bad air. Snow mapped every death in the area
and showed that they clustered around the pump, while workers at a nearby brewery, who drank beer instead of water,
were largely spared. He persuaded local officials to remove the pump's handle, and new cases fell. His work is now
seen as a founding moment of epidemiology, although germ theory was not widely accepted until decades later.`;

async function runDiagnostics() {
  const out = $('diag-out');
  const btn = $('btn-diagnose');
  const lines = [];
  const print = (s) => { lines.push(s); out.textContent = lines.join('\n'); };
  out.hidden = false;
  $('btn-copy-diag').hidden = true;
  btn.disabled = true;

  const apiKey = ($('api-key').value || (await getSettings()).apiKey).trim();
  print(`Summarize This v${VERSION} · ${new Date().toLocaleString()} · ${browserName()}`);
  if (!apiKey) { print('No API key entered.'); btn.disabled = false; return; }
  print(`API key: …${apiKey.slice(-4)} (${apiKey.length} characters)`);

  try {
    let t = Date.now();
    const list = await rankedModels(apiKey, { refresh: true });
    print(`Model list: OK in ${((Date.now() - t) / 1000).toFixed(1)}s, ${list.length} usable models`);
    print(`Ranked: ${list.slice(0, 6).map((m) => m.id).join(', ')}${list.length > 6 ? ', …' : ''}`);
    const { model } = await getSettings();
    print(`Model setting: ${model}`);

    const req = {
      system: 'You summarize text accurately and concisely.',
      parts: [{ text: `Summarize this in 3 short bullet points:\n\n${TEST_TEXT}` }],
      generationConfig: {},
      approxTokens: 150,
    };
    const toTest = await modelsToTry({ apiKey, model }, null, 3);
    for (const m of toTest) {
      print('');
      print(`Testing ${m}…`);
      const entry = { log: [], startedAt: Date.now(), stage: null };
      let text = '';
      t = Date.now();
      try {
        await runModel({
          entry, apiKey, model: m, req, signal: undefined,
          timeouts: { connect: 30000, firstText: 60000, stall: 30000 },
          onText: (c) => { text += c; },
        });
        for (const l of entry.log) print(`  [${(l.t / 1000).toFixed(1)}s] ${l.msg}`);
        print(`  ✓ OK in ${((Date.now() - t) / 1000).toFixed(1)}s, ${countWords(text)} words: "${text.replace(/\s+/g, ' ').slice(0, 90)}…"`);
      } catch (e) {
        for (const l of entry.log) print(`  [${(l.t / 1000).toFixed(1)}s] ${l.msg}`);
        print(`  ✗ FAILED after ${((Date.now() - t) / 1000).toFixed(1)}s: ${e.message}`);
        if (e.raw && !e.message.includes(e.raw)) print(`    Gemini said: ${e.raw}`);
      }
    }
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
  print('');
  print('Done. Use "Copy report" and paste it where you need it (the report never contains your full API key).');
  $('btn-copy-diag').hidden = false;
  btn.disabled = false;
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
  const newKey = keyFor(tab.url || '');
  if (reader && readerKey !== newKey) stopReading(); // the page changed under the reader
  view = { tabId: tab.id, url: tab.url || '', key: newKey, title: tab.title || '' };
  scheduleRender();
  return tab;
}

async function handleRequest(req) {
  if (!req || req.ts <= lastRequestTs || Date.now() - req.ts > 15000) return;
  if (fixedTabId ? req.tabId !== fixedTabId : req.windowId !== myWindowId) return;
  lastRequestTs = req.ts;
  settingsOpen = false;
  await syncToActiveTab();
  await summarize(req.tabId); // shows the cached summary if there is one
}

/* ------------------------------------------------------------------ */
/* Settings                                                             */
/* ------------------------------------------------------------------ */

async function openSettings() {
  settingsOpen = true;
  const s = await getSettings();
  $('api-key').value = s.apiKey;
  $('settings-msg').hidden = true;
  render();
  fillVoiceSettings();
  await fillModelSelect(s, false);
}

/* ------------------------------------------------------------------ */
/* Read aloud                                                           */
/* ------------------------------------------------------------------ */

let reader = null;        // the active GeminiReader / BrowserReader, if any
let readerKey = null;     // which summary it is reading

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

async function saveVoiceSettings() {
  await chrome.storage.local.set({
    readSource: $('read-source').value,
    readVoice: $('read-voice').value,
    readBrowserVoice: $('read-browser-voice').value,
  });
  const btn = $('btn-save-voice');
  btn.textContent = 'Saved';
  setTimeout(() => { btn.textContent = 'Save voice'; }, 1200);
}

function setReadUI({ label, active, stopVisible, status }) {
  $('btn-read-label').textContent = label;
  $('btn-read').classList.toggle('active', !!active);
  $('btn-read-stop').hidden = !stopVisible;
  $('read-status').textContent = status || '';
}

function stopReading() {
  reader?.stop();
  reader = null;
  readerKey = null;
  setReadUI({ label: 'Read aloud', active: false, stopVisible: false, status: '' });
  scheduleRender();
}

async function startReading() {
  const entry = entries.get(view.key);
  if (!entry?.markdown) return;
  const chunks = speechChunks(entry.markdown);
  if (!chunks.length) return;
  const v = await getVoiceSettings();
  const speed = Number($('read-speed').value) || 1;
  readerKey = view.key;

  const onState = (s) => {
    if (reader !== thisReader) return; // an old reader that was replaced
    const part = s.total > 1 && s.index != null ? ` (part ${s.index + 1} of ${s.total})` : '';
    if (s.status === 'preparing') {
      setReadUI({ label: 'Preparing…', active: true, stopVisible: true, status: `Making audio with ${s.model}${part}…` });
    } else if (s.status === 'playing') {
      setReadUI({ label: 'Pause', active: true, stopVisible: true, status: `Reading with ${s.model || 'voice'}${part}` });
    } else if (s.status === 'paused') {
      setReadUI({ label: 'Resume', active: false, stopVisible: true, status: 'Paused' });
    } else if (s.status === 'done') {
      stopReading();
    } else if (s.status === 'error') {
      if (thisReader instanceof GeminiReader) {
        // Natural voices failed: carry on from the same part with the browser's voice.
        const from = s.index || 0;
        thisReader = reader = new BrowserReader({ voiceName: v.readBrowserVoice, speed, onState });
        reader.start(chunks.slice(from));
        $('read-status').textContent = `Natural voice unavailable (${s.message}). Using the browser voice instead.`;
      } else {
        setReadUI({ label: 'Read aloud', active: false, stopVisible: false, status: s.message });
        reader = null;
      }
    }
  };

  let thisReader;
  if (v.readSource === 'gemini') {
    const { apiKey } = await getSettings();
    let models = [];
    try {
      const { ttsModels } = await chrome.storage.local.get('ttsModels');
      models = ttsModels?.forKey === apiKey.slice(-6) && Date.now() - ttsModels.ts < 24 * 3600e3 ? ttsModels.list : null;
      if (!models) {
        models = rankTtsModels(await listModels(apiKey));
        await chrome.storage.local.set({ ttsModels: { ts: Date.now(), forKey: apiKey.slice(-6), list: models } });
      }
    } catch { models = []; }
    thisReader = reader = models.length
      ? new GeminiReader({ apiKey, models, voice: v.readVoice, speed, onState })
      : new BrowserReader({ voiceName: v.readBrowserVoice, speed, onState });
  } else {
    thisReader = reader = new BrowserReader({ voiceName: v.readBrowserVoice, speed, onState });
  }
  reader.start(chunks);
}

function toggleReading() {
  if (!reader || readerKey !== view.key) {
    stopReading();
    startReading();
  } else if (reader.paused) {
    reader.resume();
  } else {
    reader.pause();
  }
}

/* ------------------------------------------------------------------ */
/* Closing this tab's panel                                             */
/* ------------------------------------------------------------------ */

async function closePanel() {
  stopReading();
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

async function fillModelSelect(s, refresh) {
  const select = $('model');
  select.length = 1; // keep "Automatic"
  if (!s.apiKey) { $('model-help').textContent = 'Save a key to load the models available to you.'; return; }
  try {
    const list = await rankedModels(s.apiKey, { refresh });
    for (const m of list) select.add(new Option(`${m.label} (${m.id})`, m.id));
    $('model-help').textContent = list.length
      ? `Automatic currently means ${list[0].id}. If it fails or hits the free limit, the next model is tried.`
      : 'No suitable models found for this key.';
  } catch (e) {
    $('model-help').textContent = `Couldn't load models: ${e.message}`;
  }
  if (s.model !== 'auto' && ![...select.options].some((o) => o.value === s.model)) {
    select.add(new Option(s.model, s.model));
  }
  select.value = s.model;
}

async function saveSettings() {
  const apiKey = $('api-key').value.trim();
  const model = $('model').value || 'auto';
  const msg = $('settings-msg');
  msg.hidden = false;
  msg.className = 'settings-msg';
  msg.textContent = 'Checking key…';
  if (!apiKey) {
    await chrome.storage.local.set({ apiKey: '', model });
    msg.textContent = 'Key removed.';
    return;
  }
  try {
    await rankedModels(apiKey, { refresh: true });
  } catch (e) {
    msg.className = 'settings-msg bad';
    msg.textContent = e.message;
    return;
  }
  await chrome.storage.local.set({ apiKey, model });
  await fillModelSelect({ apiKey, model }, false);
  msg.className = 'settings-msg ok';
  msg.textContent = 'Saved. The key works.';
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

$('btn-run').onclick = () => { settingsOpen = false; summarize(view.tabId, { force: true }); };
$('btn-close').onclick = closePanel;
$('btn-read').onclick = toggleReading;
$('btn-read-stop').onclick = stopReading;
$('read-speed').onchange = () => {
  const speed = Number($('read-speed').value);
  reader?.setSpeed(speed);
  chrome.storage.local.set({ readSpeed: speed });
};
$('read-source').onchange = toggleVoiceOpts;
$('btn-save-voice').onclick = saveVoiceSettings;
$('btn-settings').onclick = () => (settingsOpen ? ((settingsOpen = false), render()) : openSettings());
$('btn-cancel-settings').onclick = () => { settingsOpen = false; render(); };
$('btn-save').onclick = saveSettings;
$('btn-diagnose').onclick = runDiagnostics;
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
  await navigator.clipboard.writeText(`# ${entry.title}\n${entry.url}\n\n${entry.markdown}`);
  const btn = $('btn-copy');
  btn.title = 'Copied!';
  btn.style.color = 'var(--accent)';
  setTimeout(() => { btn.title = 'Copy summary (Markdown)'; btn.style.color = ''; }, 1200);
};

// Clicking a [12:34] timestamp jumps the video there.
$('summary').addEventListener('click', (e) => {
  const a = e.target.closest('a.ts');
  if (!a) return;
  e.preventDefault();
  chrome.scripting.executeScript({ target: { tabId: view.tabId }, func: seekVideoPage, args: [Number(a.dataset.t)] })
    .catch(() => {});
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
  $('read-speed').value = String((await getVoiceSettings()).readSpeed);
  if ($('read-speed').selectedIndex < 0) $('read-speed').value = '1';
  const { request } = await chrome.storage.session.get('request');
  const handled = request && request.tabId === view.tabId && Date.now() - request.ts < 15000;
  if (handled) await handleRequest(request);
  else await resumeInterrupted();
  render();
})();
