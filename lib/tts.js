// Read-aloud: natural voices from Gemini's text-to-speech models (free tier), with the browser's
// built-in voices as an unlimited fallback. Both support pause/resume and adjustable speed.

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const GEMINI_VOICES = [
  ['Kore', 'Kore (firm, clear)'], ['Charon', 'Charon (informative)'], ['Aoede', 'Aoede (breezy)'],
  ['Puck', 'Puck (upbeat)'], ['Fenrir', 'Fenrir (excitable)'], ['Leda', 'Leda (youthful)'],
  ['Orus', 'Orus (firm)'], ['Zephyr', 'Zephyr (bright)'], ['Sulafat', 'Sulafat (warm)'],
  ['Gacrux', 'Gacrux (mature)'], ['Schedar', 'Schedar (even)'], ['Iapetus', 'Iapetus (clear)'],
];

// Best free speech models first. Pro voices aren't on the free tier.
export function rankTtsModels(models) {
  return models
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((id) => /-tts/.test(id) && !/pro/.test(id))
    .map((id) => {
      const v = parseFloat((id.match(/^gemini-(\d+(?:\.\d+)?)/) || [])[1] || '0');
      return { id, score: v * 10 + (/lite/.test(id) ? 0 : 3) - (/preview/.test(id) ? 15 : 0) };
    })
    .sort((a, b) => b.score - a.score)
    .map((m) => m.id);
}

