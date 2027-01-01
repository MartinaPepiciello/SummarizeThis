// The read-aloud player, shared by the extension's panel and the phone app: play/pause, back/forward 10 seconds,
// a seek bar, speed and stop. It also registers with the system's media controls (lock screen, notification
// shade, headphone buttons) where the browser supports it.

import { GeminiReader, BrowserReader, speechChunks, openAudio, closeAudio } from './tts.js';

const SPEEDS = [0.8, 1, 1.15, 1.3, 1.5, 1.75, 2];
const ICON = {
  speaker: '<path d="M11 5L6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/>',
  play: '<path d="M8 5.5v13l10.5-6.5z" class="fill"/>',
  pause: '<rect x="6.5" y="5" width="4" height="14" rx="1" class="fill"/><rect x="13.5" y="5" width="4" height="14" rx="1" class="fill"/>',
  back: '<path d="M4 12a8 8 0 1 0 2.4-5.7M4 4v5h5"/><text x="12" y="15.5" text-anchor="middle">10</text>',
  fwd: '<path d="M20 12a8 8 0 1 1-2.4-5.7M20 4v5h-5"/><text x="12" y="15.5" text-anchor="middle">10</text>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5" class="fill"/>',
};
const svg = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[name]}</svg>`;
const fmt = (s) => {
  s = Math.max(0, Math.round(s || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export class Player {
  /**
   * root: the element to draw the player in.
   * options:
   *   settings(): Promise<{ source: 'gemini'|'browser', apiKey, voice, browserVoice }>
   *   ttsModels(apiKey): Promise<string[]>  Gemini speech models to use, best first
   *   speed: starting speed; onSpeed(speed): save it
   *   artwork: icon URL for the system media controls
   *   keepScreenOn: (phones) don't let the screen turn itself off while sound still depends on it: until all
   *     the audio is made, and all the time with the built-in voice, which phones stop when the screen is off
   */
  constructor(root, options) {
    this.root = root;
    this.opts = options;
    this.speed = Number(options.speed) || 1;
    this.reader = null;
    this.key = null;      // which summary is loaded
    this.markdown = '';
    this.title = '';
    this.dragging = false;
    this.build();
    this.starts = 0;
    this.wakeLock = null;
    this.lockRetryAt = 0;
    setInterval(() => { this.tick(); this.updateWakeLock(); }, 250);
  }

  build() {
    this.root.innerHTML = `
      <div class="player">
        <div class="pl-row">
          <button type="button" class="read-btn pl-start">${svg('speaker')}<span>Read aloud</span></button>
          <button type="button" class="pl-btn pl-back" title="Back 10 seconds" aria-label="Back 10 seconds" hidden>${svg('back')}</button>
          <button type="button" class="pl-btn pl-play" title="Pause" aria-label="Pause" hidden>${svg('pause')}</button>
          <button type="button" class="pl-btn pl-fwd" title="Forward 10 seconds" aria-label="Forward 10 seconds" hidden>${svg('fwd')}</button>
          <select class="pl-speed" title="Reading speed" aria-label="Reading speed">
            ${SPEEDS.map((s) => `<option value="${s}">${s}×</option>`).join('')}
          </select>
          <button type="button" class="pl-btn pl-stop" title="Stop reading" aria-label="Stop reading" hidden>${svg('stop')}</button>
        </div>
        <div class="pl-seek" hidden>
          <span class="pl-cur">0:00</span>
          <input type="range" class="pl-bar" min="0" max="1000" value="0" aria-label="Position">
          <span class="pl-dur">0:00</span>
        </div>
        <div class="read-status pl-status"></div>
      </div>`;
    const q = (c) => this.root.querySelector(c);
    this.el = {
      start: q('.pl-start'), back: q('.pl-back'), play: q('.pl-play'), fwd: q('.pl-fwd'), stop: q('.pl-stop'),
      speed: q('.pl-speed'), seek: q('.pl-seek'), cur: q('.pl-cur'), dur: q('.pl-dur'), bar: q('.pl-bar'), status: q('.pl-status'),
    };
    this.el.speed.value = String(this.speed);
    this.el.start.onclick = () => this.start();
    this.el.play.onclick = () => this.toggle();
    this.el.back.onclick = () => this.reader?.skip(-10);
    this.el.fwd.onclick = () => this.reader?.skip(10);
    this.el.stop.onclick = () => this.stop();
    this.el.speed.onchange = () => {
      this.speed = Number(this.el.speed.value) || 1;
      this.reader?.setSpeed(this.speed);
      this.opts.onSpeed?.(this.speed);
      this.updatePositionState();
    };
    // Dragging shows where you'll land; letting go jumps there.
    this.el.bar.oninput = () => {
      this.dragging = true;
      this.el.cur.textContent = fmt((this.el.bar.value / 1000) * (this.reader?.duration || 0));
    };
    this.el.bar.onchange = () => {
      this.dragging = false;
      if (this.reader) this.reader.seek((this.el.bar.value / 1000) * this.reader.duration);
    };
  }

  /** Show the player for a summary. A different summary stops whatever was playing. */
  load({ key, markdown, title }) {
    if (key !== this.key) {
      this.stop();
      this.key = key;
    }
    this.markdown = markdown || '';
    this.title = title || '';
  }

  get active() { return !!this.reader; }

  /** Set the speed (e.g. the saved one at startup). */
  setSpeed(speed) {
    this.speed = Number(speed) || 1;
    if (![...this.el.speed.options].some((o) => Number(o.value) === this.speed)) this.speed = 1;
    this.el.speed.value = String(this.speed);
    this.reader?.setSpeed(this.speed);
  }

  async start(at = 0, forceBrowser = false) {
    const chunks = speechChunks(this.markdown);
    if (!chunks.length) return;
    this.reader?.stop();
    const id = ++this.starts;
    const audio = forceBrowser ? null : openAudio(); // right away: browsers only allow it in response to the tap
    const s = await this.opts.settings();
    let models = [];
    if (!forceBrowser && s.source === 'gemini' && s.apiKey) {
      try { models = await this.opts.ttsModels(s.apiKey); } catch { models = []; }
    }
    if (audio && (id !== this.starts || !models.length)) closeAudio(audio);
    if (id !== this.starts) return; // stopped or started again meanwhile
    const onState = (st) => { if (this.reader === reader) this.onState(st); };
    const reader = models.length
      ? new GeminiReader({ apiKey: s.apiKey, models, voice: s.voice, speed: this.speed, onState, audio })
      : new BrowserReader({ voiceName: s.browserVoice, speed: this.speed, onState });
    this.reader = reader;
    this.status = '';
    this.setupMediaSession();
    this.showControls(true);
    reader.start(chunks, at);
    if (forceBrowser) this.setStatus(this.fallbackNote);
  }

  toggle() {
    const r = this.reader;
    if (!r) return this.start();
    if (r.paused) r.resume(); else r.pause();
  }

  stop() {
    this.starts++;
    this.reader?.stop();
    this.reader = null;
    this.updateWakeLock();
    this.showControls(false);
    this.setStatus('');
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'none';
  }

  onState(st) {
    const part = st.total > 1 && st.index != null ? ` (part ${st.index + 1} of ${st.total})` : '';
    if (st.status === 'preparing') {
      this.setPlaying(true);
      this.setStatus(`Making audio with ${st.model}${part}…`);
    } else if (st.status === 'playing') {
      this.setPlaying(true);
      this.setStatus(this.fallbackNote || `Reading with ${st.model || 'voice'}${part}`);
    } else if (st.status === 'paused') {
      this.setPlaying(false);
      this.setStatus('Paused');
    } else if (st.status === 'done') {
      this.setPlaying(false);
      this.setStatus('Finished. Press play to listen again.');
    } else if (st.status === 'error') {
      if (this.reader?.kind === 'gemini') {
        // Natural voices failed: carry on from the same spot with the built-in voice.
        const at = this.reader.position;
        this.fallbackNote = `Natural voice unavailable (${st.message}). Using the built-in voice.`;
        this.start(at, true);
      } else {
        this.stop();
        this.setStatus(st.message);
      }
    }
    this.updatePositionState();
  }

  showControls(on) {
    if (!on) this.fallbackNote = '';
    this.el.start.hidden = on;
    for (const b of [this.el.back, this.el.play, this.el.fwd, this.el.stop]) b.hidden = !on;
    this.el.seek.hidden = !on;
    this.root.classList.toggle('playing', on);
    if (on) this.setPlaying(true);
  }

  setPlaying(playing) {
    this.el.play.innerHTML = svg(playing ? 'pause' : 'play');
    this.el.play.title = playing ? 'Pause' : 'Play';
    this.el.play.setAttribute('aria-label', this.el.play.title);
    if ('mediaSession' in navigator && this.reader) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  }

  setStatus(text) { this.el.status.textContent = text || ''; }

  tick() {
    const r = this.reader;
    if (!r || this.dragging) return;
    const dur = r.duration, pos = Math.min(r.position, dur);
    const approx = r.kind === 'browser' ? '~' : '';
    this.el.cur.textContent = fmt(pos);
    this.el.dur.textContent = approx + fmt(dur);
    this.el.bar.value = dur ? Math.round((pos / dur) * 1000) : 0;
  }

  async updateWakeLock() {
    if (!this.opts.keepScreenOn || !('wakeLock' in navigator) || this.lockPending || Date.now() < this.lockRetryAt) return;
    const r = this.reader;
    const wanted = !!r && !document.hidden && (r.kind === 'browser' ? !r.paused : !r.ended && !r.ready);
    if (wanted === !!this.wakeLock) return;
    this.lockPending = true;
    try {
      if (wanted) {
        const lock = await navigator.wakeLock.request('screen');
        lock.addEventListener('release', () => { if (this.wakeLock === lock) this.wakeLock = null; });
        this.wakeLock = lock;
      } else {
        const lock = this.wakeLock;
        this.wakeLock = null;
        await lock.release();
      }
    } catch { this.lockRetryAt = Date.now() + 10000; /* not allowed right now (e.g. battery saver) */ }
    this.lockPending = false;
  }

  setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    try {
      ms.metadata = new MediaMetadata({
        title: this.title || 'Summary',
        artist: 'Summarize This',
        artwork: this.opts.artwork ? [{ src: this.opts.artwork, sizes: '192x192', type: 'image/png' }] : [],
      });
    } catch { /* not supported */ }
    const set = (action, fn) => { try { ms.setActionHandler(action, fn); } catch { /* unsupported action */ } };
    set('play', () => this.reader?.resume());
    set('pause', () => this.reader?.pause());
    set('stop', () => this.stop());
    set('seekbackward', (d) => this.reader?.skip(-(d.seekOffset || 10)));
    set('seekforward', (d) => this.reader?.skip(d.seekOffset || 10));
    set('seekto', (d) => this.reader?.seek(d.seekTime));
    set('previoustrack', () => this.reader?.skip(-10));
    set('nexttrack', () => this.reader?.skip(10));
  }

  updatePositionState() {
    const r = this.reader;
    if (!r || !('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const duration = r.duration;
    if (!duration) return;
    try {
      navigator.mediaSession.setPositionState({ duration, position: Math.min(r.position, duration), playbackRate: this.speed });
    } catch { /* invalid state while switching parts */ }
  }
}
