// Read-aloud: natural voices from Gemini's text-to-speech models (free tier), with the browser's
// built-in voices as an unlimited fallback. Both readers expose the same controls: pause/resume, speed, and a
// timeline (position, duration, seek, skip) for the player in lib/player.js.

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
    const timedOut = e.name === 'TimeoutError';
    const err = new Error(timedOut ? `${model} took more than 90s to make the audio` : `${model}: ${e.message}`);
    err.network = !timedOut || !!globalThis.document?.hidden; // the connection's fault, not the model's: worth trying again
    throw err;
  }
  let body = {};
  try {
    body = await res.json();
  } catch (e) {
    if (signal?.aborted) throw e;
    if (res.ok) throw Object.assign(new Error(`${model}: the connection was cut off`), { network: true });
  }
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
  if (/wav/i.test(mime)) {
    const blob = new Blob([bytes], { type: 'audio/wav' });
    const v = new DataView(bytes.buffer);
    blob.seconds = bytes.length > 44 ? (bytes.length - 44) / (v.getUint32(28, true) || 48000) : 0;
    return blob;
  }
  const rate = Number((mime.match(/rate=(\d+)/) || [])[1]) || 24000; // raw 16-bit PCM
  const blob = pcmToWav(bytes, rate);
  blob.seconds = bytes.length / (rate * 2);
  return blob;
}

// Speech runs at about 150 words a minute at 1×: used to size parts that aren't ready yet.
const estimateSeconds = (text) => (text.match(/\S+/g) || []).length / 2.5;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Waits before trying a dropped connection again: a few seconds, or until the app is back on screen or online.
function connectionPause(ms = 5000) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onShow);
      removeEventListener('online', done);
      resolve();
    };
    const onShow = () => { if (!document.hidden) done(); };
    const timer = setTimeout(done, ms);
    document.addEventListener('visibilitychange', onShow);
    addEventListener('online', done);
  });
}

// Phones suspend a web page when the screen is off and it isn't playing anything. So while a part is being made, an
// inaudible hum (40 Hz at about -69 dB) plays in its place. It isn't pure silence because browsers don't count that as
// playing.
let humUrl = null;
function hum() {
  if (!humUrl) {
    const rate = 8000, pcm = new Int16Array(rate * 10);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(16 * Math.sin((2 * Math.PI * 40 * i) / rate));
    humUrl = URL.createObjectURL(pcmToWav(new Uint8Array(pcm.buffer), rate));
  }
  return humUrl;
}

/** An audio element that is already running. Create it right in the tap that starts reading, so it may play later. */
export function openAudio() {
  const audio = new Audio(hum());
  audio.loop = true;
  audio.play().catch(() => {});
  return audio;
}

export function closeAudio(audio) {
  audio.onended = audio.onloadedmetadata = audio.onpause = audio.onplay = null;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
}

/**
 * Reads chunks aloud with Gemini voices. While one part plays, all the following ones are made, so that soon nothing
 * depends on the connection any more. One audio element (from openAudio) plays everything, without a break the phone
 * could take for the end.
 * The timeline (in seconds at 1×) covers the whole summary: real lengths for parts already made, estimates for
 * the rest. Seeking into a part that isn't made yet makes it first ('preparing').
 * onState({ status: 'preparing'|'playing'|'paused'|'done'|'error', index, total, model, message })
 */
export class GeminiReader {
  constructor({ apiKey, models, voice, speed, onState, audio }) {
    Object.assign(this, { apiKey, models, voice, speed, onState });
    this.kind = 'gemini';
    this.ctrl = new AbortController();
    this.audio = audio || openAudio();
    this.audio.preservesPitch = true;
    this.holding = true;  // the hum is playing, not a part
    this.jobs = [];
    this.blobs = [];
    this.stopped = false;
    this.paused = false;
    this.ended = false;
    this.modelIndex = 0;
    this.gen = 0;
    this.i = 0;
    this.pendingOffset = 0;
    // The system can pause and resume too (a call, unplugged headphones): keep the buttons in step.
    this.audio.onpause = () => {
      if (!this.paused && this.audio.paused && !this.audio.ended) { this.paused = true; this.report(); }
    };
    this.audio.onplay = () => {
      if (this.paused && !this.audio.paused) { this.paused = false; this.report(); }
    };
  }

  report() {
    const status = this.paused ? 'paused' : this.holding ? 'preparing' : 'playing';
    this.onState({ status, index: this.i, total: this.chunks.length, model: this.holding ? this.models[this.modelIndex] : this.model });
  }

  prepare(i) {
    if (!this.jobs[i]) {
      this.jobs[i] = this.make(i);
      this.jobs[i].catch(() => { this.jobs[i] = null; }); // may be tried again later
    }
    return this.jobs[i];
  }

