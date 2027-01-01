// Summarize This, web app: the phone version of the extension's side panel.
// Shares lib/ with the extension (copied into public/lib by scripts/build.mjs). Pages are read by the worker
// (/api/read), everything else happens here on the phone, with your own Gemini key.

import { listModels, rankModels, generate, probeModel, GeminiError } from './lib/gemini.js';
import { emptyStats, recordOutcome, planModels, backupAfterMs, pickProbes, raceModels, failureKind, describeModel } from './lib/models.js';
import { buildRequest, countWords, DEFAULT_STYLE } from './lib/prompt.js';
import { renderMarkdown, copySummary } from './lib/markdown.js';
import { GEMINI_VOICES, rankTtsModels, BrowserReader } from './lib/tts.js';
import { Player } from './lib/player.js';

const $ = (id) => document.getElementById(id);
const TIMEOUTS = { connect: 20000, firstText: 60000, stall: 60000 };
const VIDEO_TIMEOUTS = { connect: 30000, firstText: 150000, stall: 60000 };
const SLOW_HINT_AFTER = 10000;
const HISTORY_SIZE = 30;

class UserError extends Error {}

/* ------------------------------------------------------------------ */
/* Storage (this device only)                                          */
/* ------------------------------------------------------------------ */

const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) { localStorage.setItem(key, JSON.stringify(value)); },
  remove(key) { localStorage.removeItem(key); },
};

function getSettings() {
  return {
    apiKey: store.get('apiKey', ''),
    model: store.get('model', 'auto'),
    includeComments: store.get('includeComments', true),
    summaryLength: store.get('summaryLength', 'detailed'),
    summaryStyle: store.get('summaryStyle', ''),
    readSource: store.get('readSource', 'gemini'),
    readVoice: store.get('readVoice', 'Kore'),
    readBrowserVoice: store.get('readBrowserVoice', ''),
    readSpeed: Number(store.get('readSpeed', 1)),
  };
}

/* ------------------------------------------------------------------ */
/* The server (your Cloudflare worker)                                  */
/* ------------------------------------------------------------------ */

// The worker only answers requests that carry a working Gemini key (it checks it with Google, never stores it).
async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { 'X-Gemini-Key': getSettings().apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new UserError(`Couldn't reach the app's server (${e.message}). Check your connection.`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new UserError(data.error || `The app's server answered with HTTP ${res.status}.`);
  return data;
}

function showNotice(text) {
  const el = $('setup-needed');
  el.textContent = text;
  el.hidden = !text;
}

/* ------------------------------------------------------------------ */
/* State and rendering                                                  */
/* ------------------------------------------------------------------ */

let view = 'home';     // 'home' | 'summary' | 'settings'
let current = null;     // the summary being shown: { id, input, url, title, kind, videoId, phase, markdown, ... }
let settingsOpen = false;
let renderQueued = false;

function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

// Screens are history entries, so the phone's Back button goes back a screen instead of leaving the app.
// The stack is always home → summary → settings (at most); state.depth is the position in it.
function show(v, { fromHistory = false } = {}) {
  if (!fromHistory) {
    const st = history.state || { view: 'home', depth: 0 };
    if (v === 'home' && st.depth > 0) { history.go(-st.depth); return; } // popstate shows home
    if (v === 'summary' && st.view === 'settings' && st.depth >= 2) { history.back(); return; }
    if (v !== st.view) {
      if (v === 'home') history.replaceState({ view: 'home', depth: 0 }, '');
      else if (st.view === 'home' || (st.view === 'summary' && v === 'settings')) history.pushState({ view: v, depth: st.depth + 1 }, '');
      else history.replaceState({ view: v, depth: st.depth }, '');
    }
  }
  view = v;
  settingsOpen = v === 'settings';
  window.scrollTo(0, 0);
  render();
}

addEventListener('popstate', (ev) => {
  const target = ev.state?.view || 'home';
  if (settingsOpen && target !== 'settings' && isDirty() && !discardArmed) {
    // Unsaved settings: stay, and warn (going back again discards them).
    history.pushState({ view: 'settings', depth: (ev.state?.depth || 0) + 1 }, '');
    discardArmed = true;
    setSettingsMsg('Unsaved changes: tap Save, or go back again to discard them.', 'bad');
    return;
  }
  if (settingsOpen && target !== 'settings') { savedForm = null; discardArmed = false; }
  show(target === 'summary' && !current ? 'home' : target, { fromHistory: true });
});

function render() {
  $('view-home').hidden = view !== 'home';
  $('view-summary').hidden = view !== 'summary';
  $('view-settings').hidden = view !== 'settings';
  $('btn-new').hidden = view === 'home';
  if (view === 'home') renderHome();
  if (view === 'summary') renderSummary();
}

function renderHome() {
  const s = getSettings();
  $('setup-card').hidden = !!s.apiKey;
  $('install-card').hidden = !installEvent || !s.apiKey;
  const items = store.get('history', []);
  $('history').hidden = !items.length;
  const list = $('history-list');
  list.innerHTML = '';
  for (const item of items) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = { youtube: 'Video', text: 'Text', pdf: 'PDF' }[item.kind] || 'Page';
    const title = document.createElement('span');
    title.className = 'h-title';
    title.textContent = item.title || item.url || 'Untitled';
    const when = document.createElement('span');
    when.className = 'h-when';
    when.textContent = ago(item.at);
    btn.append(badge, title, when);
    btn.onclick = () => { current = { ...item, phase: 'done', log: item.log || [] }; show('summary'); };
    li.append(btn);
    list.append(li);
  }
}

