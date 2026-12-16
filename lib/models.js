// Smart automatic model choice, shared by the extension and the web app.
//
// Google's free models change speed from minute to minute: one answers in 3s, then refuses ("high demand"),
// then accepts a request and stays silent for a minute. So instead of a fixed order, this keeps a small
// record of how each model actually behaved for you and uses it three ways:
//
// 1. Order: prefer the best model that has recently answered quickly. Quality (bigger, newer models) is
//    traded against waiting time, so a big model only wins when it isn't much slower than a lighter one.
//    Models whose last attempt failed are set aside (tried only if nothing else works).
// 2. Backup: if the chosen model hasn't started writing within a few seconds of its usual time, the next
//    one starts in parallel and whichever writes first is used. You never wait for a stuck model.
// 3. Re-checks: models that were set aside, or are new (Google adds models over time), are re-checked in
//    the background with a tiny request after a summary, never while you wait. A model that recovers or
//    turns out fast moves up by itself.
//
// Everything here is plain logic on a `stats` object; callers load and save it (chrome.storage or localStorage).

const QUALITY_PER_SECOND = 5;   // how many quality points one second of waiting is worth
const UNKNOWN_WAIT = 15000;     // assumed time to first text for a model we know nothing about
const STALE_AFTER = 24 * 3600e3;      // knowledge older than this is re-checked
const PROBE_EVERY = 6 * 3600e3;       // never probe the same model more often than this
const BENCH = [15 * 60e3, 60 * 60e3, 4 * 3600e3, 12 * 3600e3]; // set-aside time after 1, 2, 3, 4+ failures in a row

export function emptyStats() {
  return { v: 1, models: {} };
}

const now = () => Date.now();

// The next midnight in California (when Google's daily free limits reset), as a timestamp.
function nextPacificMidnight(t) {
  const d = new Date(t);
  const reset = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8); // 00:00 PST = 08:00 UTC
  return reset > t ? reset : reset + 24 * 3600e3;
}

// Turns an error from lib/gemini.js into an outcome kind.
export function failureKind(e) {
  const raw = e?.raw || '';
  if (e?.status === 404 || /limit:\s*0\b/.test(raw)) return 'unavailable';
  if (e?.status === 429) return /per.?day|daily|PerDay/i.test(raw) ? 'limit-day' : 'limit-minute';
  if (e?.timeout || e?.status >= 500) return 'overloaded';
  return 'other';
}

/**
 * Records what happened with a model. Returns the same stats object (mutated).
 * outcome: { type: 'ok', replyMs, probe? } | { type: 'slow', waitedMs } | { type: 'fail', kind, reason? }
 */
export function recordOutcome(stats, model, outcome, t = now()) {
  const m = (stats.models[model] ||= {});
  if (outcome.type === 'ok') {
    if (outcome.probe) {
      // A tiny probe answers faster than a real summary, so it only sets the estimate when there is no recent
      // real measurement; real use then corrects it.
      if (!m.realAt || t - m.realAt > STALE_AFTER) m.estMs = Math.max(outcome.replyMs * 1.5, outcome.replyMs + 3000);
      m.probeAt = t;
    } else {
      m.estMs = m.estMs && m.realAt && t - m.realAt < STALE_AFTER ? Math.round(m.estMs * 0.6 + outcome.replyMs * 0.4) : outcome.replyMs;
      m.realAt = t;
    }
    m.okAt = t;
    m.failStreak = 0;
    m.last = 'ok';
    delete m.until;
    delete m.reason;
  } else if (outcome.type === 'slow') {
    // Lost the race to a backup without writing anything: it takes at least this long right now.
    const seen = outcome.waitedMs * 1.5;
    m.estMs = Math.round(Math.max(seen, m.estMs ? m.estMs * 0.5 + seen * 0.5 : seen));
    m.realAt = t;
    m.last = 'slow';
  } else {
    m.last = 'fail';
    m.failAt = t;
    m.reason = outcome.reason || outcome.kind;
    if (outcome.kind === 'limit-minute') {
      m.until = t + 2 * 60e3;
      m.last = 'limited'; // not a sign of trouble: usable again in a minute or two
    } else if (outcome.kind === 'limit-day') {
      m.until = nextPacificMidnight(t);
    } else if (outcome.kind === 'unavailable') {
      m.until = t + 7 * 24 * 3600e3;
      m.unavailable = true;
    } else {
      m.failStreak = (m.failStreak || 0) + 1;
      m.until = t + BENCH[Math.min(m.failStreak, BENCH.length) - 1];
    }
  }
  return stats;
}

function stateOf(stats, id, t) {
  const m = stats.models[id];
  if (!m) return 'unknown';
  if (m.unavailable && m.until > t) return 'unavailable';
  if (m.until > t) return 'resting';
  if (m.last === 'fail') return 'unproven'; // rest is over, but it hasn't succeeded since
  return 'healthy';
}