  async make(i) {
    let lastErr, drops = 0, waited = false;
    while (this.modelIndex < this.models.length) {
      const model = this.models[this.modelIndex];
      try {
        const blob = await synthesize({ apiKey: this.apiKey, model, text: this.chunks[i].text, voice: this.voice, signal: this.ctrl.signal });
        this.model = model;
        if (blob.seconds) this.durs[i] = blob.seconds;
        this.blobs[i] = blob;
        return blob;
      } catch (e) {
        if (this.ctrl.signal.aborted) throw e;
        lastErr = e;
        if (e.network) {
          // Another model wouldn't help. Be patient while the phone is locked; on screen, give up after a few tries.
          if (++drops >= (document.hidden ? 60 : 3)) throw e;
          await connectionPause();
        } else if (e.status === 429 && !waited && i > this.i) {
          waited = true; // probably the per-minute limit, and this part isn't needed yet
          await pause(20000);
        } else if (this.models[this.modelIndex] === model) {
          this.modelIndex++; // this model failed: use the next one from now on
        }
        if (this.ctrl.signal.aborted) throw e;
      }
    }
    throw lastErr || new Error('No speech model is available for your key');
  }

  // Everything from the current part to the end is made: the connection isn't needed any more.
  get ready() { return !!this.chunks && this.chunks.every((_, j) => j < this.i || this.blobs[j]); }

  async prepareRest(gen) {
    for (let j = this.i + 1; j < this.chunks.length && gen === this.gen && !this.stopped; j++) {
      try { await this.prepare(j); } catch { return; } // tried again when its turn comes
    }
  }

  start(chunks, at = 0) {
    this.chunks = chunks;
    this.durs = chunks.map((c) => estimateSeconds(c.text));
    if (at > 0) this.seek(at); else this.go(0, 0);
  }

  // Put a part (or the hum) in the audio element.
  load(src, { loop = false } = {}) {
    const old = this.partUrl;
    this.partUrl = loop ? null : src;
    this.holding = loop;
    this.audio.loop = loop;
    this.audio.src = src;
    this.audio.defaultPlaybackRate = this.audio.playbackRate = loop ? 1 : this.speed; // loading resets the speed
    if (old) URL.revokeObjectURL(old);
  }

  // Play part i from `offset` seconds (or just load it there, when paused).
  async go(i, offset) {
    const gen = ++this.gen;
    const { audio } = this;
    const total = this.chunks.length;
    audio.onended = audio.onloadedmetadata = null;
    this.i = i;
    this.pendingOffset = offset;
    this.ended = false;
    if (!this.blobs[i]) {
      if (!this.holding) this.load(hum(), { loop: true });
      if (!this.paused) audio.play().catch(() => {});
      this.report();
    }
    let blob;
    try {
      blob = await this.prepare(i);
    } catch (e) {
      if (gen === this.gen && !this.stopped) this.onState({ status: 'error', message: e.message, index: i, total });
      return;
    }
    if (gen !== this.gen || this.stopped) return;
    audio.onloadedmetadata = () => {
      if (gen !== this.gen) return;
      if (Number.isFinite(audio.duration)) this.durs[i] = audio.duration;
      if (offset > 0) audio.currentTime = Math.min(offset, Math.max(0, audio.duration - 0.05));
    };
    audio.onended = () => {
      if (gen !== this.gen) return;
      if (i + 1 < total) this.go(i + 1, 0);
      else { this.ended = true; this.paused = true; this.onState({ status: 'done' }); }
    };
    this.load(URL.createObjectURL(blob));
    this.prepareRest(gen);
    if (!this.paused) {
      try {
        await audio.play();
      } catch {
        if (gen !== this.gen) return;
        this.paused = true; // playing was refused: shown as paused
      }
    }
    if (gen === this.gen) this.report();
  }

  startOf(i) { return this.durs.slice(0, i).reduce((a, b) => a + b, 0); }
  get duration() { return this.durs ? this.durs.reduce((a, b) => a + b, 0) : 0; }
  get position() {
    if (!this.durs) return 0;
    if (this.ended) return this.duration;
    const within = !this.holding && this.audio.readyState >= 1 ? this.audio.currentTime : this.pendingOffset;
    return this.startOf(this.i) + within;
  }

  seek(t) {
    if (!this.durs) return;
    t = Math.max(0, Math.min(t, this.duration - 0.1));
    let i = 0;
    while (i < this.durs.length - 1 && t >= this.startOf(i + 1)) i++;
    const offset = t - this.startOf(i);
    if (this.ended) { this.paused = false; this.go(i, offset); return; }
    if (i === this.i && !this.holding && this.audio.readyState >= 1) {
      this.audio.currentTime = offset;
      this.report();
    } else {
      this.go(i, offset);
    }
  }
  skip(seconds) { this.seek(this.position + seconds); }