// Turn the Markdown summary into speakable sections: [{ heading, text }]
export function speechSections(markdown) {
  const sections = [];
  let current = null;
  const clean = (s) => s
    .replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\](?!\()/g, '')           // [12:34] timestamps
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1')              // links -> text
    .replace(/[*_`#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const sentence = (s) => (s && !/[.!?:;]$/.test(s) ? s + '.' : s);
  for (const line of (markdown || '').split('\n')) {
    const h = line.match(/^\s*#{1,6}\s+(.*)$/);
    if (h) {
      current = { heading: clean(h[1]), lines: [] };
      sections.push(current);
      continue;
    }
    const text = clean(line.replace(/^\s*([-*+]|\d+[.)])\s+/, ''));
    if (!text || /^-{3,}$/.test(line.trim())) continue;
    if (!current) { current = { heading: '', lines: [] }; sections.push(current); }
    current.lines.push(sentence(text));
  }
  return sections
    .map((s) => ({ heading: s.heading, text: [sentence(s.heading), ...s.lines].filter(Boolean).join(' ') }))
    .filter((s) => s.text);
}

// Group sections into chunks: the first one small so audio starts quickly, then ~300 words each.
export function speechChunks(markdown, maxWords = 300) {
  const chunks = [];
  for (const s of speechSections(markdown)) {
    const words = s.text.split(/\s+/).length;
    const last = chunks[chunks.length - 1];
    if (last && chunks.length > 1 && last.words + words <= maxWords) {
      last.text += '\n\n' + s.text;
      last.words += words;
    } else {
      chunks.push({ text: s.text, words });
    }
  }
  return chunks;
}

function pcmToWav(bytes, sampleRate = 24000) {
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + bytes.length, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, bytes.length, true);
  return new Blob([header, bytes], { type: 'audio/wav' });
}

export async function synthesize({ apiKey, model, text, voice, signal }) {
  let res;
  try {
    res = await fetch(`${BASE}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        // Only the text itself: speech models read any instruction aloud too.
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
        },
      }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000),
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error(e.name === 'TimeoutError' ? `${model} took more than 90s to make the audio` : `${model}: ${e.message}`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const raw = body.error?.message || res.statusText;
    const err = new Error(res.status === 429
      ? `${model}: free-tier speech limit reached${/limit:\s*0\b/.test(raw) ? ' (not on the free tier)' : ''}`
      : res.status === 503 ? `${model} is overloaded right now` : `${model}: HTTP ${res.status} ${raw.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  const part = body.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
  if (!part) throw new Error(`${model} returned no audio (finish reason: ${body.candidates?.[0]?.finishReason || 'none'})`);

  const bin = atob(part.inlineData.data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const mime = part.inlineData.mimeType || '';
  if (/wav/i.test(mime)) return new Blob([bytes], { type: 'audio/wav' });
  const rate = Number((mime.match(/rate=(\d+)/) || [])[1]) || 24000; // raw 16-bit PCM
  return pcmToWav(bytes, rate);
}

/**
 * Reads chunks aloud with Gemini voices, preparing the next chunk while the current one plays.
 * onState({ status: 'preparing'|'playing'|'paused'|'done'|'error', index, total, model, message })
 */
export class GeminiReader {
  constructor({ apiKey, models, voice, speed, onState }) {
    Object.assign(this, { apiKey, models, voice, speed, onState });
    this.ctrl = new AbortController();
    this.audio = null;
    this.jobs = [];
    this.stopped = false;
    this.paused = false;
    this.modelIndex = 0;
  }

  async prepare(i) {
    if (!this.jobs[i]) {
      this.jobs[i] = (async () => {
        let lastErr;
        while (this.modelIndex < this.models.length) {
          const model = this.models[this.modelIndex];
          try {
            const blob = await synthesize({ apiKey: this.apiKey, model, text: this.chunks[i].text, voice: this.voice, signal: this.ctrl.signal });
            this.model = model;
            return blob;
          } catch (e) {
            if (this.ctrl.signal.aborted) throw e;
            lastErr = e;
            this.modelIndex++; // this model failed: use the next one from now on
          }
        }
        throw lastErr || new Error('No speech model is available for your key');
      })();
      this.jobs[i].catch(() => {});
    }
    return this.jobs[i];
  }

  async start(chunks) {
    this.chunks = chunks;
    for (let i = 0; i < chunks.length && !this.stopped; i++) {
      this.onState({ status: 'preparing', index: i, total: chunks.length, model: this.models[this.modelIndex] });
      let blob;
      try {
        blob = await this.prepare(i);
      } catch (e) {
        if (!this.stopped) this.onState({ status: 'error', message: e.message, index: i, total: chunks.length });
        return;
      }
      if (this.stopped) return;
      if (i + 1 < chunks.length) this.prepare(i + 1); // get the next part ready while this one plays
      await this.play(blob, i);
    }
    if (!this.stopped) this.onState({ status: 'done' });
  }

  play(blob, i) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const audio = (this.audio = new Audio(url));
      audio.preservesPitch = true;
      audio.playbackRate = this.speed;
      audio.onended = audio.onerror = () => {
        URL.revokeObjectURL(url);
        if (this.audio === audio) this.audio = null;
        resolve();
      };
      this.resolveCurrent = resolve;
      audio.play().then(() => {
        if (this.paused) audio.pause();
        this.onState({ status: this.paused ? 'paused' : 'playing', index: i, total: this.chunks.length, model: this.model });
      }).catch(() => resolve());
    });
  }

  pause() { this.paused = true; this.audio?.pause(); this.onState({ status: 'paused' }); }
  resume() { this.paused = false; this.audio?.play(); this.onState({ status: 'playing', model: this.model }); }
  setSpeed(speed) { this.speed = speed; if (this.audio) this.audio.playbackRate = speed; }
  stop() {
    this.stopped = true;
    this.ctrl.abort();
    if (this.audio) { this.audio.pause(); this.audio.src = ''; }
    this.resolveCurrent?.();
  }
}

/** Same interface, using the browser's built-in speech voices (free, unlimited, works offline). */
export class BrowserReader {
  constructor({ voiceName, speed, onState }) {
    Object.assign(this, { voiceName, speed, onState });
    this.stopped = false;
    this.paused = false;
  }

  static voices() {
    return speechSynthesis.getVoices();
  }

  start(chunks) {
    // Speak sentence by sentence: Chromium cuts off very long utterances.
    const sentences = chunks.flatMap((c) => c.text.match(/[^.!?]+[.!?]+|\S[^.!?]*$/g) || []).map((s) => s.trim()).filter(Boolean);
    const voice = BrowserReader.voices().find((v) => v.name === this.voiceName) || null;
    this.queue = sentences;
    this.voice = voice;
    this.i = 0;
    this.onState({ status: 'playing', model: voice ? voice.name : 'browser voice' });
    speechSynthesis.cancel();
    this.next();
  }

  next() {
    if (this.stopped) return;
    if (this.i >= this.queue.length) { this.onState({ status: 'done' }); return; }
    const u = new SpeechSynthesisUtterance(this.queue[this.i]);
    if (this.voice) u.voice = this.voice;
    u.rate = this.speed;
    u.onend = () => { this.i++; this.next(); };
    u.onerror = (e) => {
      if (this.stopped || e.error === 'interrupted' || e.error === 'canceled') return;
      this.onState({ status: 'error', message: `Browser voice error: ${e.error}` });
    };
    this.current = u;
    speechSynthesis.speak(u);
  }

  pause() { this.paused = true; speechSynthesis.pause(); this.onState({ status: 'paused' }); }
  resume() { this.paused = false; speechSynthesis.resume(); this.onState({ status: 'playing', model: this.voice?.name || 'browser voice' }); }
  setSpeed(speed) {
    // Takes effect from the next sentence (the Web Speech API can't change a sentence mid-way).
    this.speed = speed;
  }
  stop() { this.stopped = true; speechSynthesis.cancel(); }
}
