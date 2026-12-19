// Summarize This, web app: the server side.
//
// The app itself (public/) runs on your phone and talks to Gemini directly, like the extension. A phone browser
// can't read other websites, though, so this worker does that one job: POST /api/read fetches a page or a YouTube
// video and returns its text, using the extension's own readers (lib/extractors.js).
//
// Requests must carry a working Gemini API key (the same one the app uses), so the worker can't be used as an
// open page fetcher. The key is only checked with Google, never stored.

import { parseHTML } from 'linkedom';
import { extractArticlePage, extractYouTubePage } from '../../lib/extractors.js';
import { readPdf, looksLikePdfUrl, pdfInfo, toBase64, PdfError, MAX_PDF_BYTES } from '../../lib/pdf.js';

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Mobile Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7',
  'Accept-Language': 'en-US,en;q=0.9',
};
// YouTube sends its mobile site (without the transcript data) to phones, so it gets a desktop browser's identity.
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const MAX_PAGE_BYTES = 6 * 1024 * 1024;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      const denied = await checkKey(request);
      if (denied) return denied;
      if (url.pathname === '/api/read' && request.method === 'POST') {
        const { url: target } = await request.json().catch(() => ({}));
        return json(await readPage(target));
      }
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      return json({ error: e.expose ? e.message : `Server error: ${e.message}` }, e.status || 500);
    }
  },
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

function fail(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  e.expose = true;
  return e;
}

// Keys that Google accepted recently (by hash), so each one is checked about once an hour, not on every request.
const goodKeys = new Map();
const KEY_OK_FOR = 3600e3;

async function checkKey(request) {
  const key = (request.headers.get('X-Gemini-Key') || '').trim();
  if (!/^[\x21-\x7e]{20,200}$/.test(key)) return json({ error: 'Add your Gemini API key in Settings first.' }, 401);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const id = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (goodKeys.get(id) > Date.now()) return null;
  // Listing models is free and doesn't count toward any limit.
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', { headers: { 'x-goog-api-key': key } }).catch(() => null);
  if (!r) return json({ error: "Couldn't reach Google to check your Gemini key. Try again." }, 502);
  if (r.status === 400 || r.status === 401 || r.status === 403) return json({ error: 'Google rejected this Gemini API key. Check it in Settings.' }, 401);
  if (!r.ok) return json({ error: `Google couldn't check your Gemini key right now (HTTP ${r.status}). Try again.` }, 502);
  if (goodKeys.size > 1000) goodKeys.clear();
  goodKeys.set(id, Date.now() + KEY_OK_FOR);
  return null;
}

/* ------------------------------------------------------------------ */
/* Reading a page                                                      */
/* ------------------------------------------------------------------ */

async function readPage(target) {
  let url;
  try { url = new URL(String(target || '').trim()); } catch { throw fail("That doesn't look like a web address."); }
  if (!/^https?:$/.test(url.protocol)) throw fail('Only http:// and https:// addresses can be summarized.');
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[?::1\]?$)/i.test(url.hostname)) throw fail("Can't read local addresses.");

  const videoId = youTubeId(url);
  return videoId ? readYouTube(videoId) : readArticle(url);
}

function youTubeId(url) {
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  if (host === 'youtu.be') return url.pathname.slice(1, 12) || null;
  if (host !== 'youtube.com') return null;
  if (url.searchParams.get('v')) return url.searchParams.get('v');
  return (url.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/) || [])[1] || null;
}

// The extractors were written to run inside a page, so they read `location` and `document` as globals. A worker
// can handle several requests at once, so runs that set those globals take turns.
let turn = Promise.resolve();
function withPageGlobals(globals, fn) {
  const run = turn.then(async () => {
    const saved = {};
    for (const k of Object.keys(globals)) { saved[k] = globalThis[k]; globalThis[k] = globals[k]; }
    try { return await fn(); } finally { for (const k of Object.keys(globals)) globalThis[k] = saved[k]; }
  });
  turn = run.catch(() => {});
  return run;
}