  pause() { this.paused = true; this.audio.pause(); this.report(); }
  resume() {
    this.paused = false;
    if (this.ended) { this.go(0, 0); return; } // play again from the start
    this.audio.play().catch(() => {});
    this.report();
  }
  setSpeed(speed) { this.speed = speed; if (!this.holding) this.audio.defaultPlaybackRate = this.audio.playbackRate = speed; }
  stop() {
    this.stopped = true;
    this.gen++;
    this.ctrl.abort();
    closeAudio(this.audio);
    if (this.partUrl) URL.revokeObjectURL(this.partUrl);
    this.partUrl = null;
  }
}

/**
 * Same controls with the browser's built-in voices (free, unlimited, works offline). The Web Speech API can't jump
 * inside a sentence, so the timeline is estimated and seeking moves to the nearest sentence.
 */
export class BrowserReader {
  constructor({ voiceName, speed, onState }) {
    Object.assign(this, { voiceName, speed, onState });
    this.kind = 'browser';
    this.stopped = false;
    this.paused = false;
    this.ended = false;
    this.gen = 0;
  }

  static voices() {
    return 'speechSynthesis' in globalThis ? speechSynthesis.getVoices() : [];
  }

  start(chunks, at = 0) {
    // Speak sentence by sentence: Chromium cuts off very long utterances.
    this.queue = chunks.flatMap((c) => c.text.match(/[^.!?]+[.!?]+|\S[^.!?]*$/g) || []).map((x) => x.trim()).filter(Boolean);
    this.durs = this.queue.map(estimateSeconds);
    this.voice = BrowserReader.voices().find((v) => v.name === this.voiceName) || null;
    this.i = 0;
    if (at > 0) this.seek(at); else this.speakFrom(0);
  }

  speakFrom(i) {
    const gen = ++this.gen;
    speechSynthesis.cancel();
    this.i = i;
    this.ended = false;
    this.sentenceStart = Date.now();
    if (this.paused) { this.onState({ status: 'paused' }); return; }
    this.onState({ status: 'playing', model: this.voice ? this.voice.name : 'built-in voice' });
    const next = () => {
      if (gen !== this.gen || this.stopped) return;
      if (this.i >= this.queue.length) { this.ended = true; this.paused = true; this.onState({ status: 'done' }); return; }
      const u = new SpeechSynthesisUtterance(this.queue[this.i]);
      if (this.voice) u.voice = this.voice;
      u.rate = this.speed;
      let started = false;
      u.onstart = () => { started = true; this.sentenceStart = Date.now(); };
      u.onend = () => {
        if (gen !== this.gen || this.paused) return;
        // Some systems have no working speech engine: sentences "end" at once without ever starting.
        if (!started) {
          this.stopped = true;
          this.onState({ status: 'error', message: "This device's built-in voice isn't working (no speech engine answered)." });
          return;
        }
        this.i++;
        next();
      };
      u.onerror = (e) => {
        if (gen !== this.gen || this.stopped || e.error === 'interrupted' || e.error === 'canceled') return;
        this.onState({ status: 'error', message: `Built-in voice error: ${e.error}` });
      };
      speechSynthesis.speak(u);
    };
    next();
  }

  startOf(i) { return this.durs.slice(0, i).reduce((a, b) => a + b, 0); }
  get duration() { return this.durs ? this.durs.reduce((a, b) => a + b, 0) : 0; }
  get position() {
    if (!this.durs) return 0;
    if (this.ended) return this.duration;
    const within = this.paused ? 0 : Math.min(this.durs[this.i] || 0, ((Date.now() - this.sentenceStart) / 1000) * this.speed);
    return this.startOf(this.i) + within;
  }

  seek(t) {
    if (!this.durs) return;
    let i = 0;
    while (i < this.durs.length - 1 && t >= this.startOf(i + 1)) i++;
    if (this.ended) this.paused = false;
    this.speakFrom(i);
  }
  skip(seconds) {
    // At least one sentence, so a skip always moves.
    const target = this.position + seconds;
    let i = 0;
    while (i < this.durs.length - 1 && target >= this.startOf(i + 1)) i++;
    if (i === this.i) i = Math.max(0, Math.min(this.queue.length - 1, this.i + Math.sign(seconds)));
    if (this.ended) this.paused = false;
    this.speakFrom(i);
  }

  // Pausing restarts the current sentence on resume: speechSynthesis.pause() is unreliable on Android.
  pause() { this.paused = true; this.gen++; speechSynthesis.cancel(); this.onState({ status: 'paused' }); }
  resume() { this.paused = false; this.speakFrom(this.ended ? 0 : this.i); }
  setSpeed(speed) {
    this.speed = speed;
    if (!this.paused && !this.ended) this.speakFrom(this.i); // apply now, from the current sentence
  }
  stop() { this.stopped = true; this.gen++; speechSynthesis.cancel(); }
}