function ago(t) {
  const min = Math.round((Date.now() - t) / 60000);
  if (min < 1) return 'now';
  if (min < 60) return `${min}m`;
  if (min < 48 * 60) return `${Math.round(min / 60)}h`;
  return `${Math.round(min / 1440)}d`;
}

const fmtSecs = (ms) => {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

function renderSummary() {
  const e = current;
  if (!e) return show('home');
  $('kind-badge').textContent = { youtube: 'Video', text: 'Text', pdf: 'PDF' }[e.kind] || 'Page';
  const link = $('source-link');
  link.textContent = e.title || e.url || 'Pasted text';
  if (e.url) link.href = e.url; else link.removeAttribute('href');

  const working = e.phase === 'working';
  $('status').hidden = !working;
  if (working && e.stage) {
    const since = Date.now() - e.stage.since;
    $('status-text').textContent = `${e.stage.label}… ${fmtSecs(since)}`;
    $('status-total').textContent = Date.now() - e.startedAt > 3000 ? `(${fmtSecs(Date.now() - e.startedAt)} in total)` : '';
    $('slow-hint').hidden = !(e.stage.slowHint && since > SLOW_HINT_AFTER);
    $('slow-hint').textContent = e.stage.slowHint || '';
  } else {
    $('slow-hint').hidden = true;
  }
  $('notice').hidden = !e.notice;
  $('notice').textContent = e.notice || '';
  $('error').hidden = !e.error;
  $('error-text').textContent = e.error || '';
  $('error-help').hidden = !e.errorHelp;
  $('error-help').textContent = e.errorHelp || '';

  $('summary').innerHTML = e.markdown ? renderMarkdown(e.markdown, { timestamps: e.kind === 'youtube' }) : '';
  const done = e.phase === 'done' && !!e.markdown;
  if (done) player.load({ key: e.id, markdown: e.markdown, title: e.title });
  $('reader').hidden = !done;
  $('summary-actions').hidden = working;
  $('btn-share').hidden = !done || !navigator.share;
  $('btn-copy').hidden = !done;
  $('btn-length').hidden = !done;
  $('btn-length').textContent = e.length === 'brief' ? 'More detail' : 'Make it shorter';
  // A page the server couldn't read: the text can still be pasted in.
  $('btn-paste-text').hidden = !(e.phase === 'error' && e.url && e.kind !== 'youtube' && !e.userStopped);

  const meta = $('meta');
  meta.hidden = !e.meta;
  if (e.meta) {
    const m = e.meta;
    meta.textContent = [
      m.sourceWords ? `${m.usesVideo ? '≈' : ''}${m.sourceWords.toLocaleString()} words → ${m.summaryWords.toLocaleString()}` : '',
      m.length === 'brief' ? 'brief' : '', m.source, m.model, m.seconds ? `${m.seconds}s` : '',
    ].filter(Boolean).join(' · ');
  }
  $('details').hidden = !e.log?.length;
  $('details-log').textContent = (e.log || []).map((l) => `[${(l.t / 1000).toFixed(1)}s] ${l.msg}`).join('\n');
}

setInterval(() => { if (view === 'summary' && current?.phase === 'working') scheduleRender(); }, 1000);

function log(e, msg) {
  e.log.push({ t: Date.now() - e.startedAt, msg });
  scheduleRender();
}

function stage(e, label, { slowHint = '' } = {}) {
  e.stage = { label, since: Date.now(), slowHint };
  log(e, label);
}

function detailsReport(e) {
  return [
    `Summarize This (web) ${APP_VERSION} · ${new Date().toLocaleString()} · ${navigator.userAgent}`,
    `Input: ${e.url || '(pasted text)'}`,
    e.error ? `Error: ${e.error}` : '',
    ...e.log.map((l) => `[${(l.t / 1000).toFixed(1)}s] ${l.msg}`),
  ].filter(Boolean).join('\n');
}

/* ------------------------------------------------------------------ */
/* Models (same logic as the extension: lib/models.js)                  */
/* ------------------------------------------------------------------ */

async function rankedModels(apiKey, { refresh = false } = {}) {
  const cache = store.get('modelsCache', null);
  if (!refresh && cache?.forKey === apiKey.slice(-6) && Date.now() - cache.ts < 24 * 3600e3) return cache.list;
  const list = rankModels(await listModels(apiKey));
  store.set('modelsCache', { ts: Date.now(), forKey: apiKey.slice(-6), list });
  return list;
}

function loadStats(apiKey) {
  const s = store.get('modelStats', null);
  return s?.forKey === apiKey.slice(-6) ? s : { ...emptyStats(), forKey: apiKey.slice(-6) };
}

function noteOutcome(apiKey, model, outcome) {
  const stats = loadStats(apiKey);
  recordOutcome(stats, model, outcome);
  store.set('modelStats', stats);
}

function outcomeOfError(e) {
  if (!(e instanceof GeminiError) || !e.retryable) return null;
  return { type: 'fail', kind: failureKind(e), reason: e.timeout ? 'no answer' : e.status ? `HTTP ${e.status}` : 'error' };
}

async function modelPlan(settings) {
  const ranked = await rankedModels(settings.apiKey);
  if (!ranked.length) throw new UserError('No suitable Gemini models are available for this API key.');
  const stats = loadStats(settings.apiKey);
  return { ranked, stats, order: planModels({ ranked, stats, fixed: settings.model }) };
}

async function recheckInBackground(apiKey, ranked, usedModel) {
  const probes = pickProbes({ ranked, stats: loadStats(apiKey), usedModel });
  await Promise.all(probes.map(async (model) => {
    const r = await probeModel(apiKey, model);
    const outcome = r.ok ? { type: 'ok', replyMs: r.replyMs, probe: true } : outcomeOfError(r.error);
    if (outcome) noteOutcome(apiKey, model, { ...outcome, probe: true });
  }));
}

/* ------------------------------------------------------------------ */
/* Summarize                                                            */
/* ------------------------------------------------------------------ */

let controller = null;
let pendingInput = null; // a link shared or pasted before the key was set

function parseInput(raw) {
  const text = (raw || '').trim();
  const url = (text.match(/https?:\/\/[^\s<>"']+/) || [])[0];
  // A shared link often comes with its title around it ("Great video https://youtu.be/…"): use the link.
  if (url && countWords(text.replace(url, '')) < 40) return { url: url.replace(/[).,;]+$/, '') };
  return text ? { text } : null;
}

// options: { length: 'brief' | 'detailed' (default: the setting), retried: true when retrying automatically }
async function summarize(raw, { length = null, retried = false } = {}) {
  const input = parseInput(raw);
  if (!input) return;
  const settings = getSettings();
  if (!settings.apiKey) {
    // Come back to this link once the key is saved.
    pendingInput = raw;
    $('input').value = raw;
    show('home');
    setupMsg('Add your free key first, then your link is summarized.', 'bad');
    return;
  }
  pendingInput = null;
  showNotice('');

  player.stop();
  controller?.abort();
  controller = new AbortController();
  const signal = controller.signal;
  const e = current = {
    id: `${Date.now()}`, input: raw, url: input.url || '', title: input.url ? new URL(input.url).hostname : 'Pasted text',
    kind: input.url ? (/youtu\.?be/.test(input.url) ? 'youtube' : 'article') : 'text',
    phase: 'working', markdown: '', notice: '', error: '', errorHelp: '', meta: null, log: [], startedAt: Date.now(), stage: null,
    length: length || settings.summaryLength, retried, wentHidden: document.hidden,
  };
  show('summary');
  if (retried) log(e, 'Started again automatically: the last attempt failed while the app was in the background');

  try {
    // 1. Read the page (on the server), or take the pasted text
    let page;
    if (input.url) {
      stage(e, e.kind === 'youtube' ? 'Getting the transcript' : 'Reading the page');
      page = await api('/api/read', { method: 'POST', body: { url: input.url } });
      if (signal.aborted) throw Object.assign(new Error('Stopped'), { name: 'AbortError' });
    } else {
      const firstLine = input.text.split('\n').find((l) => l.trim()) || '';
      page = { kind: 'article', url: '', title: firstLine.length < 120 ? firstLine : 'Pasted text', site: '', mainText: input.text, commentsText: '' };
    }
    e.kind = input.url ? page.kind : 'text';
    e.title = page.title || e.title;
    e.url = page.url || e.url;
    e.videoId = page.videoId;
    if (page.kind === 'pdf') {
      log(e, `PDF: ${page.pages || '?'} pages, ${(page.pdfBase64.length * 0.75 / 1048576).toFixed(1)} MB`);
    } else if (page.kind === 'youtube') {
      const words = page.transcript ? countWords(page.transcript.replace(/\[\d+(?::\d+)+\]/g, '')) : 0;
      log(e, `Video: "${page.title}" by ${page.channel || '?'}, ${fmtSecs((page.durationSec || 0) * 1000)}`);
      log(e, page.transcript ? `Transcript: via ${page.transcriptSource}, ${words.toLocaleString()} words` : 'Transcript: none found');
    } else {
      log(e, `Text: ${countWords(page.mainText || '').toLocaleString()} words · comments: ${countWords(page.commentsText || '').toLocaleString()} words`);
    }
    if (page.notes?.length) log(e, `Notes: ${page.notes.join('; ')}`);

    // 2. Build the request
    const req = buildRequest(page, { style: settings.summaryStyle, includeComments: settings.includeComments, length: e.length });
    if (!req) {
      const ue = new UserError("Couldn't get the text of this page." + (page.notes?.length ? ` (${page.notes[0]})` : ''));
      ue.help = 'Open it in your browser, select and copy the text, then tap "Paste the text instead".';
      ue.final = true; // retrying won't help
      throw ue;
    }
    if (req.isPdf) log(e, 'Sending the PDF itself to Gemini');
    if (req.usesVideo && page.durationSec > 45 * 60) {
      throw new UserError("This video's transcript couldn't be read, and it's too long for Gemini to watch directly on the free tier.");
    }
    if (req.usesVideo) {
      e.notice = "The transcript couldn't be read, so Gemini is watching the video directly. This is slower and uses more of the free quota.";
      log(e, 'Sending the video itself to Gemini (no transcript)');
    }
    log(e, `Instructions: ${settings.summaryStyle ? 'custom' : 'default'} · comments: ${settings.includeComments ? 'on' : 'off'} · length: ${req.length}`);

    // 3. Ask Gemini: best model right now, with a backup if it's slow
    stage(e, 'Choosing a model');
    const { ranked, stats, order } = await modelPlan(settings);
    log(e, 'Model order: ' + order.slice(0, 4).map((o) => `${o.id} (${describeModel(stats, o.id)})`).join('; '));
    const waiting = [];
    const showWaiting = () => stage(e, waiting.length > 1 ? `Waiting for ${waiting[0]}, with ${waiting[1]} as backup` : `Waiting for ${waiting[0]}`, {
      slowHint: 'Free-tier models are sometimes slow or queued. If this one stays silent, another model is started in parallel and whichever writes first is used.',
    });
    let result;
    try {
      result = await raceModels({
        order: order.map((o) => o.id),
        signal,
        backupAfter: (model) => backupAfterMs(stats, model, { slowRequest: req.slow }),
        isFatal: (err) => !(err instanceof GeminiError) || !err.retryable,
        run: (model, sig, emit) => generate({
          apiKey: settings.apiKey, model, req, signal: sig, timeouts: req.slow ? VIDEO_TIMEOUTS : TIMEOUTS,
          onText: emit, onLog: (msg) => log(e, `${model}: ${msg}`),
        }),
        onEvent: (ev) => {
          if (ev.type === 'restart') {
            waiting.push(ev.model);
            stage(e, `Starting over with ${ev.model}`, {
              slowHint: 'The previous model broke off mid-answer, so its partial summary was discarded and another model is writing it from the start.',
            });
          } else if (ev.type === 'start' || ev.type === 'backup') {
            if (ev.type === 'backup') log(e, `${waiting[0]} hasn't started writing yet, so ${ev.model} is started as a backup`);
            waiting.push(ev.model);
            showWaiting();
          } else if (ev.type === 'win') {
            e.markdown = '';
            waiting.length = 0;
            stage(e, `${ev.model} is writing`);
            noteOutcome(settings.apiKey, ev.model, { type: 'ok', replyMs: ev.ms });
          } else if (ev.type === 'text') {
            e.markdown += ev.chunk;
            scheduleRender();
          } else if (ev.type === 'slow') {
            log(e, `${ev.model}: stopped (no text after ${(ev.ms / 1000).toFixed(1)}s, the backup was faster)`);
            noteOutcome(settings.apiKey, ev.model, { type: 'slow', waitedMs: ev.ms });
          } else if (ev.type === 'fail') {
            const err = ev.error;
            log(e, `✗ ${ev.model}: ${err.message}${err.raw && !err.message.includes(err.raw) ? ` [Gemini: ${err.raw}]` : ''}`);
            const outcome = outcomeOfError(err);
            if (outcome) noteOutcome(settings.apiKey, ev.model, outcome);
            if (ev.midAnswer) {
              // Half a summary isn't useful: clear it, and the next model starts over.
              e.markdown = '';
              log(e, `${ev.model} broke off mid-answer, so its partial summary was discarded`);
              scheduleRender();
            } else {
              const i = waiting.indexOf(ev.model);
              if (i >= 0) waiting.splice(i, 1);
              if (waiting.length) showWaiting();
            }
          }
        },
      });
    } catch (err) {
      if (!err.failures) throw err;
      const failures = err.failures.map((f) => f.error);
      const allLimits = failures.every((f) => f.status === 429);
      const overloaded = failures.every((f) => f.timeout || f.status === 503 || f.status === 500);
      const ue = new UserError(allLimits ? 'All available Gemini models hit their free-tier limits.'
        : overloaded ? `Google's free Gemini models are overloaded right now (${failures.length} tried).`
          : `All ${failures.length} Gemini models failed. Last error: ${failures.at(-1)?.message}`);
      ue.help = allLimits ? 'Daily limits reset at midnight Pacific time; per-minute limits within a minute.'
        : overloaded ? "This is on Google's side and usually passes within minutes. Try again later." : 'Copy the details below to diagnose it.';
      throw ue;
    }
    recheckInBackground(settings.apiKey, ranked, result.model).catch(() => {});

    e.phase = 'done';
    e.meta = {
      model: result.model,
      sourceWords: req.sourceWords,
      usesVideo: req.usesVideo || req.isPdf, // the source length is an estimate
      length: req.length,
      summaryWords: countWords(e.markdown),
      seconds: Math.round((Date.now() - e.startedAt) / 1000),
      source: page.kind === 'pdf' ? `PDF, ${page.pages || '?'} pages`
        : page.kind === 'youtube' ? (page.transcriptSource ? `from ${page.transcriptSource}` : 'from video') : '',
    };
    log(e, `✓ Done with ${result.model}: ${e.meta.summaryWords} words`);
    saveToHistory(e);
  } catch (err) {
    e.phase = 'error';
    if (e.userStopped) {
      e.error = e.markdown ? 'Stopped. The summary below is incomplete.' : 'Stopped.';
    } else if (e.wentHidden && !e.retried && current === e && !err.final) {
      // Phones often cut connections of apps in the background: start again when you come back.
      e.error = 'The connection was interrupted while the app was in the background.';
      e.errorHelp = document.hidden ? 'It starts again automatically when you come back to the app.' : '';
      e.retryWhenVisible = true;
      log(e, `✗ ${err.message} (while in the background)`);
      if (!document.hidden) { e.retryWhenVisible = false; setTimeout(() => current === e && summarize(e.input, { length: e.length, retried: true }), 300); }
    } else {
      e.error = (err instanceof UserError || err instanceof GeminiError) ? err.message : `Unexpected error: ${err.message}`;
      if (e.markdown) e.error += ' The summary below is incomplete.';
      e.errorHelp = err.help || '';
      log(e, `✗ ${e.error}${err.raw && !e.error.includes(err.raw) ? ` [Gemini: ${err.raw}]` : ''}`);
    }
  } finally {
    scheduleRender();
  }
}

function saveToHistory(e) {
  const item = { id: e.id, input: e.input, url: e.url, title: e.title, kind: e.kind, videoId: e.videoId, markdown: e.markdown, meta: e.meta, length: e.length, at: Date.now() };
  const items = store.get('history', []).filter((h) => !(h.url && h.url === item.url) && h.id !== item.id);
  items.unshift(item);
  try { store.set('history', items.slice(0, HISTORY_SIZE)); } catch { store.set('history', items.slice(0, 5)); }
}

/* ------------------------------------------------------------------ */
/* Read aloud                                                           */
/* ------------------------------------------------------------------ */

// Plays the summary on screen; keeps playing if you go back to the list (use the lock-screen controls).
const player = new Player($('reader'), {
  settings: async () => {
    const st = getSettings();
    return { apiKey: st.apiKey, source: st.readSource, voice: st.readVoice, browserVoice: st.readBrowserVoice };
  },
  ttsModels: async (apiKey) => {
    const c = store.get('ttsModels', null);
    if (c?.forKey === apiKey.slice(-6) && Date.now() - c.ts < 24 * 3600e3) return c.list;
    const list = rankTtsModels(await listModels(apiKey));
    store.set('ttsModels', { ts: Date.now(), forKey: apiKey.slice(-6), list });
    return list;
  },
  speed: getSettings().readSpeed,
  onSpeed: (speed) => store.set('readSpeed', speed),
  artwork: new URL('icons/icon192.png', location.href).href,
  keepScreenOn: true,
});

/* ------------------------------------------------------------------ */
/* Settings (same layout and behaviour as the extension's)              */
/* ------------------------------------------------------------------ */

let savedForm = null;
let discardArmed = false;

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
const isDirty = () => !!savedForm && JSON.stringify(formValues()) !== JSON.stringify(savedForm);

function setSettingsMsg(text, kind) {
  $('settings-msg').textContent = text;
  $('settings-msg').className = `settings-msg ${kind || ''}`;
}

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

function toggleVoiceOpts() {
  const gemini = $('read-source').value === 'gemini';
  $('read-gemini-opts').hidden = !gemini;
  $('read-browser-opts').hidden = gemini;
}

function fillVoices(s) {
  $('read-source').value = s.readSource;
  const gv = $('read-voice');
  if (!gv.length) for (const [id, label] of GEMINI_VOICES) gv.add(new Option(label, id));
  gv.value = s.readVoice;
  const fill = () => {
    const bv = $('read-browser-voice');
    bv.length = 0;
    bv.add(new Option('Default voice', ''));
    for (const voice of BrowserReader.voices()) bv.add(new Option(`${voice.name} (${voice.lang})`, voice.name));
    bv.value = s.readBrowserVoice;
    if (savedForm) { savedForm.readBrowserVoice = bv.value; updateSettingsState(); }
  };
  fill();
  if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = fill;
  toggleVoiceOpts();
}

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
  select.length = 1;
  if (!s.apiKey) { $('model-help').textContent = 'Save a key to load the models available to you.'; return; }
  try {
    for (const m of await rankedModels(s.apiKey, { refresh })) select.add(new Option(`${m.label} (${m.id})`, m.id));
    await updateModelHelp(s);
  } catch (e) {
    $('model-help').textContent = `Couldn't load models: ${e.message}`;
  }
  if (s.model !== 'auto' && ![...select.options].some((o) => o.value === s.model)) select.add(new Option(s.model, s.model));
  select.value = s.model;
}

async function openSettings() {
  const s = getSettings();
  $('api-key').value = s.apiKey;
  $('include-comments').checked = s.includeComments;
  $('summary-length').value = s.summaryLength;
  $('summary-style').value = s.summaryStyle || DEFAULT_STYLE;
  $('shortcut-url').textContent = `${location.origin}/?url=`;
  $('app-version').textContent = `Version ${APP_VERSION}`;
  setSettingsMsg('', '');
  savedForm = null;
  show('settings');
  fillVoices(s);
  await fillModelSelect(s, false);
  savedForm = formValues();
  updateSettingsState();
}

function leaveSettings(to = current ? 'summary' : 'home') {
  if (settingsOpen && isDirty() && !discardArmed) {
    discardArmed = true;
    setSettingsMsg('Unsaved changes: tap Save, or leave again to discard them.', 'bad');
    return false;
  }
  savedForm = null;
  discardArmed = false;
  if (pendingInput && getSettings().apiKey) { summarize(pendingInput); return true; }
  show(to);
  return true;
}

async function saveSettings() {
  const v = formValues();
  const before = savedForm || {};
  const keyChanged = v.apiKey !== before.apiKey;
  $('btn-save').disabled = true;
  if (v.apiKey && keyChanged) {
    setSettingsMsg('Checking key…', '');
    try { await rankedModels(v.apiKey, { refresh: true }); } catch (e) { setSettingsMsg(e.message, 'bad'); $('btn-save').disabled = false; return; }
  }
  const style = !v.summaryStyle || v.summaryStyle === DEFAULT_STYLE.trim() ? '' : v.summaryStyle;
  if (!style) $('summary-style').value = DEFAULT_STYLE;
  for (const [k, val] of Object.entries({ ...v, summaryStyle: style })) store.set(k, val);
  if (keyChanged) await fillModelSelect({ ...v }, false);
  savedForm = formValues();
  updateSettingsState();
  showNotice('');
  const done = pendingInput ? 'Saved. The key works. Tap Back to summarize your link.' : 'Saved. The key works.';
  setSettingsMsg(keyChanged && v.apiKey ? 'Saved. The key works. Checking which models answer fastest…' : 'Saved.', 'ok');
  if (keyChanged && v.apiKey) checkModels({ quiet: true }).then(() => setSettingsMsg(done, 'ok'));
}

async function checkModels({ quiet = false } = {}) {
  const out = $('diag-out');
  const lines = [];
  const print = (s) => { lines.push(s); if (!quiet) out.textContent = lines.join('\n'); };
  if (!quiet) { out.hidden = false; $('btn-copy-diag').hidden = true; }
  $('btn-diagnose').disabled = true;
  const apiKey = ($('api-key').value || getSettings().apiKey).trim();
  print(`Summarize This (web) ${APP_VERSION} · ${new Date().toLocaleString()}`);
  if (!apiKey) { print('No API key entered.'); $('btn-diagnose').disabled = false; return; }
  print(`API key: …${apiKey.slice(-4)}`);
  try {
    const ranked = await rankedModels(apiKey, { refresh: true });
    const before = loadStats(apiKey);
    const plan = planModels({ ranked, stats: before });
    const toCheck = ranked.filter((r) => plan.find((p) => p.id === r.id)?.state !== 'unavailable').slice(0, 10);
    print(`Checking ${toCheck.length} models at once…\n`);
    const results = await Promise.all(toCheck.map(async (r) => ({ id: r.id, ...(await probeModel(apiKey, r.id)) })));
    for (const r of results) {
      const outcome = r.ok ? { type: 'ok', replyMs: r.replyMs, probe: true } : outcomeOfError(r.error);
      if (outcome) noteOutcome(apiKey, r.id, { ...outcome, probe: true });
      print(r.ok ? `✓ ${r.id}: ${(r.replyMs / 1000).toFixed(1)}s` : `✗ ${r.id}: ${r.error.message}`);
    }
    const { order } = await modelPlan({ apiKey, model: getSettings().model });
    print(`\nNext summary will use ${order[0].id}${order[1] ? `, with ${order[1].id} as backup` : ''}.`);
  } catch (e) {
    print(`✗ ${e.message}`);
  }
  if (!quiet) { print('\nUse "Copy report" to share it (it never contains your full key).'); $('btn-copy-diag').hidden = false; }
  $('btn-diagnose').disabled = false;
  if (settingsOpen) updateModelHelp(getSettings());
}

/* ------------------------------------------------------------------ */
/* Wiring                                                               */
/* ------------------------------------------------------------------ */

const APP_VERSION = (await fetch('sw.js').then((r) => r.text()).catch(() => '')).match(/const VERSION = '([^']+)'/)?.[1]?.split('-')[0] || 'dev';

async function copyWithFeedback(button, text, label) {
  await navigator.clipboard.writeText(text);
  button.textContent = 'Copied!';
  setTimeout(() => { button.textContent = label; }, 1200);
}

$('input-form').onsubmit = (ev) => { ev.preventDefault(); summarize($('input').value); };
$('btn-paste').onclick = async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) { $('input').value = text; summarize(text); }
  } catch {
    $('input').focus();
    showNotice("This browser didn't allow reading the clipboard: long-press the box and choose Paste.");
  }
};
$('btn-home').onclick = () => (settingsOpen ? leaveSettings('home') : show('home'));
// "New" (top bar) and "Summarize something else" (end of a summary): back to an empty box for the next link.
function newSummary() {
  if (settingsOpen && !leaveSettings('home')) return;
  $('input').value = '';
  show('home');
}
$('btn-new').onclick = newSummary;
$('btn-new-bottom').onclick = newSummary;
$('btn-settings').onclick = () => (settingsOpen ? leaveSettings() : openSettings());
$('btn-cancel-settings').onclick = () => leaveSettings();
$('btn-save').onclick = saveSettings;
$('view-settings').addEventListener('input', updateSettingsState);
$('view-settings').addEventListener('change', updateSettingsState);
$('read-source').onchange = toggleVoiceOpts;
$('btn-reset-style').onclick = () => { $('summary-style').value = DEFAULT_STYLE; updateSettingsState(); };
$('btn-show-key').onclick = () => {
  const input = $('api-key');
  input.type = input.type === 'password' ? 'text' : 'password';
  $('btn-show-key').textContent = input.type === 'password' ? 'Show' : 'Hide';
};
$('btn-diagnose').onclick = () => checkModels();
$('btn-copy-diag').onclick = () => copyWithFeedback($('btn-copy-diag'), $('diag-out').textContent, 'Copy report');
$('btn-stop').onclick = () => { if (current) current.userStopped = true; controller?.abort(); };
$('btn-again').onclick = () => current && summarize(current.input || current.url, { length: current.length });
$('btn-length').onclick = () => current && summarize(current.input || current.url, { length: current.length === 'brief' ? 'detailed' : 'brief' });
$('btn-paste-text').onclick = () => {
  $('input').value = '';
  show('home');
  showNotice("Open the page in your browser, select its text and copy it, then paste it here.");
  setTimeout(() => $('input').focus(), 250); // once the home screen is back
};
$('btn-copy').onclick = async () => {
  if (!current?.markdown) return;
  await copySummary(current);
  $('btn-copy').textContent = 'Copied!';
  setTimeout(() => { $('btn-copy').textContent = 'Copy'; }, 1200);
};
$('btn-share').onclick = () => current && navigator.share({ title: current.title, text: `${current.title}\n${current.url || ''}\n\n${current.markdown}` }).catch(() => {});
$('btn-copy-details').onclick = () => current && copyWithFeedback($('btn-copy-details'), detailsReport(current), 'Copy details');
// Timestamps in video summaries open the video at that moment.
$('summary').addEventListener('click', (ev) => {
  const a = ev.target.closest('a.ts');
  if (!a || !current?.videoId) return;
  ev.preventDefault();
  window.open(`https://www.youtube.com/watch?v=${current.videoId}&t=${a.dataset.t}s`, '_blank', 'noopener');
});

