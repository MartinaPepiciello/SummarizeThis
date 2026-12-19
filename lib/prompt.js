// Builds the instructions and content sent to Gemini.
//
// The instructions have two parts:
// - The summary style (DEFAULT_STYLE): how the content itself is summarized. Users can replace it in Settings.
// - Fixed rules the extension always adds: how to handle comments (or skip them), video timestamps and
//   discussion threads. These keep features like clickable timestamps and the comments switch working.

export const DEFAULT_STYLE = `You write detailed, well-organized summaries of articles and videos for a reader who wants to know everything the piece says without reading or watching it.

FORMAT (Markdown)
- Start immediately with the first section heading. No title, no introduction, no TL;DR or overview paragraph, and no closing "overall" remarks unless the source itself makes them.
- Split the summary into sections with "## " headings that follow the source's own structure and order. Headings must say what the section is about (not generic labels like "Introduction" or "Main points").
- Under each heading, use "- " bullet points. Each bullet is a specific, self-contained statement of a point the source makes: give the actual claims, reasoning, names, numbers, examples and conclusions, never vague descriptions like "the author discusses X". Use nested bullets (indented two spaces) only for supporting details that belong under a point.
- Use **bold** sparingly, for key terms or the single most important point of a section.

COVERAGE AND LENGTH
- Cover every distinct point, argument and topic the source touches on, including brief ones, so the reader doesn't miss anything substantive.
- Stay at the level of the ideas. Leave out repetition, filler, tangents that go nowhere, anecdotes that only illustrate an already-stated point, sponsor reads and ads, requests to like/subscribe, and page boilerplate (navigation, cookie notices, newsletter prompts, lists of related articles).
- The summary must always be much shorter than the source. Follow the target length given with the content.

ACCURACY
- Only state what the source says; don't add outside facts or your own opinions. Attribute views to the author or speaker where that matters ("The author argues...", "She claims...").
- Transcripts may be auto-generated: silently fix obvious transcription errors (misheard names and terms) when you're confident.
- Write in English.`;

const COMMENTS_ON = `

COMMENTS
- If a COMMENTS block is provided, first judge whether it contains substantive discussion: added information, corrections, counter-arguments, expert input, informative personal experiences, or a clear consensus or split of opinion.
- If it does, end with a section "## What commenters say" that summarizes the main themes and the most informative points, and says whether a view is widespread or from a single commenter.
- If the comments are mostly praise, jokes, off-topic or low-information, leave that section out entirely and don't mention the comments at all.
- Never mix comment content into the main summary.`;

const COMMENTS_OFF = `

COMMENTS
- Don't summarize reader comments. If the content contains any, ignore them and don't mention them.`;

// Always added, whatever the instructions: the panel shows Markdown, not LaTeX.
const ALWAYS = `

FORMATTING
- Write maths, formulas and units as plain text (for example "28 × 28 pixels" or "x squared"). Never use LaTeX or $ signs.`;

// Added for "Brief" summaries; it comes last so it overrides "cover every point" in the instructions above.
const BRIEF = `

BRIEF SUMMARY
- The reader asked for a brief summary. This overrides any instruction above about covering every point.
- Keep only the main points and conclusions: 2 to 4 short sections (or one short list for short content), one line per point, no examples or secondary details.`;

// The style to use: the user's own, or the default if they haven't written one.
function styleOf(options) {
  return options?.style?.trim() || DEFAULT_STYLE;
}

const VIDEO_EXTRA = `

VIDEOS
- End each section heading with the timestamp where that part of the video starts, in square brackets, e.g. "## How the model was trained [12:34]". Take it from the transcript's [m:ss] markers (or from the video itself if there is no transcript).
- Treat the description and chapter list as context only; summarize what is actually said in the video.`;

export function countWords(text) {
  return (text.match(/\S+/g) || []).length;
}

