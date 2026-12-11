// Live test of the Gemini models the extension would use, run from a terminal (not part of the extension).
// Uses the extension's own code (lib/gemini.js, lib/prompt.js) with your real API key.
//
// The key is read from the GEMINI_API_KEY environment variable, or from the file
// %USERPROFILE%\.gemini-key (outside this folder). It is never printed.
//
//   node dev/live-test.mjs            # short test on the top 6 models (in parallel)
//   node dev/live-test.mjs --long     # realistic ~10k-token summary request (like a 30-min video)
//   node dev/live-test.mjs --long --models gemini-3.6-flash-lite,gemini-3.8-flash
//   node dev/live-test.mjs --show     # also print the full text each model wrote
//   node dev/live-test.mjs --youtube "https://www.youtube.com/watch?v=..." --models a,b --show
//                                     # real video: runs the extension's YouTube extractor, then summarizes
//   node dev/live-test.mjs --long --auto [--fresh]
//                                     # runs the real Automatic choice (backups, learning, background re-checks)
//                                     # once, keeping the model records between runs in your temp folder

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listModels, rankModels, streamGenerate, thinkingConfigFor, generate, probeModel, GeminiError } from '../lib/gemini.js';
import { emptyStats, recordOutcome, planModels, backupAfterMs, pickProbes, raceModels, failureKind, describeModel } from '../lib/models.js';
import { buildRequest } from '../lib/prompt.js';
import { extractYouTubePage } from '../lib/extractors.js';

// Run the in-page YouTube extractor under Node with minimal browser stand-ins.
async function extractYouTube(url) {
  globalThis.location = new URL(url);
  globalThis.document = { cookie: '', title: '', querySelector: () => null, querySelectorAll: () => [] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (u, init = {}) => // skip the EU cookie-consent page, as a browser with consent given would
    realFetch(u, { ...init, headers: { ...(init.headers || {}), Cookie: 'SOCS=CAI', 'Accept-Language': 'en' } });
  try { return await extractYouTubePage(); } finally { globalThis.fetch = realFetch; }
}

const args = process.argv.slice(2);
const LONG = args.includes('--long');
const SHOW = args.includes('--show');
const NO_THINKING = args.includes('--no-thinking-config');
const modelsArg = (args[args.indexOf('--models') + 1] || '').split(',').filter((m) => args.includes('--models') && m);

function readKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY.trim();
  const file = path.join(os.homedir(), '.gemini-key');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').replace(/^﻿/, '').trim();
  console.error(`No key found. Set GEMINI_API_KEY or save the key in ${file}`);
  process.exit(1);
}

const PARAGRAPHS = [
  'Hilbert believed that every well-posed mathematical problem could in principle be solved, and he set out a programme to put all of mathematics on a complete and consistent axiomatic foundation.',
  'Poincaré took a very different view, arguing that intuition, not formal logic, is the engine of mathematical discovery, and that a purely mechanical mathematics would miss what makes the subject meaningful.',
  'Gödel’s incompleteness theorems showed that any consistent formal system rich enough to express arithmetic contains true statements it cannot prove, which ended the hope of a complete system.',
  'Proof assistants such as Lean now let mathematicians write proofs that a computer checks line by line, and large libraries of formalized mathematics have grown quickly in recent years.',
  'Some researchers expect AI systems to suggest conjectures and even produce proofs, while others worry that proofs nobody understands would undermine the human purpose of mathematics.',
  'Grant Sanderson argues that the value of mathematics lies partly in explanation: a proof that convinces a machine is not the same as one that gives a person insight into why something is true.',
  'Historically, new tools have repeatedly changed what counts as acceptable proof, from Euclid’s diagrams to computer-assisted proofs like the four colour theorem in 1976.',
  'The video closes by suggesting that the future of mathematics may be a collaboration, with computers handling verification and search while humans focus on meaning, taste and choosing good questions.',
];

function longText() {
  const out = [];
  for (let i = 0; out.join(' ').split(/\s+/).length < 6400; i++) {
    const p = PARAGRAPHS[i % PARAGRAPHS.length];
    out.push(`[${Math.floor(i / 2)}:${String((i * 30) % 60).padStart(2, '0')}] In part ${i + 1}, the speaker returns to this idea: ${p} ` +
      `She gives example number ${i + 1} to illustrate it, and notes how it connects to the earlier discussion.`);
  }
  return out.join('\n');
}

async function testModel(apiKey, model, req) {
  const t0 = Date.now();
  const r = { model, headersMs: null, thinkingMs: null, firstTextMs: null, totalMs: null, words: 0, error: null, usage: null, text: '' };
  const config = { ...req.generationConfig };
  const thinking = NO_THINKING ? null : thinkingConfigFor(model);
  if (thinking) config.thinkingConfig = thinking;
  r.thinking = thinking ? (thinking.thinkingLevel || `${thinking.thinkingBudget} tokens`) : 'default';
  try {
    for await (const chunk of streamGenerate({
      apiKey, model, system: req.system, parts: req.parts, generationConfig: config,
      timeouts: { connect: 120000, firstText: 180000, stall: 90000 }, // generous: we want to measure, not give up
      onProgress: (e) => {
        if (e.type === 'connected') r.headersMs = e.ms;
        if (e.type === 'thinking') r.thinkingMs = e.ms;
        if (e.type === 'text') r.firstTextMs = e.ms;
        if (e.type === 'done') r.usage = e.usage;
      },
    })) r.text += chunk;
  } catch (e) {
    r.error = `${e.message}${e.raw && !e.message.includes(e.raw) ? ` [Gemini: ${e.raw}]` : ''}`;
  }
  r.totalMs = Date.now() - t0;
  r.words = (r.text.match(/\S+/g) || []).length;
  return r;
}

