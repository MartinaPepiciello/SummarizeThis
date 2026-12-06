// These functions are injected into the page with chrome.scripting.executeScript.
// Each must be fully self-contained: no references to anything outside its own body.

/* ------------------------------------------------------------------ */
/* Articles and any other web page                                     */
/* ------------------------------------------------------------------ */

export function extractArticlePage() {
  const MAX_MAIN_CHARS = 300000;
  const MAX_COMMENT_CHARS = 60000;

  const tidy = (s) =>
    (s || '')
      .replace(/ /g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  const textOf = (el) => tidy(el ? el.innerText : '');
  const meta = (sel) => (document.querySelector(sel)?.getAttribute('content') || '').trim();

  const bodyText = textOf(document.body);

  // 1. Comment sections (common blog engines, Substack, Reddit, Hacker News, forums...)
  const commentSelectors = [
    '#comments', '#comment-section', '#comments-section', '.comments-area', '.comments-section',
    '.comment-list', '.commentlist', '.comments', '.comments-page', '.comment-tree',
    'section[id*="comment" i]', 'div[id^="comments" i]', '[data-testid*="comments" i]',
    '[class*="CommentsSection"]', '[class*="CommentsList"]', '[class*="comments-list" i]',
    'shreddit-comment-tree', '#discourse-comments', '.talk-stream', '[aria-label*="comments" i]',
  ];
  const commentEls = [];
  for (const sel of commentSelectors) {
    let found;
    try { found = document.querySelectorAll(sel); } catch { continue; }
    for (const el of found) {
      if (el === document.body || el === document.documentElement) continue;
      if (!commentEls.includes(el) && textOf(el).length >= 150) commentEls.push(el);
    }
  }
  const insideComments = (el) => commentEls.some((c) => c !== el && c.contains(el));

  // 2. Main content: the biggest article-like block, else <main>, else the whole page.
  const articleSelectors =
    'article, [itemprop="articleBody"], .post-content, .entry-content, .article-body, ' +
    '.article-content, #article-body, .story-body, .post-body, .markdown-body';
  let best = null;
  let bestLen = 0;
  for (const el of document.querySelectorAll(articleSelectors)) {
    if (insideComments(el)) continue;
    const len = textOf(el).length;
    if (len > bestLen) { best = el; bestLen = len; }
  }
  let root = document.body;
  if (best && bestLen >= 400 && bestLen >= Math.min(3000, bodyText.length * 0.3)) {
    root = best;
  } else {
    const main = document.querySelector('main, [role="main"]');
    if (main && textOf(main).length >= 300) root = main;
  }

  // 3. Pick the largest comment block that isn't the main content itself.
  let commentsEl = null;
  let commentsText = '';
  for (const el of commentEls) {
    if (el.contains(root)) continue;
    const t = textOf(el);
    if (t.length > commentsText.length) { commentsEl = el; commentsText = t; }
  }
  // Don't keep nested duplicates: if we picked an outer block, inner ones are included.

  let mainText = textOf(root);
  if (commentsEl && root.contains(commentsEl) && commentsText) {
    const i = mainText.indexOf(commentsText);
    if (i >= 0) mainText = (mainText.slice(0, i) + mainText.slice(i + commentsText.length)).trim();
  }

  const title = meta('meta[property="og:title"]') || document.title || location.hostname;
  const site = meta('meta[property="og:site_name"]') || location.hostname.replace(/^www\./, '');
  const author =
    meta('meta[name="author"]') || meta('meta[property="article:author"]') ||
    (document.querySelector('[rel="author"], .author-name, .byline')?.innerText || '').trim().slice(0, 120);
  const published = meta('meta[property="article:published_time"]') || meta('meta[name="date"]');

  return {
    kind: 'article',
    url: location.href,
    title,
    site,
    author,
    published,
    mainText: mainText.slice(0, MAX_MAIN_CHARS),
    mainTruncated: mainText.length > MAX_MAIN_CHARS,
    commentsText: commentsText.slice(0, MAX_COMMENT_CHARS),
    commentsTruncated: commentsText.length > MAX_COMMENT_CHARS,
  };
}

/* ------------------------------------------------------------------ */
/* YouTube videos                                                      */
/* ------------------------------------------------------------------ */

export async function extractYouTubePage() {
  const notes = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const here = new URL(location.href);
  let videoId = here.searchParams.get('v');
  if (!videoId) {
    const m = here.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/);
    if (m) videoId = m[1];
  }
  if (!videoId) return { error: 'This YouTube page is not a video. Open a video and try again.' };

  // --- helpers -------------------------------------------------------
  function jsonAfter(text, marker) {
    let from = 0;
    while (true) {
      const at = text.indexOf(marker, from);
      if (at < 0) return null;
      let i = at + marker.length;
      while (text[i] === ' ') i++;
      if (text[i] !== '{') { from = at + marker.length; continue; }
      let depth = 0, inStr = false, esc = false;
      for (let j = i; j < text.length; j++) {
        const c = text[j];
        if (inStr) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === '"') inStr = false;
          continue;
        }
        if (c === '"') inStr = true;
        else if (c === '{') depth++;
        else if (c === '}' && --depth === 0) {
          try { return JSON.parse(text.slice(i, j + 1)); } catch { return null; }
        }
      }
      return null;
    }
  }

  function findAll(root, key, limit = 20000) {
    const out = [];
    const stack = [root];
    while (stack.length && out.length < limit) {
      const v = stack.pop();
      if (!v || typeof v !== 'object') continue;
      if (Array.isArray(v)) { for (let k = v.length - 1; k >= 0; k--) stack.push(v[k]); continue; }
      const keys = Object.keys(v);
      for (let k = keys.length - 1; k >= 0; k--) {
        if (keys[k] === key) out.push(v[keys[k]]);
        stack.push(v[keys[k]]);
      }
    }
    return out;
  }

  const runsText = (t) => (t ? t.simpleText || (t.runs || []).map((r) => r.text).join('') : '');

  function parseTimestamp(s) {
    const parts = (s || '').trim().split(':').map(Number);
    if (!parts.length || parts.some(isNaN)) return null;
    return parts.reduce((acc, n) => acc * 60 + n, 0) * 1000;
  }

  function fmtTime(ms) {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? h + ':' : '') + mm + ':' + String(sec).padStart(2, '0');
  }

  // --- fresh copy of the watch page (the live page's globals go stale after in-app navigation)
  let html = '';
  try {
    const r = await fetch(`${location.origin}/watch?v=${videoId}`, { credentials: 'include' });
    html = await r.text();
  } catch (e) {
    notes.push('Could not load video page data: ' + e.message);
  }
  const player = jsonAfter(html, 'ytInitialPlayerResponse =') || {};
  const initialData = jsonAfter(html, 'ytInitialData =') || {};
  const clientVersion = (html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/) || [])[1] || '2.20250101.00.00';
  const visitorData = (html.match(/"VISITOR_DATA":"([^"]+)"/) || [])[1];
  const hl = (html.match(/"INNERTUBE_CONTEXT_HL":"([^"]+)"/) || [])[1];

  const vd = player.videoDetails || {};
  const title = vd.title || document.title.replace(/ - YouTube$/, '');
  const channel = vd.author || (document.querySelector('ytd-channel-name a')?.textContent || '').trim();
  const durationSec = Number(vd.lengthSeconds) || Math.round(document.querySelector('video')?.duration || 0);
  const description = (vd.shortDescription || '').slice(0, 5000);

  // Chapters
  let chapters = findAll(initialData, 'chapterRenderer').map((c) => ({
    ms: Number(c.timeRangeStartMillis) || 0,
    title: runsText(c.title),
  }));
  if (!chapters.length) {
    chapters = findAll(initialData, 'macroMarkersListItemRenderer').map((c) => ({
      ms: parseTimestamp(runsText(c.timeDescription)) || 0,
      title: runsText(c.title),
    }));
  }
  const seenCh = new Set();
  chapters = chapters
    .filter((c) => c.title && !seenCh.has(c.ms) && seenCh.add(c.ms))
    .sort((a, b) => a.ms - b.ms)
    .map((c) => `[${fmtTime(c.ms)}] ${c.title}`);

  // --- YouTube's internal API, as used by the page itself -------------
  async function authHeaders() {
    const m = document.cookie.match(/(?:^|;\s*)SAPISID=([^;]+)/) ||
      document.cookie.match(/(?:^|;\s*)__Secure-3PAPISID=([^;]+)/);
    if (!m || !crypto?.subtle) return null;
    const ts = Math.floor(Date.now() / 1000);
    const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(`${ts} ${m[1]} ${location.origin}`));
    const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return { Authorization: `SAPISIDHASH ${ts}_${hex}`, 'X-Goog-AuthUser': '0', 'X-Origin': location.origin };
  }

  async function innertube(endpoint, body) {
    const client = { clientName: 'WEB', clientVersion };
    if (visitorData) client.visitorData = visitorData;
    if (hl) client.hl = hl;
    const auth = await authHeaders();
    let lastStatus = 0;
    for (const extra of auth ? [auth, {}] : [{}]) {
      const r = await fetch(`${location.origin}/youtubei/v1/${endpoint}?prettyPrint=false`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Youtube-Client-Name': '1',
          'X-Youtube-Client-Version': clientVersion,
          ...extra,
        },
        body: JSON.stringify({ context: { client }, ...body }),
      });
      if (r.ok) return r.json();
      lastStatus = r.status;
    }
    throw new Error(`${endpoint} returned HTTP ${lastStatus}`);
  }

  // --- transcript: try several ways, most reliable first --------------

  // Current YouTube (late 2026): the "Show transcript" button calls get_panel.
  async function viaPanelApi() {
    let holder = null;
    const stack = [initialData];
    while (stack.length && !holder) {
      const v = stack.pop();
      if (!v || typeof v !== 'object') continue;
      const tag = v.contentSourcePanelIdentifier?.tag;
      if (tag && /transcript/i.test(tag) && v.globalConfiguration?.params) { holder = v; break; }
      for (const k in v) stack.push(v[k]);
    }
    if (!holder) throw new Error('no transcript panel on page');
    const res = await innertube('get_panel', {
      panelId: holder.contentSourcePanelIdentifier.tag,
      params: holder.globalConfiguration.params,
    });
    return findAll(res, 'transcriptSegmentViewModel').map((s) => ({
      ms: parseTimestamp(s.timestamp),
      text: s.simpleText || runsText(s.text) || s.text?.content || '',
    }));
  }

  // Older YouTube layout.
  async function viaTranscriptApi() {
    const params = findAll(initialData, 'getTranscriptEndpoint')[0]?.params;
    if (!params) throw new Error('no transcript endpoint on page');
    const res = await innertube('get_transcript', { params });
    return findAll(res, 'transcriptSegmentRenderer').map((s) => ({
      ms: Number(s.startMs) || 0,
      text: runsText(s.snippet),
    }));
  }

  async function viaCaptionTracks() {
    const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    if (!tracks.length) throw new Error('no caption tracks');
    const asr = tracks.find((t) => t.kind === 'asr');
    const spoken = asr?.languageCode;
    const track =
      tracks.find((t) => t.kind !== 'asr' && spoken && t.languageCode === spoken) ||
      tracks.find((t) => t.kind !== 'asr' && /^en/.test(t.languageCode)) ||
      asr || tracks[0];
    const r = await fetch(track.baseUrl + '&fmt=json3', { credentials: 'include' });
    const body = await r.text();
    if (!body) throw new Error('empty caption response');
    const data = JSON.parse(body);
    return (data.events || [])
      .filter((e) => e.segs)
      .map((e) => ({ ms: Number(e.tStartMs) || 0, text: e.segs.map((s) => s.utf8 || '').join('') }));
  }

  async function viaTranscriptPanel() {
    if (new URL(location.href).searchParams.get('v') !== videoId) throw new Error('page changed');
    const read = () =>
      [...document.querySelectorAll('ytd-transcript-segment-renderer, transcript-segment-view-model')]
        .map((el) => {
          const tsEl =
            el.querySelector('.segment-timestamp, [class*="SegmentViewModelTimestamp"]:not([class*="A11y"])') ||
            el.querySelector('[class*="timestamp" i]:not([class*="a11y" i])');
          const ts = (tsEl?.textContent || '').trim();
          const textEl = el.querySelector('.segment-text, [class*="segment-text" i], [role="text"], .ytAttributedStringHost');
          const text = textEl ? textEl.textContent : el.innerText.replace(ts, '');
          return { ms: parseTimestamp(ts), text: (text || '').trim() };
        })
        .filter((s) => s.text);
    let segs = read();
    if (segs.length) return segs;

    const findButton = () =>
      document.querySelector('ytd-video-description-transcript-section-renderer button') ||
      [...document.querySelectorAll('button')].find((b) =>
        /^(show )?transcript$/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
    let btn = findButton();
    if (!btn) {
      document.querySelector('ytd-text-inline-expander #expand, #description-inline-expander #expand, tp-yt-paper-button#expand')?.click();
      await sleep(600);
      btn = findButton();
    }
    if (!btn) throw new Error('no "Show transcript" button');
    btn.click();
    for (let i = 0; i < 40 && !segs.length; i++) {
      await sleep(250);
      segs = read();
    }
    await sleep(300);
    segs = read();
    // Close the panel we opened.
    const panel = document.querySelector(
      'ytd-engagement-panel-section-list-renderer[target-id*="transcript" i]:not([visibility*="HIDDEN"])');
    panel?.querySelector('#visibility-button button, button[aria-label*="close" i]')?.click();
    return segs;
  }

  let segments = [];
  let transcriptSource = '';
  for (const [name, fn] of [
    ['transcript', viaPanelApi],
    ['transcript (legacy)', viaTranscriptApi],
    ['captions', viaCaptionTracks],
    ['transcript panel', viaTranscriptPanel],
  ]) {
    try {
      const segs = (await fn()).filter((s) => s.text && s.text.trim());
      if (segs.length) { segments = segs; transcriptSource = name; break; }
      notes.push(`${name}: empty`);
    } catch (e) {
      notes.push(`${name}: ${e.message}`);
    }
  }

  // Transcript text with a [m:ss] marker roughly every 30 seconds.
  let transcript = '';
  if (segments.length) {
    segments.sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0));
    let nextMarker = 0;
    for (const s of segments) {
      const text = s.text.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (s.ms != null && s.ms >= nextMarker) {
        transcript += (transcript ? '\n' : '') + `[${fmtTime(s.ms)}] `;
        nextMarker = s.ms + 30000;
      }
      transcript += text + ' ';
    }
    transcript = transcript.trim().slice(0, 400000);
  }

  // --- comments: top comments via the API, else whatever is loaded on the page
  let comments = [];
  try {
    const sections = findAll(initialData, 'itemSectionRenderer').filter(
      (s) => s.sectionIdentifier === 'comment-item-section' || s.targetId === 'comments-section');
    const token = findAll(sections, 'continuationCommand')[0]?.token;
    if (token) {
      const res = await innertube('next', { continuation: token });
      for (const p of findAll(res, 'commentEntityPayload')) {
        const text = p.properties?.content?.content;
        if (text) comments.push({ author: p.author?.displayName || '', likes: p.toolbar?.likeCountNotliked || '', text });
      }
      if (!comments.length) {
        for (const c of findAll(res, 'commentRenderer')) {
          const text = runsText(c.contentText);
          if (text) comments.push({ author: runsText(c.authorText), likes: runsText(c.voteCount), text });
        }
      }
    }
  } catch (e) {
    notes.push('comments: ' + e.message);
  }
  if (!comments.length) {
    for (const el of document.querySelectorAll('ytd-comment-thread-renderer')) {
      const text = (el.querySelector('#content-text')?.innerText || '').trim();
      if (text) {
        comments.push({
          author: (el.querySelector('#author-text')?.innerText || '').trim(),
          likes: (el.querySelector('#vote-count-middle')?.innerText || '').trim(),
          text,
        });
      }
    }
  }
  const commentsText = comments
    .slice(0, 100)
    .map((c) => `- ${c.author || 'Someone'}${c.likes ? ` (${c.likes} likes)` : ''}: ${c.text.replace(/\s+/g, ' ').slice(0, 1500)}`)
    .join('\n')
    .slice(0, 60000);

  return {
    kind: 'youtube',
    url: `https://www.youtube.com/watch?v=${videoId}`,
    videoId,
    title,
    channel,
    durationSec,
    description,
    chapters,
    transcript,
    transcriptSource,
    commentsText,
    commentCount: comments.length,
    notes,
  };
}

/* ------------------------------------------------------------------ */
/* Jump the video to a timestamp clicked in the summary                */
/* ------------------------------------------------------------------ */

export function seekVideoPage(seconds) {
  const video = document.querySelector('video');
  if (!video) return false;
  video.currentTime = seconds;
  video.play?.().catch(() => {});
  return true;
}