// Expected wait for the first words, in ms. Before we know anything, assume light ("Lite") models are quick,
// which has held in every test: they're the safest backups on a fresh start.
function expectedWait(stats, id, t) {
  const m = stats.models[id];
  const guess = /lite/.test(id) ? UNKNOWN_WAIT / 2.5 : UNKNOWN_WAIT;
  if (!m?.estMs) return guess;
  const age = t - Math.max(m.realAt || 0, m.probeAt || 0);
  return age > STALE_AFTER ? Math.max(m.estMs, guess) : m.estMs;
}

function utility(stats, item, t) {
  return item.score - QUALITY_PER_SECOND * (expectedWait(stats, item.id, t) / 1000);
}

/**
 * The order to try models in.
 * ranked: [{ id, score, label }] from rankModels(). fixed: a model the user chose, or 'auto'.
 * Returns [{ id, state, estMs }] best first.
 */
export function planModels({ ranked, stats, fixed = 'auto', t = now() }) {
  const usable = ranked.filter((r) => ['healthy', 'unknown'].includes(stateOf(stats, r.id, t)));
  // First choice: the best trade-off of quality and speed. Backups only matter when the first choice is slow,
  // so they're ordered by how fast they're likely to answer (quality breaks ties).
  usable.sort((a, b) => utility(stats, b, t) - utility(stats, a, t));
  const [first, ...backups] = usable;
  backups.sort((a, b) => expectedWait(stats, a.id, t) - expectedWait(stats, b.id, t) || b.score - a.score);
  usable.splice(0, usable.length, ...(first ? [first] : []), ...backups);
  const setAside = ranked
    .filter((r) => ['resting', 'unproven'].includes(stateOf(stats, r.id, t)))
    .sort((a, b) => (stats.models[a.id].until || 0) - (stats.models[b.id].until || 0));
  const unavailable = ranked.filter((r) => stateOf(stats, r.id, t) === 'unavailable');
  let order = [...usable, ...setAside, ...unavailable].map((r) => r.id);

  if (fixed && fixed !== 'auto') {
    // Your chosen model goes first, unless it's set aside right now: then it goes right after the best
    // working one, so it still gets used when it recovers but doesn't cost a wait meanwhile.
    const rest = order.filter((id) => id !== fixed);
    const state = stateOf(stats, fixed, t);
    order = ['healthy', 'unknown'].includes(state) ? [fixed, ...rest] : [rest[0], fixed, ...rest.slice(1)].filter(Boolean);
  }
  return order.map((id) => ({ id, state: stateOf(stats, id, t), estMs: stats.models[id]?.estMs || null }));
}

// How long to give a model before also starting a backup.
// A model that has only passed a tiny background check (not a real summary lately) gets less patience: the
// check is a hint, not proof, so if it's wrong we only lose a few seconds.
export function backupAfterMs(stats, id, { slowRequest = false, t = now() } = {}) {
  const m = stats.models[id];
  const est = m?.estMs;
  const provenForReal = m?.realAt && t - m.realAt < STALE_AFTER;
  const base = !est ? 8000
    : provenForReal ? Math.min(Math.max(est * 1.5 + 2000, 4000), 15000)
    : Math.min(Math.max(est, 4000), 8000);
  return slowRequest ? base * 3 : base; // e.g. Gemini watching a whole video takes longer to start
}

/**
 * Models worth re-checking in the background after a summary made with `usedModel`: ones that could beat it
 * if they're healthy, but that are new, haven't been seen in a while, or just finished resting after failures.
 */
