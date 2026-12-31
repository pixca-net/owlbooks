import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

const PDFJS_BASE = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38";

export type PdfViewport = { width: number; height: number };
export type PdfRenderTask = { promise: Promise<void>; cancel(): void };
export type PdfTextItem = { str?: string; transform?: number[]; height?: number; hasEOL?: boolean };
export type PdfPageProxy = {
  getViewport(params: { scale: number }): PdfViewport;
  render(params: { canvasContext: CanvasRenderingContext2D; viewport: PdfViewport }): PdfRenderTask;
  getTextContent(): Promise<{ items: PdfTextItem[] }>;
};
export type PdfDocumentProxy = {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageProxy>;
  destroy(): Promise<void>;
};
type PdfJsModule = {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument(params: {
    data: ArrayBuffer | Uint8Array;
    cMapUrl?: string;
    cMapPacked?: boolean;
    isEvalSupported?: boolean;
    standardFontDataUrl?: string;
  }): { promise: Promise<PdfDocumentProxy> };
};

export type ParsedPageText = {
  chapterLabel: string | null;
  chapterTitle: string | null;
  paragraphs: string[];
  wordCount: number;
};

let pdfJsPromise: Promise<PdfJsModule> | null = null;

export async function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfJsPromise) {
    pdfJsPromise = (async () => {
      const mod = (await import("pdfjs-dist")) as PdfJsModule;
      mod.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
      return mod;
    })().catch((err) => {
      pdfJsPromise = null;
      throw err;
    });
  }
  return pdfJsPromise;
}

export async function openPdfDocument(data: ArrayBuffer | Uint8Array): Promise<PdfDocumentProxy> {
  const pdfjs = await loadPdfJs();
  return pdfjs.getDocument({
    data,
    isEvalSupported: false,
    cMapUrl: `${PDFJS_BASE}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${PDFJS_BASE}/standard_fonts/`,
  }).promise;
}

function cropCanvasWhitespace(source: HTMLCanvasElement): HTMLCanvasElement {
  const w = source.width;
  const h = source.height;
  if (w < 16 || h < 16) return source;
  const ctx = source.getContext("2d", { willReadFrequently: true });
  if (!ctx) return source;
  const { data } = ctx.getImageData(0, 0, w, h);

  const isInk = (idx: number) => {
    const a = data[idx + 3];
    if (a < 16) return false;
    return data[idx] < 242 || data[idx + 1] < 242 || data[idx + 2] < 242;
  };

  const rowHasInk = (y: number) => {
    const minInk = Math.max(2, Math.floor(w * 0.015));
    let count = 0;
    const rowOff = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (isInk(rowOff + x * 4) && ++count >= minInk) return true;
    }
    return false;
  };

  const colHasInk = (x: number, top: number, bottom: number) => {
    const span = bottom - top + 1;
    const minInk = Math.max(2, Math.floor(span * 0.015));
    let count = 0;
    for (let y = top; y <= bottom; y++) {
      if (isInk((y * w + x) * 4) && ++count >= minInk) return true;
    }
    return false;
  };

  let top = 0;
  while (top < h - 1 && !rowHasInk(top)) top++;
  let bottom = h - 1;
  while (bottom > top && !rowHasInk(bottom)) bottom--;
  let left = 0;
  while (left < w - 1 && !colHasInk(left, top, bottom)) left++;
  let right = w - 1;
  while (right > left && !colHasInk(right, top, bottom)) right--;

  const cropW = right - left + 1;
  const cropH = bottom - top + 1;
  // Only crop if we removed noticeable whitespace and kept a real cover region.
  if (cropW < w * 0.25 || cropH < h * 0.25 || (top <= 2 && left <= 2 && right >= w - 3 && bottom >= h - 3)) {
    return source;
  }

  const out = document.createElement("canvas");
  out.width = cropW;
  out.height = cropH;
  const outCtx = out.getContext("2d");
  if (!outCtx) return source;
  outCtx.drawImage(source, left, top, cropW, cropH, 0, 0, cropW, cropH);
  return out;
}

export async function renderCoverThumbnail(doc: PdfDocumentProxy): Promise<string | null> {
  try {
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(440 / base.width, 660 / base.height);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    const cropped = cropCanvasWhitespace(canvas);
    return cropped.toDataURL("image/jpeg", 0.86);
  } catch {
    return null;
  }
}

const CHAPTER_RE = /^CHAPTER\s+([0-9]+|ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT|NINE|TEN|ELEVEN|TWELVE|THIRTEEN|FOURTEEN|FIFTEEN|SIXTEEN|SEVENTEEN|EIGHTEEN|NINETEEN|TWENTY(?:[\s-](?:ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT|NINE))?|THIRTY(?:[\s-](?:ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT))?)\b[:.\-\s]*(.*)$/i;