const s = (ms) => (ms == null ? '   -  ' : `${(ms / 1000).toFixed(1).padStart(5)}s`);

const apiKey = readKey();
console.log(`Key: …${apiKey.slice(-4)} · ${new Date().toLocaleString()} · Node ${process.version}`);
const t = Date.now();
const ranked = rankModels(await listModels(apiKey));
console.log(`Model list in ${((Date.now() - t) / 1000).toFixed(1)}s: ${ranked.map((m) => m.id).join(', ')}`);

const models = modelsArg.length ? modelsArg : ranked.slice(0, 6).map((m) => m.id);
const ytUrl = args.includes('--youtube') ? args[args.indexOf('--youtube') + 1] : null;
let page = null;
if (ytUrl) {
  page = await extractYouTube(ytUrl);
  if (page.error) { console.error(page.error); process.exit(1); }
  console.log(`Video: "${page.title}" by ${page.channel}, ${page.durationSec}s · transcript via ${page.transcriptSource || 'NONE'} ` +
    `(${page.transcript.split(/\s+/).length} words) · ${page.chapters.length} chapters · ${page.commentCount} comments`);
  if (page.notes.length) console.log(`Notes: ${page.notes.join('; ')}`);
}
const req = page
  ? buildRequest(page)
  : LONG
  ? buildRequest({ kind: 'article', url: 'https://example.com/test', title: 'Live test (synthetic transcript)', mainText: longText(), commentsText: '' })
  : { system: 'You summarize text accurately and concisely.', parts: [{ text: `Summarize in 3 bullet points:\n\n${PARAGRAPHS.join(' ')}` }], generationConfig: {} };
const approx = Math.round((req.system.length + req.parts[0].text.length) / 4);
console.log(`Test: ${LONG ? 'LONG' : 'short'} request, ~${approx.toLocaleString()} input tokens, ${models.length} models in parallel\n`);

if (args.includes('--auto')) { await runAuto(); process.exit(0); }

// The extension's Automatic flow, step by step, with the model records kept in a temp file.
async function runAuto() {
  const file = path.join(os.tmpdir(), 'summarize-this-model-stats.json');
  let stats = !args.includes('--fresh') && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : emptyStats();
  const save = () => fs.writeFileSync(file, JSON.stringify(stats, null, 1));
  const fail = (e) => (e instanceof GeminiError && e.retryable ? { type: 'fail', kind: failureKind(e), reason: e.timeout ? 'no answer' : `HTTP ${e.status}` } : null);
  const order = planModels({ ranked, stats });
  console.log('Plan: ' + order.slice(0, 5).map((o) => `${o.id} (${describeModel(stats, o.id)})`).join('; ') + '\n');
  const t0 = Date.now();
  const at = () => `[${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`;
  let words = 0;
  try {
    const res = await raceModels({
      order: order.map((o) => o.id),
      backupAfter: (m) => backupAfterMs(stats, m),
      isFatal: (e) => !(e instanceof GeminiError) || !e.retryable,
      run: (model, signal, emit) => generate({ apiKey, model, req, signal, timeouts: { connect: 20000, firstText: 60000, stall: 60000 }, onText: emit }),
      onEvent: (ev) => {
        if (ev.type === 'text') { words += (ev.chunk.match(/\S+/g) || []).length; return; }
        console.log(`${at()} ${ev.type.padEnd(6)} ${ev.model}${ev.ms != null ? ` after ${(ev.ms / 1000).toFixed(1)}s` : ''}${ev.error ? `: ${ev.error.message}` : ''}`);
        if (ev.type === 'win') recordOutcome(stats, ev.model, { type: 'ok', replyMs: ev.ms });
        if (ev.type === 'slow') recordOutcome(stats, ev.model, { type: 'slow', waitedMs: ev.ms });
        if (ev.type === 'fail' && fail(ev.error)) recordOutcome(stats, ev.model, fail(ev.error));
      },
    });
    console.log(`${at()} done   ${res.model}: ${words} words`);
    const probes = pickProbes({ ranked, stats, usedModel: res.model });
    console.log(`\nBackground re-checks: ${probes.join(', ') || '(none needed)'}`);
    for (const r of await Promise.all(probes.map(async (m) => ({ m, ...(await probeModel(apiKey, m)) })))) {
      const o = r.ok ? { type: 'ok', replyMs: r.replyMs, probe: true } : fail(r.error);
      if (o) recordOutcome(stats, r.m, { ...o, probe: true });
      console.log(`  ${r.m}: ${r.ok ? `answered in ${(r.replyMs / 1000).toFixed(1)}s` : r.error.message}`);
    }
  } catch (e) {
    console.log(`${at()} ✗ ${e.message}`);
  }
  save();
  const next = planModels({ ranked, stats });
  console.log('\nNext time: ' + next.slice(0, 5).map((o) => `${o.id} (${describeModel(stats, o.id)})`).join('; '));
}

const results = await Promise.all(models.map((m) => testModel(apiKey, m, req)));
console.log('model                          thinking   reply  thinks  writes   total  words  result');
for (const r of results) {
  const u = r.usage || {};
  const tokens = u.promptTokenCount ? ` (in ${u.promptTokenCount}, out ${u.candidatesTokenCount || 0}, think ${u.thoughtsTokenCount || 0})` : '';
  console.log(`${r.model.padEnd(30)} ${String(r.thinking).padEnd(9)} ${s(r.headersMs)} ${s(r.thinkingMs)} ${s(r.firstTextMs)} ${s(r.totalMs)} ${String(r.words).padStart(6)}  ${r.error ? '✗ ' + r.error : '✓' + tokens}`);
}
if (SHOW) for (const r of results) if (r.text) console.log(`\n===== ${r.model} =====\n${r.text}`);