// Detailed but always much shorter than the original. Brief: about a third of that.
export function targetWords(sourceWords, length = 'detailed') {
  const detailed = Math.round(Math.max(120, Math.min(sourceWords * 0.3, 250 + sourceWords * 0.1)));
  if (length === 'brief') {
    const target = Math.round(Math.max(60, Math.min(detailed / 3, 350)));
    return { target, max: Math.round(target * 1.5) };
  }
  const max = Math.max(detailed, Math.round(sourceWords * 0.4));
  return { target: detailed, max };
}

function fmtDuration(sec) {
  if (!sec) return '';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}h ${m}m` : `${m}m ${s}s`;
}

// Returns { system, parts, generationConfig, sourceWords, usesVideo, slow, approxTokens } or null if there's
// nothing to summarize. slow: Gemini has a whole video or document to take in, so it starts writing later.
// options: { style: custom summary instructions ('' = default), includeComments: true/false,
//            length: 'detailed' (default) | 'brief' }
export function buildRequest(page, options = {}) {
  const opts = {
    style: styleOf(options),
    includeComments: options.includeComments !== false,
    length: options.length === 'brief' ? 'brief' : 'detailed',
  };
  const req = page.kind === 'youtube' ? buildVideoRequest(page, opts)
    : page.kind === 'pdf' ? buildPdfRequest(page, opts)
    : buildArticleRequest(page, opts);
  if (!req) return null;
  req.system += ALWAYS + (opts.length === 'brief' ? BRIEF : '');
  req.length = opts.length;
  req.slow = !!(req.usesVideo || req.isPdf);
  req.approxTokens = Math.round((req.system.length + req.parts.reduce((n, p) => n + (p.text?.length || 0), 0)) / 4) +
    (req.usesVideo ? Math.round((page.durationSec || 0) * 100) : 0) + (req.isPdf ? (page.pages || 10) * 560 : 0);
  return req;
}

// PDFs go to Gemini as they are (it reads the text, tables and figures itself).
function buildPdfRequest(p, opts) {
  if (!p.pdfBase64) return null;
  const words = p.pages ? p.pages * 450 : 4000; // a rough guess: the document isn't parsed here
  const { target, max } = targetWords(words, opts.length);
  const header = [
    `TARGET LENGTH: about ${target} words (shorter is fine if the content is thin or repetitive; never more than ${max} words).`,
    '',
    'SOURCE TYPE: PDF document',
    p.title && `TITLE: ${p.title}`,
    `URL: ${p.url}`,
    p.pages && `LENGTH: about ${p.pages} pages`,
  ].filter(Boolean).join('\n');
  return {
    system: opts.style + `

PDF DOCUMENTS
- The document is attached. Summarize its content; ignore page headers, footers, page numbers and reference lists.
- For a research paper, cover the question, method, main results (with key numbers) and limitations.`,
    parts: [{ inlineData: { mimeType: 'application/pdf', data: p.pdfBase64 } }, { text: header }],
    generationConfig: {},
    sourceWords: words,
    usesVideo: false,
    isPdf: true,
  };
}

const DISCUSSION_EXTRA = `