export function pickProbes({ ranked, stats, usedModel, max = 2, t = now() }) {
  const used = ranked.find((r) => r.id === usedModel);
  const bar = used ? utility(stats, used, t) : -Infinity;
  return ranked
    .filter((r) => r.id !== usedModel)
    .filter((r) => {
      const m = stats.models[r.id];
      const state = stateOf(stats, r.id, t);
      if (state === 'unavailable' || state === 'resting') return false;
      if (m?.probeAt && t - m.probeAt < PROBE_EVERY) return false;
      const lastSeen = Math.max(m?.realAt || 0, m?.probeAt || 0);
      const needsCheck = state === 'unknown' || state === 'unproven' || t - lastSeen > STALE_AFTER;
      // Could it beat the current pick if it turned out quick (3s)?
      return needsCheck && r.score - QUALITY_PER_SECOND * 3 > bar;
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map((r) => r.id);
}

/**
 * Runs `order` with backups: starts the first model; if it hasn't written anything after backupAfter(model) ms,
 * starts the next one too (at most `parallel` at once); the first to write wins and the others are stopped.
 * A model that fails starts the next one straight away.
 *
 * run(model, signal, emit): streams the model's answer, calling emit(textChunk); resolves when done, throws on error.
 * onEvent({ type: 'start' | 'backup' | 'restart' | 'win' | 'slow' | 'fail' | 'text', model, ms, error, midAnswer }) reports
 * progress. A model that fails mid-answer (midAnswer: true) is dropped and the next one starts over ('restart').
 * isFatal(error): errors that no other model would fix (bad key, blocked content): stop everything.
 * Resolves { model } or rejects; rejects with { failures } attached when every model failed.
 */
export function raceModels({ order, run, backupAfter, onEvent = () => {}, signal, parallel = 2, isFatal = () => false }) {
  return new Promise((resolve, reject) => {
    const queue = [...order]; // models not tried yet (a stopped backup goes back in front, see below)
    let winner = null;
    let done = false;
    let timer = null;
    const running = new Set();
    const failures = [];

    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const stopAll = (except) => { for (const a of running) if (a !== except) a.ctrl.abort(); };
    function onAbort() {
      stopAll();
      const e = new Error('Stopped');
      e.name = 'AbortError';
      finish(reject, e);
    }
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });

    const armBackup = (attempt) => {
      clearTimeout(timer);
      if (running.size >= parallel || !queue.length) return;
      timer = setTimeout(() => { if (!winner && !done) start('backup'); }, backupAfter(attempt.model));
    };

    function start(why) {
      if (done || winner) return;
      if (!queue.length) {
        if (!running.size) {
          const e = new Error(failures.at(-1)?.error?.message || 'No models to try.');
          e.failures = failures;
          finish(reject, e);
        }
        return;
      }
      const attempt = { model: queue.shift(), ctrl: new AbortController(), t0: Date.now() };
      running.add(attempt);
      onEvent({ type: why === 'backup' ? 'backup' : why === 'restart' ? 'restart' : 'start', model: attempt.model });
      armBackup(attempt);

      run(attempt.model, attempt.ctrl.signal, (chunk) => {
        if (done) return;
        if (!winner) {
          winner = attempt;
          clearTimeout(timer);
          onEvent({ type: 'win', model: attempt.model, ms: Date.now() - attempt.t0 });
          const stopped = [];
          for (const other of running) {
            if (other !== attempt) { stopped.push(other.model); onEvent({ type: 'slow', model: other.model, ms: Date.now() - other.t0 }); }
          }
          stopAll(attempt);
          // Slower but working: first in line if the winner breaks off mid-answer.
          queue.unshift(...stopped);
        }
        if (winner === attempt) onEvent({ type: 'text', model: attempt.model, chunk });
      }).then(
        () => {
          running.delete(attempt);
          if (winner === attempt) finish(resolve, { model: attempt.model, failures });
          else if (!winner && !attempt.ctrl.signal.aborted) {
            // Finished without writing anything: treat as a failure.
            const e = new Error(`${attempt.model} finished without writing anything.`);
            failures.push({ model: attempt.model, error: e });
            onEvent({ type: 'fail', model: attempt.model, ms: Date.now() - attempt.t0, error: e });
            start('failed');
          }
        },
        (error) => {
          running.delete(attempt);
          if (done) return;
          if (attempt.ctrl.signal.aborted && winner !== attempt) return; // a loser we stopped
          if (winner === attempt) {
            // Broke off mid-answer: half a summary isn't useful, so discard it and start over with the next model.
            winner = null;
            failures.push({ model: attempt.model, error });
            onEvent({ type: 'fail', model: attempt.model, ms: Date.now() - attempt.t0, error, midAnswer: true });
            if (isFatal(error)) return finish(reject, error);
            return start('restart');
          }
          failures.push({ model: attempt.model, error });
          onEvent({ type: 'fail', model: attempt.model, ms: Date.now() - attempt.t0, error });
          if (isFatal(error)) { stopAll(); return finish(reject, error); }
          if (winner) return;
          start('failed');
        },
      );
    }

    start('first');
  });
}

// A one-line description of a model's record, for logs and the settings page.
export function describeModel(stats, id, t = now()) {
  const m = stats.models[id];
  const state = stateOf(stats, id, t);
  const ago = (ts) => {
    const min = Math.round((t - ts) / 60000);
    return min < 60 ? `${min} min ago` : min < 48 * 60 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
  };
  const until = (ts) => {
    const min = Math.round((ts - t) / 60000);
    return min < 60 ? `${min} min` : `${Math.round(min / 60)} h`;
  };
  if (state === 'unknown') return 'not tried yet';
  if (state === 'unavailable') return "not available to your key";
  const speed = m.estMs ? `starts writing in ~${Math.round(m.estMs / 1000)}s` : '';
  if (state === 'resting') return `set aside for ${until(m.until)} (${m.reason || 'failed'})`;
  if (state === 'unproven') return `failed ${ago(m.failAt)}; will be re-checked`;
  return [speed, m.last === 'slow' ? 'was slow last time' : ''].filter(Boolean).join(', ') || 'working';
}