// First run: paste the key right on the home screen.
function setupMsg(text, kind = '') {
  $('setup-msg').textContent = text;
  $('setup-msg').className = `help ${kind}`;
}
$('btn-setup-paste').onclick = async () => {
  try { $('setup-key').value = (await navigator.clipboard.readText()).trim(); } catch { $('setup-key').focus(); }
};
$('btn-setup-save').onclick = async () => {
  const key = $('setup-key').value.trim();
  if (!key) { setupMsg('Paste your key first.', 'bad'); return; }
  $('btn-setup-save').disabled = true;
  setupMsg('Checking the key with Google…');
  try {
    await rankedModels(key, { refresh: true });
  } catch (err) {
    setupMsg(`That key didn't work: ${err.message}`, 'bad');
    $('btn-setup-save').disabled = false;
    return;
  }
  store.set('apiKey', key);
  $('setup-key').value = '';
  setupMsg('');
  $('btn-setup-save').disabled = false;
  checkModels({ quiet: true }); // learn which models answer fastest, in the background
  if (pendingInput) summarize(pendingInput);
  else { render(); showNotice('All set. Paste a link, or share one to this app from any other app.'); }
};

// Install button (Android Chrome offers it when the app can be installed).
let installEvent = null;
addEventListener('beforeinstallprompt', (ev) => {
  ev.preventDefault();
  installEvent = ev;
  if (view === 'home') render();
});
$('btn-install').onclick = async () => {
  if (!installEvent) return;
  installEvent.prompt();
  await installEvent.userChoice.catch(() => {});
  installEvent = null;
  render();
};
addEventListener('appinstalled', () => { installEvent = null; render(); });

// A summary that failed while the app was in the background starts again when you come back.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (current?.phase === 'working') current.wentHidden = true;
  } else if (current?.retryWhenVisible && current.phase === 'error') {
    current.retryWhenVisible = false;
    summarize(current.input, { length: current.length, retried: true });
  }
});

history.replaceState({ view: 'home', depth: 0 }, '');

// Start: anything shared into the app (?url= / ?text= from the share menu or a Shortcut).
const params = new URLSearchParams(location.search);
const shared = [params.get('url'), params.get('text'), params.get('title')].filter(Boolean).join(' ');
if (shared) {
  history.replaceState({ view: 'home', depth: 0 }, '', '/');
  $('input').value = shared;
  summarize(shared);
} else {
  show('home');
}