type TextLine = { y: number; x: number; text: string; height: number };

export type HeaderFooterProfile = {
  topExactPatterns: Set<string>;
  bottomExactPatterns: Set<string>;
  stripTopPageNum: boolean;
  stripBottomPageNum: boolean;
};

const PAGE_NUM_LINE_RE = /^(?:[—–\-\[\(\|]?\s*\d{1,4}\s*[—–\-\]\)\|]?|p\s*a\s*g\s*e\s*[:|\-—–]?\s*\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?|\d{1,4}\s*[:|\-—–]?\s*p\s*a\s*g\s*e|p\.\s*\d{1,4}|\d{1,4}\s*\/\s*\d{1,4})$/i;
const PAGE_NUM_EDGE_RE = /^(?:p\s*a\s*g\s*e\s*[\|\-—–:]?\s*\d{1,4}\b.*|\d{1,4}\s*[\|\-—–:]\s*.*|.*\s*[\|\-—–:]\s*\d{1,4}|\d{1,4}\s+[A-Za-z][^\d]{2,90}|[A-Za-z][^\d]{2,90}\s+\d{1,4})$/i;

function isPageNumberLine(text: string): boolean {
  return PAGE_NUM_LINE_RE.test(text.trim());
}

function isPageNumberHeaderFooter(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 130) return false;
  if (PAGE_NUM_LINE_RE.test(t)) return true;
  if (!CHAPTER_RE.test(t) && PAGE_NUM_EDGE_RE.test(t)) return true;
  return false;
}

function extractVisualLines(items: PdfTextItem[]): TextLine[] {
  const raw = items
    .map((it) => ({
      str: typeof it.str === "string" ? it.str : "",
      x: Array.isArray(it.transform) ? it.transform[4] ?? 0 : 0,
      y: Array.isArray(it.transform) ? it.transform[5] ?? 0 : 0,
      h: typeof it.height === "number" && it.height > 0 ? it.height : 12,
    }))
    .filter((it) => it.str.trim().length > 0);

  if (raw.length === 0) return [];
  raw.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: TextLine[] = [];
  for (const item of raw) {
    const prev = lines[lines.length - 1];
    if (prev && Math.abs(prev.y - item.y) <= Math.max(4, item.h * 0.45)) {
      const needsSpace = prev.text.length > 0 && !prev.text.endsWith(" ") && !item.str.startsWith(" ");
      prev.text += (needsSpace ? " " : "") + item.str.trim();
      prev.height = Math.max(prev.height, item.h);
    } else {
      lines.push({ y: item.y, x: item.x, text: item.str.trim(), height: item.h });
    }
  }
  return lines;
}

function normalizeExactRunning(text: string): string {
  return text.trim().toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ");
}

/**
 * Samples 12 random/spread even+odd pages across the PDF to detect:
 * 1. Repeated page-number lines/footers/headers (including "Page | 12 Title", "12 | P a g e", etc.), OR
 * 2. Verbatim repeated strings (up to 130 chars, 1 or 2 lines) appearing on >= 3 sampled pages.
 * Never removes non-repeated story text.
 */