async function readYouTube(videoId) {
  const watchUrl = new URL(`https://www.youtube.com/watch?v=${videoId}`);
  const realFetch = globalThis.fetch;
  // YouTube's own API, as the extension uses it, minus browser-only options. SOCS skips the EU consent page.
  const ytFetch = async (input, init = {}) => {
    const { credentials, ...rest } = init; // not supported in workers
    if (typeof input === 'string' || input instanceof URL) input = new URL(input, watchUrl).href; // page-relative links
    const isWatch = typeof input === 'string' && new URL(input).pathname === '/watch';
    if (isWatch && useApi) return watchPageFromApi(videoId, realFetch);
    const res = await realFetch(input, { ...rest, headers: { ...BROWSER_HEADERS, 'User-Agent': DESKTOP_UA, ...(rest.headers || {}), Cookie: 'SOCS=CAI' } });
    // YouTube often answers servers' requests for the video page with a "are you a robot" page, while its app
    // interface keeps working. Then rebuild the page's data from that interface.
    if (isWatch && (!res.ok || /google\.com\/sorry/.test(res.url))) {
      blocked = true;
      return watchPageFromApi(videoId, realFetch);
    }
    return res;
  };
  let blocked = false;
  let useApi = false;
  const stubDocument = { cookie: '', title: '', querySelector: () => null, querySelectorAll: () => [] };
  let page;
  try {
    page = await withPageGlobals({ location: watchUrl, document: stubDocument, fetch: ytFetch }, () => extractYouTubePage());
  } catch (e) {
    page = { kind: 'youtube', url: watchUrl.href, videoId, transcript: '', notes: [`reading the video failed: ${e.message}`] };
  }
  if (!page.error && !page.transcript && !blocked) {
    // Sometimes YouTube sends servers a cut-down page without the transcript: try once more through its app interface.
    useApi = true;
    const again = await withPageGlobals({ location: watchUrl, document: stubDocument, fetch: ytFetch }, () => extractYouTubePage()).catch(() => null);
    if (again?.transcript) page = { ...again, notes: [...(page.notes || []).filter((n) => !/^transcript|^captions/.test(n)), ...(again.notes || [])] };
  }
  if (page.error) throw fail(page.error);
  if (blocked) (page.notes ||= []).push('the video page was blocked, so its details came from YouTube\'s app interface');
  if (!page.durationSec && page.transcript) {
    // No player data: the last timestamp in the transcript is close enough.
    const stamps = page.transcript.match(/\[(\d+(?::\d+)+)\]/g) || [];
    const last = stamps.at(-1)?.slice(1, -1).split(':').map(Number).reduce((a, n) => a * 60 + n, 0);
    if (last) page.durationSec = last;
  }
  if (!page.title) {
    // The video page didn't come through (YouTube sometimes blocks servers): get at least the title.
    const o = await realFetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watchUrl.href)}`).then((r) => r.ok ? r.json() : null).catch(() => null);
    page.title = o?.title || 'YouTube video';
    page.channel = o?.author_name || '';
    (page.notes ||= []).push('video details came from oEmbed');
  }
  return page;
}

// The article text from schema.org data (JSON-LD), which many news sites and blogs include for search engines.
function embeddedArticle(document) {
  let best = '';
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    let data;
    try { data = JSON.parse(script.textContent); } catch { continue; }
    const stack = [data];
    while (stack.length) {
      const v = stack.pop();
      if (!v || typeof v !== 'object') continue;
      const body = typeof v.articleBody === 'string' ? v.articleBody : typeof v.text === 'string' ? v.text : '';
      if (body.length > best.length) best = body;
      for (const k in v) if (typeof v[k] === 'object') stack.push(v[k]);
    }
  }
  return best.replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ').trim();
}

// Hacker News turns away servers, but its threads are public through the HN search service (Algolia).
async function readHackerNews(id) {
  const r = await fetch(`https://hn.algolia.com/api/v1/items/${encodeURIComponent(id)}`).catch(() => null);
  if (!r?.ok) return null;
  const item = await r.json();
  const plain = (html) => {
    if (!html) return '';
    const { document } = parseHTML(`<div>${html.replace(/<p>/g, '\n')}</div>`);
    return document.querySelector('div').textContent.trim();
  };
  const lines = [];
  const walk = (c, depth) => {
    if (c.text && c.author) lines.push(`${'  '.repeat(depth)}${c.author}: ${plain(c.text).replace(/\n+/g, `\n${'  '.repeat(depth)}`)}`);
    for (const k of c.children || []) walk(k, depth + 1);
  };
  for (const c of item.children || []) walk(c, 0);
  const main = [item.title, item.url ? `Link: ${item.url}` : '', item.author ? `Posted by ${item.author}` : '', plain(item.text)].filter(Boolean).join('\n\n');
  return {
    kind: 'article', url: `https://news.ycombinator.com/item?id=${item.id}`, title: item.title || `Comment by ${item.author}`,
    site: 'Hacker News', author: item.author || '', published: item.created_at || '',
    mainText: item.title ? main : `${item.author}: ${plain(item.text)}`,
    commentsText: lines.join('\n\n').slice(0, 60000), commentsTruncated: lines.join('\n\n').length > 60000,
  };
}

