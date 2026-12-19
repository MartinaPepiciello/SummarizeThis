// PDFs: download one and package it for Gemini, which reads the document itself (text, tables, figures).
// Used by the extension's panel and by the web app's worker.

// Gemini accepts requests up to about 20 MB, and the file grows by a third when encoded.
export const MAX_PDF_BYTES = 14 * 1024 * 1024;

export function looksLikePdfUrl(url) {
  return /\.pdf($|[?#])/i.test(url || '') || /^https?:\/\/(www\.)?arxiv\.org\/pdf\//i.test(url || '');
}

export class PdfError extends Error {}

/**
 * Downloads a PDF. Returns { kind: 'pdf', url, title, pages, pdfBase64 }, or null if the address isn't a PDF.
 * fetchOptions: passed to fetch (headers, credentials, signal).
 */
export async function readPdf(url, fetchOptions = {}) {
  let res;
  try {
    res = await fetch(url, { redirect: 'follow', ...fetchOptions });
  } catch (e) {
    throw new PdfError(`Couldn't download the PDF (${e.message}).`);
  }
  if (!res.ok) throw new PdfError(`Couldn't download the PDF (HTTP ${res.status}).`);
  const type = res.headers.get('content-type') || '';
  const length = Number(res.headers.get('content-length')) || 0;
  if (length > MAX_PDF_BYTES) throw new PdfError(tooBig(length));
  const bytes = new Uint8Array(await res.arrayBuffer());
  const isPdf = /pdf/i.test(type) || (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46); // %PDF
  if (!isPdf) return null;
  if (bytes.length > MAX_PDF_BYTES) throw new PdfError(tooBig(bytes.length));
  const info = pdfInfo(bytes);
  const finalUrl = res.url || url;
  const file = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || 'document.pdf');
  return { kind: 'pdf', url: finalUrl, title: info.title || file, pages: info.pages, pdfBase64: toBase64(bytes) };
}

const tooBig = (n) => `This PDF is ${(n / 1024 / 1024).toFixed(0)} MB; the free Gemini tier takes up to ${MAX_PDF_BYTES / 1024 / 1024} MB.`;

// Page count and title, from the parts of the file that aren't compressed (good enough to size the summary).
export function pdfInfo(bytes) {
  const head = latin1(bytes.subarray(0, Math.min(bytes.length, 4 * 1024 * 1024)));
  const tail = latin1(bytes.subarray(Math.max(0, bytes.length - 256 * 1024)));
  let pages = 0;
  for (const m of (head + tail).matchAll(/\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)/g)) pages = Math.max(pages, Number(m[1]));
  if (!pages) pages = (head.match(/\/Type\s*\/Page\b(?!s)/g) || []).length;
  const t = (head + tail).match(/\/Title\s*\(((?:\\.|[^\\)]){3,300})\)/);
  const title = t && !/[\x00-\x08]/.test(t[1]) ? t[1].replace(/\\([()\\])/g, '$1').trim() : '';
  // Embedded titles are often leftovers like "draft_v5_final": only keep ones that read like a title.
  return { pages: pages || 0, title: title.split(/\s+/).length >= 3 && !/_/.test(title) ? title : '' };
}

function latin1(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return s;
}

export function toBase64(bytes) {
  return btoa(latin1(bytes));
}