export async function detectHeaderFooterProfile(doc: PdfDocumentProxy): Promise<HeaderFooterProfile> {
  const topExactCounts = new Map<string, number>();
  const bottomExactCounts = new Map<string, number>();
  let topPageNumHits = 0;
  let bottomPageNumHits = 0;

  const total = doc.numPages;
  const samplePages = new Set<number>();
  if (total <= 14) {
    for (let p = 2; p <= total; p++) samplePages.add(p);
  } else {
    // 6 spread buckets across 10%–90% of the book, picking a random even+odd pair in each bucket.
    const start = Math.max(2, Math.floor(total * 0.08));
    const end = Math.max(start + 1, Math.floor(total * 0.92));
    const span = Math.max(1, end - start);
    const buckets = 6;
    for (let b = 0; b < buckets; b++) {
      const bStart = start + Math.floor((span * b) / buckets);
      const bEnd = start + Math.floor((span * (b + 1)) / buckets) - 1;
      const pick = bStart + Math.floor(Math.random() * Math.max(1, bEnd - bStart));
      samplePages.add(Math.max(2, Math.min(total, pick)));
      if (pick + 1 <= total) samplePages.add(pick + 1);
    }
  }

  let validSamples = 0;
  for (const pageNum of samplePages) {
    try {
      const pdfPage = await doc.getPage(pageNum);
      const content = await pdfPage.getTextContent();
      const lines = extractVisualLines(content.items);
      if (lines.length < 4) continue;
      validSamples++;

      const seenTop = new Set<string>();
      for (let i = 0; i < Math.min(2, lines.length - 2); i++) {
        const line = lines[i];
        if (line.text.length > 130 || CHAPTER_RE.test(line.text)) continue;
        if (i === 0 && isPageNumberHeaderFooter(line.text)) topPageNumHits++;
        const pat = normalizeExactRunning(line.text);
        if (pat && !seenTop.has(pat)) {
          seenTop.add(pat);
          topExactCounts.set(pat, (topExactCounts.get(pat) || 0) + 1);
        }
      }

      const seenBottom = new Set<string>();
      for (let i = 0; i < Math.min(2, lines.length - 2); i++) {
        const line = lines[lines.length - 1 - i];
        if (line.text.length > 130) continue;
        if (i === 0 && isPageNumberHeaderFooter(line.text)) bottomPageNumHits++;
        const pat = normalizeExactRunning(line.text);
        if (pat && !seenBottom.has(pat)) {
          seenBottom.add(pat);
          bottomExactCounts.set(pat, (bottomExactCounts.get(pat) || 0) + 1);
        }
      }
    } catch {
      // Skip unreadable sample page.
    }
  }

  const minExactHits = validSamples >= 6 ? 3 : 2;
  const topExactPatterns = new Set<string>();
  for (const [pat, count] of topExactCounts) {
    if (count >= minExactHits) topExactPatterns.add(pat);
  }
  const bottomExactPatterns = new Set<string>();
  for (const [pat, count] of bottomExactCounts) {
    if (count >= minExactHits) bottomExactPatterns.add(pat);
  }

  const minPageHits = validSamples >= 6 ? 3 : 2;
  return {
    topExactPatterns,
    bottomExactPatterns,
    stripTopPageNum: topPageNumHits >= minPageHits,
    stripBottomPageNum: bottomPageNumHits >= minPageHits,
  };
}

export function parsePdfPageText(
  items: PdfTextItem[],
  _pageHeight = 0,
  profile?: HeaderFooterProfile | null,
): ParsedPageText {
  const lines = extractVisualLines(items);
  if (lines.length === 0) {
    return { chapterLabel: null, chapterTitle: null, paragraphs: [], wordCount: 0 };
  }

  // Strip up to 2 confirmed repeated header/footer or page-number lines at top/bottom — never story text.
  const isConfirmedTop = (text: string) => {
    if (CHAPTER_RE.test(text) || text.length > 130) return false;
    if (isPageNumberLine(text)) return true;
    if (profile?.stripTopPageNum && isPageNumberHeaderFooter(text)) return true;
    return !!profile && profile.topExactPatterns.has(normalizeExactRunning(text));
  };
  const isConfirmedBottom = (text: string) => {
    if (text.length > 130) return false;
    if (isPageNumberLine(text)) return true;
    if (profile?.stripBottomPageNum && isPageNumberHeaderFooter(text)) return true;
    return !!profile && profile.bottomExactPatterns.has(normalizeExactRunning(text));
  };

  for (let i = 0; i < 2 && lines.length > 2; i++) {
    if (isConfirmedTop(lines[0].text)) lines.shift();
    else break;
  }
  for (let i = 0; i < 2 && lines.length > 2; i++) {
    if (isConfirmedBottom(lines[lines.length - 1].text)) lines.pop();
    else break;
  }

  let chapterLabel: string | null = null;
  let chapterTitle: string | null = null;
  let startIdx = 0;

  if (lines.length > 0) {
    const match = CHAPTER_RE.exec(lines[0].text);
    if (match) {
      chapterLabel = `CHAPTER ${match[1].toUpperCase()}`;
      if (match[2] && match[2].trim()) {
        chapterTitle = match[2].trim();
        startIdx = 1;
      } else if (lines.length > 1 && lines[1].text.length <= 72 && !/[.!?]$/.test(lines[1].text)) {
        chapterTitle = lines[1].text;
        startIdx = 2;
      } else {
        startIdx = 1;
      }
    }
  }

  const bodyLines = lines.slice(startIdx);
  if (bodyLines.length === 0) {
    return { chapterLabel, chapterTitle, paragraphs: [], wordCount: 0 };
  }

  // Estimate normal line spacing and left margin for paragraph detection.
  const gaps: number[] = [];
  for (let i = 1; i < bodyLines.length; i++) {
    const gap = bodyLines[i - 1].y - bodyLines[i].y;
    if (gap > 2 && gap < 80) gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  const medianGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 16;

  const xs = bodyLines.map((l) => l.x).sort((a, b) => a - b);
  const leftMargin = xs[Math.floor(xs.length * 0.25)] ?? 0;

  const paragraphs: string[] = [];
  let current = "";
  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i];
    const prev = i > 0 ? bodyLines[i - 1] : null;
    const gap = prev ? prev.y - line.y : 0;
    const indented = i > 0 && line.x - leftMargin > 9;
    const wideGap = prev !== null && gap > medianGap * 1.38;
    const prevEndsSentence = prev !== null && /[.!?]["'”’]?$/.test(prev.text);

    if (current && (wideGap || (indented && prevEndsSentence))) {
      paragraphs.push(current.trim());
      current = line.text;
    } else if (!current) {
      current = line.text;
    } else if (current.endsWith("-") && !current.endsWith(" -") && /^[a-z]/.test(line.text)) {
      current = current.slice(0, -1) + line.text;
    } else {
      current += " " + line.text;
    }
  }
  if (current.trim()) paragraphs.push(current.trim());

  const wordCount = paragraphs.reduce((sum, p) => sum + p.split(/\s+/).filter(Boolean).length, 0);
  return { chapterLabel, chapterTitle, paragraphs, wordCount };
}