// A stand-in for the watch page, built from YouTube's app interface ("next" returns the same data the page has,
// apart from the player, whose basic details are filled in from it).
async function watchPageFromApi(videoId, realFetch) {
  const clientVersion = '2.20261201.00.00';
  const r = await realFetch('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', {
    method: 'POST',
    headers: { ...BROWSER_HEADERS, 'User-Agent': DESKTOP_UA, 'Content-Type': 'application/json', Cookie: 'SOCS=CAI' },
    body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion, hl: 'en' } }, videoId }),
  });
  if (!r.ok) return new Response('', { status: r.status });
  const data = await r.json();
  const find = (obj, key) => {
    const stack = [obj];
    while (stack.length) {
      const v = stack.pop();
      if (!v || typeof v !== 'object') continue;
      if (v[key]) return v[key];
      for (const k in v) stack.push(v[k]);
    }
    return null;
  };
  const text = (t) => t?.simpleText || (t?.runs || []).map((x) => x.text).join('') || t?.content || '';
  const cver = (find(data, 'serviceTrackingParams') || []).flatMap((p) => p.params || []).find((p) => p.key === 'cver')?.value;
  const player = {
    videoDetails: {
      videoId,
      title: text(find(data, 'videoPrimaryInfoRenderer')?.title),
      author: text(find(data, 'videoOwnerRenderer')?.title),
      shortDescription: find(data, 'attributedDescription')?.content || '',
    },
  };
  const html = `<script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script>` +
    `<script>var ytInitialData = ${JSON.stringify(data)};</script>` +
    `<script>ytcfg.set({"INNERTUBE_CLIENT_VERSION":"${cver || clientVersion}","VISITOR_DATA":"${data.responseContext?.visitorData || ''}","INNERTUBE_CONTEXT_HL":"en"});</script>`;
  return new Response(html, { headers: { 'content-type': 'text/html' } });
}

