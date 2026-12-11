// Minimal client for the Google Gemini API (free tier via a Google AI Studio key).

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

export class GeminiError extends Error {
  constructor(message, { status = 0, retryable = false, raw = '', timeout = false } = {}) {
    super(message);
    this.status = status;       // HTTP status (0 = no response / network / timeout)
    this.retryable = retryable; // worth trying again with a different model
    this.raw = raw;             // Gemini's own error text, for the details report
    this.timeout = timeout;
  }
}

async function toError(res, model) {
  let raw = '';
  try {
    const j = await res.json();
    raw = j?.error?.message || JSON.stringify(j).slice(0, 500);
  } catch { raw = res.statusText; }
  const s = res.status;
  const opts = { status: s, raw };
  if (s === 400 && /api key/i.test(raw)) {
    return new GeminiError("Your Gemini API key isn't valid. Check it in Settings.", opts);
  }
  if (s === 400) return new GeminiError(`Gemini rejected the request for ${model} (HTTP 400): ${raw}`, opts);
  if (s === 403) {
    return new GeminiError(`Gemini refused the request (HTTP 403): ${raw || 'check that your API key is enabled for the Gemini API.'}`, opts);
  }
  if (s === 429 && /limit:\s*0\b/.test(raw)) {
    return new GeminiError(`${model} isn't included in the free tier (its free limit is 0).`, { ...opts, retryable: true });
  }
  if (s === 429) {
    const daily = /per.?day|daily|PerDay/i.test(raw);
    return new GeminiError(
      `${model} hit its free-tier limit${daily ? ' for today' : ' (too many requests per minute)'}.`,
      { ...opts, retryable: true });
  }
  if (s === 404) return new GeminiError(`${model} isn't available to your key (HTTP 404).`, { ...opts, retryable: true });
  if (s === 503) return new GeminiError(`${model} is overloaded right now (HTTP 503).`, { ...opts, retryable: true });
  if (s >= 500) return new GeminiError(`Gemini's servers had a problem with ${model} (HTTP ${s}).`, { ...opts, retryable: true });
  return new GeminiError(`Gemini error for ${model} (HTTP ${s}): ${raw}`, opts);
}