// IndexedDB read-through cache for Drive PDFs & extracted Page-1 covers (cleared on sign-out).
const DB_NAME = "owlbooks-cache-v1";
const PDF_STORE = "pdfs";
const COVER_STORE = "covers";

function openCacheDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(PDF_STORE)) db.createObjectStore(PDF_STORE);
      if (!db.objectStoreNames.contains(COVER_STORE)) db.createObjectStore(COVER_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getCachedPdf(bookId: string): Promise<ArrayBuffer | null> {
  try {
    const db = await openCacheDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(PDF_STORE, "readonly");
      const req = tx.objectStore(PDF_STORE).get(bookId);
      req.onsuccess = () => resolve((req.result as ArrayBuffer | undefined) ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function putCachedPdf(bookId: string, bytes: ArrayBuffer, required = false): Promise<void> {
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(PDF_STORE, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.objectStore(PDF_STORE).put(bytes, bookId);
    });
    db.close();
  } catch {
    if (required) throw new Error("Could not save the PDF in this browser. Check available storage and try again.");
  }
}

export async function deleteCachedBook(bookId: string): Promise<void> {
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction([PDF_STORE, COVER_STORE], "readwrite");
      tx.objectStore(PDF_STORE).delete(bookId);
      tx.objectStore(COVER_STORE).delete(bookId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore
  }
}

export async function listCachedPdfIds(): Promise<Set<string>> {
  try {
    const db = await openCacheDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(PDF_STORE, "readonly");
      const req = tx.objectStore(PDF_STORE).getAllKeys();
      req.onsuccess = () => resolve(new Set((req.result as string[]) || []));
      req.onerror = () => resolve(new Set());
    });
  } catch {
    return new Set();
  }
}

export async function putCachedCover(bookId: string, dataUrl: string): Promise<void> {
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(COVER_STORE, "readwrite");
      tx.objectStore(COVER_STORE).put(dataUrl, bookId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore
  }
}

export async function loadAllCachedCovers(): Promise<Record<string, string>> {
  try {
    const db = await openCacheDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(COVER_STORE, "readonly");
      const store = tx.objectStore(COVER_STORE);
      const keysReq = store.getAllKeys();
      const valsReq = store.getAll();
      tx.oncomplete = () => {
        const out: Record<string, string> = {};
        const keys = (keysReq.result as string[]) || [];
        const vals = (valsReq.result as string[]) || [];
        for (let i = 0; i < keys.length; i++) {
          if (typeof vals[i] === "string") out[keys[i]] = vals[i];
        }
        resolve(out);
      };
      tx.onerror = () => resolve({});
    });
  } catch {
    return {};
  }
}

export async function clearAllCachedData(preserveBookIds: ReadonlySet<string> = new Set()): Promise<void> {
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction([PDF_STORE, COVER_STORE], "readwrite");
      for (const name of [PDF_STORE, COVER_STORE]) {
        const store = tx.objectStore(name);
        if (!preserveBookIds.size) {
          store.clear();
          continue;
        }
        const cursor = store.openCursor();
        cursor.onsuccess = () => {
          const record = cursor.result;
          if (!record) return;
          if (!preserveBookIds.has(String(record.primaryKey))) record.delete();
          record.continue();
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore
  }
}