async function readArticle(url) {
  if (url.hostname === 'news.ycombinator.com' && url.pathname === '/item' && url.searchParams.get('id')) {
    const page = await readHackerNews(url.searchParams.get('id'));
    if (page) return page;
  }
  if (looksLikePdfUrl(url.href)) {
    try {
      const pdf = await readPdf(url.href, { headers: BROWSER_HEADERS });
      if (pdf) return pdf;
    } catch (e) {
      throw e instanceof PdfError ? fail(e.message, 502) : e;
    }
  }
  let res;
  try {
    res = await fetch(url.href, { headers: BROWSER_HEADERS, redirect: 'follow' });
  } catch (e) {
    throw fail(`Couldn't reach ${url.hostname} (${e.message}).`, 502);
  }
  if (!res.ok) {
    throw fail(res.status === 403 || res.status === 401
      ? `${url.hostname} refused to share this page with the app (HTTP ${res.status}). Open it, select the text and share or paste that instead.`
      : `${url.hostname} answered with an error (HTTP ${res.status}).`, 502);
  }
  const type = res.headers.get('content-type') || '';
  if (/pdf/i.test(type)) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > MAX_PDF_BYTES) throw fail(`This PDF is ${(bytes.length / 1048576).toFixed(0)} MB; the free Gemini tier takes up to ${MAX_PDF_BYTES / 1048576} MB.`);
    const info = pdfInfo(bytes);
    const file = decodeURIComponent(new URL(res.url || url.href).pathname.split('/').pop() || 'document.pdf');
    return { kind: 'pdf', url: res.url || url.href, title: info.title || file, pages: info.pages, pdfBase64: toBase64(bytes) };
  }
  if (!/html|xml|text\/plain/i.test(type)) throw fail(`This link isn't a web page (${type.split(';')[0] || 'unknown type'}).`);

  const buf = await res.arrayBuffer();
  const text = new TextDecoder().decode(buf.byteLength > MAX_PAGE_BYTES ? buf.slice(0, MAX_PAGE_BYTES) : buf);
  const finalUrl = new URL(res.url || url.href);

  if (/text\/plain/i.test(type)) {
    return { kind: 'article', url: finalUrl.href, title: finalUrl.pathname.split('/').pop() || finalUrl.hostname, site: finalUrl.hostname, mainText: text.slice(0, 300000), commentsText: '' };
  }

  const { document, window } = parseHTML(text);
  addInnerText(window);
  // Some sites put the article's full text in data for search engines: keep it in case the page itself is empty.
  const embedded = embeddedArticle(document);
  // A browser's CSS hides menus and pop-ups; here they'd end up in the text, so drop them first. But never a block
  // holding most of the page: some sites wrap everything in a hidden block that their JavaScript reveals.
  const bodyLength = (document.body?.innerText || '').length; // visible text only (no script code)
  for (const el of document.querySelectorAll(PAGE_CHROME)) {
    if (el.isConnected && (el.innerText || '').length < bodyLength * 0.4) el.remove();
  }
  const page = await withPageGlobals({ location: finalUrl, document }, () => extractArticlePage());
  const words = (t) => (t || '').split(/\s+/).filter(Boolean).length;
  if (words(page.mainText) < 150 && words(embedded) > words(page.mainText) * 2) {
    page.mainText = embedded;
    page.notes = ["the text came from the article data the site provides for search engines"];
  }
  if (words(page.mainText) < 60) {
    page.notes = ['very little text came through: the page may build its content with JavaScript or need a login'];
  }
  return page;
}

// linkedom's innerText runs paragraphs together and includes script code. This one follows what a browser shows:
// no scripts, styles or hidden elements, and line breaks around blocks.
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD', 'IFRAME', 'CANVAS', 'SELECT', 'BUTTON']);
const BLOCK = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIV', 'DL', 'DT', 'FIELDSET',
  'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV',
  'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TR', 'UL']);
const PAGE_CHROME = 'nav, [role="navigation"], [role="banner"], [role="contentinfo"], body > header, body > footer, ' +
  'footer, [role="dialog"], [aria-modal="true"], [hidden], [aria-hidden="true"], [style*="display:none"], [style*="display: none"], ' +
  '.noprint, .mw-editsection, .mw-jump-link, .vector-header-container, .vector-page-toolbar, .vector-column-start, ' +
  '.cookie-banner, #cookie-banner, .skip-link, .sr-only, .visually-hidden';
let patched = false;
function addInnerText(window) {
  if (patched) return;
  patched = true;
  const walk = (node, out) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) { out.push(child.data.replace(/\s+/g, ' ')); continue; }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName.toUpperCase();
      if (SKIP.has(tag)) continue; // hidden blocks are dropped beforehand (see readArticle), except big wrappers
      if (tag === 'BR') { out.push('\n'); continue; }
      const block = BLOCK.has(tag);
      if (block) out.push('\n');
      if (tag === 'TD' || tag === 'TH') out.push(' ');
      walk(child, out);
      if (block) out.push('\n');
    }
  };
  Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
    configurable: true,
    get() {
      const out = [];
      walk(this, out);
      return out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    },
  });
}