export async function listModels(apiKey) {
  let res;
  try {
    res = await fetch(`${BASE}/models?pageSize=1000`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new GeminiError(
      e.name === 'TimeoutError'
        ? "Gemini didn't answer within 20s when listing models. Check your connection, or whether Brave Shields or another extension blocks generativelanguage.googleapis.com."
        : `Could not reach Gemini (${e.message}). Check your internet connection.`,
      { raw: e.message });
  }
  if (!res.ok) throw await toError(res, 'model list');
  const data = await res.json();
  return (data.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'));
}

// Order models from "best free choice for summarizing" to worst. Returns plain ids like "gemini-2.5-flash".
export function rankModels(models) {
  const skip = /(image|tts|audio|live|embed|vision|thinking|exp|8b|robotics|computer|native|nano|learnlm|gemma|customtools|omni)/i;
  const scored = [];
  for (const m of models) {
    const id = m.name.replace(/^models\//, '');
    if (!/^gemini-/.test(id) || skip.test(id)) continue;
    const isFlash = /flash/.test(id);
    const isLite = /lite/.test(id);
    const isPro = /-pro/.test(id);
    if (!isFlash && !isPro) continue;
    const version = modelVersion(id);
    let score = version * 10;
    if (isFlash && !isLite) score += 100;
    else if (isLite) score += 50;
    else score += 30; // Pro: often not on the free tier, or with very low limits
    if (/preview/.test(id)) score -= 15;
    if (/latest/.test(id)) score -= 2;
    if (/-\d{3}$|-\d{2}-\d{2}$/.test(id)) score -= 1; // pinned snapshot: prefer the plain alias
    scored.push({ id, score, label: m.displayName || id });
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return scored;
}

function modelVersion(id) {
  return parseFloat((id.match(/^gemini-(\d+(?:\.\d+)?)/) || [])[1] || '0');
}

// Summaries don't need deep reasoning, and long hidden "thinking" is the main cause of slow
// or stuck responses on newer models. Returns null for models that don't think.
export function thinkingConfigFor(model) {
  const v = modelVersion(model);
  if (v >= 3) return { thinkingLevel: 'low', includeThoughts: true };
  if (v >= 2.5) return { thinkingBudget: /pro/.test(model) ? 512 : 1024, includeThoughts: true };
  return null;
}

/**
 * Runs one model to the end, passing each text chunk to onText. Retries once without the thinking setting if a
 * model doesn't accept it. onLog(message) receives progress notes (connected, thinking, token counts).
 */
export async function generate({ apiKey, model, req, signal, timeouts, onText, onLog = () => {} }) {
  const thinking = thinkingConfigFor(model);
  const attempts = thinking ? [{ ...req.generationConfig, thinkingConfig: thinking }, req.generationConfig] : [req.generationConfig];
  for (let i = 0; i < attempts.length; i++) {
    const config = attempts[i];
    const tag = config.thinkingConfig ? `, thinking: ${config.thinkingConfig.thinkingLevel || config.thinkingConfig.thinkingBudget + ' tokens'}` : '';
    if (req.approxTokens) onLog(`request sent (~${req.approxTokens.toLocaleString()} input tokens${tag})`);
    try {
      for await (const chunk of streamGenerate({
        apiKey, model, system: req.system, parts: req.parts, generationConfig: config, signal, timeouts,
        onProgress: (ev) => {
          if (ev.type === 'connected') onLog(`connected (HTTP ${ev.status}) after ${(ev.ms / 1000).toFixed(1)}s`);
          else if (ev.type === 'thinking') onLog(`thinking (${(ev.ms / 1000).toFixed(1)}s)`);
          else if (ev.type === 'text') onLog(`writing (${(ev.ms / 1000).toFixed(1)}s)`);
          else if (ev.type === 'done') {
            const u = ev.usage || {};
            onLog(`finished: ${ev.finish || 'no reason given'}` +
              (u.promptTokenCount ? `, ${u.promptTokenCount.toLocaleString()} input tokens` : '') +
              (u.candidatesTokenCount ? `, ${u.candidatesTokenCount.toLocaleString()} output tokens` : '') +
              (u.thoughtsTokenCount ? `, ${u.thoughtsTokenCount.toLocaleString()} thinking tokens` : ''));
          }
        },
      })) onText(chunk);
      return;
    } catch (e) {
      if (e instanceof GeminiError && e.status === 400 && i === 0 && attempts.length > 1 && /think/i.test(e.raw)) {
        onLog(`doesn't accept the thinking setting (${e.raw}); retrying without it`);
        continue;
      }
      throw e;
    }
  }
}

const PROBE_TEXT = `In 1854, John Snow traced a cholera outbreak in London's Soho district to a single water pump on Broad Street.
At the time, most doctors believed cholera spread through "miasma", or bad air. Snow mapped every death in the area
and showed that they clustered around the pump, while workers at a nearby brewery, who drank beer instead of water,
were largely spared. He persuaded local officials to remove the pump's handle, and new cases fell.`;

/**
 * A tiny real request, to see whether a model answers and how fast it starts writing.
 * Resolves { ok: true, replyMs, text } or { ok: false, error }.
 */
export async function probeModel(apiKey, model, { signal } = {}) {
  const t0 = Date.now();
  let replyMs = null;
  let text = '';
  try {
    await generate({
      apiKey, model, signal,
      req: { system: 'You summarize text accurately and concisely.', parts: [{ text: `Summarize this in 2 short bullet points:\n\n${PROBE_TEXT}` }], generationConfig: {} },
      timeouts: { connect: 20000, firstText: 30000, stall: 20000 },
      onText: (c) => { if (replyMs === null) replyMs = Date.now() - t0; text += c; },
    });
    return { ok: true, replyMs, text };
  } catch (error) {
    return { ok: false, error, ms: Date.now() - t0 };
  }
}

/**
 * Streams text chunks from the model.
 * onProgress receives { type: 'connected' | 'thinking' | 'text' | 'done', ... } events.
 * Gives up (retryable GeminiError with timeout: true) if Gemini doesn't connect, doesn't start
 * writing, or stalls mid-answer within the given times.
 */
export async function* streamGenerate({
  apiKey, model, system, parts, generationConfig = {}, signal, onProgress = () => {},
  timeouts = {},
}) {
  const { connect = 60000, firstText = 150000, stall = 60000 } = timeouts;
  const ctrl = new AbortController();
  const stopFromOutside = () => ctrl.abort();
  signal?.addEventListener('abort', stopFromOutside, { once: true });
  let timer = null;
  let timeoutReason = '';
  const arm = (ms, reason) => {
    clearTimeout(timer);
    timer = setTimeout(() => { timeoutReason = reason; ctrl.abort(); }, ms);
  };
  const fail = (e) => {
    if (e instanceof GeminiError) return e;
    if (e.name === 'AbortError' && timeoutReason) {
      return new GeminiError(timeoutReason, { retryable: true, timeout: true, raw: 'client timeout' });
    }
    if (e.name === 'AbortError') return e; // stopped by the user
    return new GeminiError(`Connection to Gemini failed (${e.message}).`, { retryable: true, raw: e.message });
  };

  const started = Date.now();
  let gotText = false;
  let thoughtChunks = 0;
  let finish = null;
  let usage = null;

  try {
    arm(connect, `${model} received the request but sent no reply within ${connect / 1000}s (usually means the model is overloaded).`);
    const res = await fetch(`${BASE}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts }],
        generationConfig: { maxOutputTokens: 16384, ...generationConfig },
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw await toError(res, model);
    onProgress({ type: 'connected', status: res.status, ms: Date.now() - started });
    arm(firstText,
      `${model} accepted the request but hadn't written anything after ${firstText / 1000}s` +
      ' (it was probably stuck thinking or queued on the free tier).');

    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';

    const handle = function* (event) {
      const data = event
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (!data) return;
      let json;
      try { json = JSON.parse(data); } catch { return; }
      if (json.error) {
        throw new GeminiError(`Gemini reported an error mid-answer: ${json.error.message}`,
          { status: json.error.code || 0, retryable: true, raw: json.error.message });
      }
      const block = json.promptFeedback?.blockReason;
      if (block) throw new GeminiError(`Gemini declined to process this content (${block}).`, { status: 400, raw: block });
      if (json.usageMetadata) usage = json.usageMetadata;
      const cand = json.candidates?.[0];
      for (const p of cand?.content?.parts || []) {
        if (p.thought) {
          if (thoughtChunks++ === 0) onProgress({ type: 'thinking', ms: Date.now() - started });
          continue;
        }
        if (p.text) {
          if (!gotText) onProgress({ type: 'text', ms: Date.now() - started });
          gotText = true;
          arm(stall, `${model} stopped sending text for ${stall / 1000}s in the middle of the answer.`);
          yield p.text;
        }
      }
      if (cand?.finishReason) finish = cand.finishReason;
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value.replace(/\r/g, '');
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const event = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        yield* handle(event);
      }
    }
    if (buf.trim()) yield* handle(buf);
  } catch (e) {
    throw fail(e);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stopFromOutside);
  }

  onProgress({ type: 'done', ms: Date.now() - started, finish, usage, thoughtChunks });
  if (!gotText) {
    if (finish === 'SAFETY' || finish === 'PROHIBITED_CONTENT') {
      throw new GeminiError('Gemini declined to summarize this content (safety filter).', { status: 400, raw: finish });
    }
    throw new GeminiError(`${model} finished without writing anything (finish reason: ${finish || 'none'}).`,
      { status: 200, retryable: true, raw: String(finish) });
  }
  if (finish === 'MAX_TOKENS') yield '\n\n*(Summary cut off: hit the output length limit.)*';
}