DISCUSSION PAGES
- This page is mainly a discussion thread (forum, Reddit, Hacker News...): the comments ARE the content.
- If the original post has substance, start with a section summarizing it. Then summarize the discussion itself in sections organized by theme or main sub-thread (not comment by comment): the main arguments, disagreements, informative contributions and personal experiences, noting which views are widespread and which come from a single person.
- Always include the discussion, even if much of it is low quality; just skip the low-quality parts.`;

function buildArticleRequest(p, opts) {
  const mainWords = countWords(p.mainText || '');
  const foundCommentWords = countWords(p.commentsText || '');
  // On discussion threads the comments ARE the content, so they're kept even when comments are switched off.
  const isDiscussion = mainWords < 300 && foundCommentWords > Math.max(150, mainWords * 3);
  const commentWords = opts.includeComments || isDiscussion ? foundCommentWords : 0;
  if (mainWords < 40 && !isDiscussion) return null;
  // Comments are noisier than prose, so they count for less when sizing a discussion summary.
  const words = isDiscussion ? mainWords + Math.round(commentWords * 0.5) : mainWords;
  const { target, max } = targetWords(words, opts.length);
  const header = [
    isDiscussion
      ? `TARGET LENGTH: about ${target} words in total (shorter is fine if the discussion is thin or repetitive).`
      : `TARGET LENGTH: about ${target} words (shorter is fine if the content is thin or repetitive; never more than ${max} words, not counting the comments section).`,
    '',
    `SOURCE TYPE: ${isDiscussion ? 'discussion thread' : 'web page / article'}`,
    `TITLE: ${p.title}`,
    p.site && `SITE: ${p.site}`,
    p.author && `AUTHOR: ${p.author}`,
    p.published && `PUBLISHED: ${p.published}`,
    `URL: ${p.url}`,
    `LENGTH: ${mainWords} words${commentWords ? ` + ${commentWords} words of comments` : ''}${p.mainTruncated ? ' (truncated: very long page)' : ''}`,
  ].filter(Boolean).join('\n');

  let text = `${header}\n\n=== CONTENT START ===\n${p.mainText}\n=== CONTENT END ===`;
  if (commentWords >= 30) {
    text += `\n\n=== COMMENTS START ===\n${p.commentsText}\n=== COMMENTS END ===`;
  } else if (opts.includeComments) {
    text += '\n\n(No separate comments section was found. If the content above contains reader comments, treat them as comments per your instructions.)';
  }
  return {
    system: opts.style +
      (opts.includeComments ? COMMENTS_ON : isDiscussion ? '' : COMMENTS_OFF) +
      (isDiscussion ? DISCUSSION_EXTRA : ''),
    parts: [{ text }],
    generationConfig: {},
    sourceWords: mainWords + commentWords,
    usesVideo: false,
  };
}

function buildVideoRequest(p, opts) {
  const hasTranscript = !!p.transcript;
  const words = hasTranscript
    ? countWords(p.transcript.replace(/\[\d+(?::\d+)+\]/g, ''))
    : Math.round(((p.durationSec || 600) / 60) * 150); // ~150 spoken words a minute
  const { target, max } = targetWords(words, opts.length);
  const header = [
    `TARGET LENGTH: about ${target} words (shorter is fine if the content is thin or repetitive; never more than ${max} words, not counting the comments section).`,
    '',
    'SOURCE TYPE: YouTube video',
    `TITLE: ${p.title}`,
    p.channel && `CHANNEL: ${p.channel}`,
    p.durationSec && `DURATION: ${fmtDuration(p.durationSec)}`,
    `URL: ${p.url}`,
    p.chapters?.length && `CHAPTERS:\n${p.chapters.join('\n')}`,
    p.description && `DESCRIPTION (context only):\n${p.description}`,
  ].filter(Boolean).join('\n');

  let text = header + '\n\n';
  text += hasTranscript
    ? `=== TRANSCRIPT START ===\n${p.transcript}\n=== TRANSCRIPT END ===`
    : 'No transcript is available: summarize the attached video itself.';
  if (opts.includeComments && p.commentsText && countWords(p.commentsText) >= 30) {
    text += `\n\n=== COMMENTS (top comments) START ===\n${p.commentsText}\n=== COMMENTS END ===`;
  }

  const parts = [];
  const generationConfig = {};
  if (!hasTranscript) {
    // Gemini can watch public YouTube videos directly. Low resolution keeps it within free-tier limits.
    parts.push({ fileData: { fileUri: p.url } });
    generationConfig.mediaResolution = 'MEDIA_RESOLUTION_LOW';
  }
  parts.push({ text });
  return { system: opts.style + (opts.includeComments ? COMMENTS_ON : COMMENTS_OFF) + VIDEO_EXTRA, parts, generationConfig, sourceWords: words, usesVideo: !hasTranscript };
}
