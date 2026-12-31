// In-browser free neural TTS powered by Piper VITS ONNX/WASM (@diffusionstudio/vits-web).
// Models download once from Hugging Face and cache locally in browser OPFS for offline use.

export type NeuralVoiceMeta = {
  id: string;
  label: string;
  accent: string;
};

export const NEURAL_VOICE_PREFIX = "neural:";

export const CURATED_NEURAL_VOICES: NeuralVoiceMeta[] = [
  { id: "en_GB-alan-medium", label: "Alan · British Male", accent: "en-GB" },
  { id: "en_GB-alba-medium", label: "Alba · Scottish Female", accent: "en-GB" },
  { id: "en_GB-cori-medium", label: "Cori · British Female", accent: "en-GB" },
  { id: "en_GB-northern_english_male-medium", label: "Northern UK · Male", accent: "en-GB" },
  { id: "en_US-ryan-medium", label: "Ryan · US Male", accent: "en-US" },
  { id: "en_US-lessac-medium", label: "Lessac · US Female", accent: "en-US" },
  { id: "en_US-hfc_female-medium", label: "HFC · US Female", accent: "en-US" },
];

export const VOICE_STORAGE_KEY = "owlbooks-tts-voice";
export const DEFAULT_NEURAL_VOICE_URI = toNeuralVoiceURI(CURATED_NEURAL_VOICES[0].id);

export function computeScrollDurationMs(rate: number): number {
  return Math.max(80, Math.round(220 / Math.max(1, rate)));
}

export function computeLeadScrollSec(rate: number): number {
  return Math.min(0.45, 0.22 * Math.max(1, rate));
}

export type VitsProgress = {
  url?: string;
  loaded: number;
  total: number;
};

type VitsWebModule = {
  predict(
    config: { text: string; voiceId: string },
    callback?: (progress: VitsProgress) => void,
  ): Promise<Blob>;
  stored?(): Promise<string[]>;
  download?(voiceId: string, callback?: (progress: VitsProgress) => void): Promise<void>;
  remove?(voiceId: string): Promise<void>;
};

const MAX_BLOB_CACHE = 64;
const blobCache = new Map<string, Blob>();
const inFlight = new Map<string, Promise<Blob>>();
let vitsModulePromise: Promise<VitsWebModule> | null = null;

type SynthJob = {
  key: string;
  text: string;
  voiceId: string;
  onProgress?: (pct: number) => void;
  resolve: (blob: Blob) => void;
  reject: (err: unknown) => void;
};

// Priority-serialized ONNX/WASM queue: urgent playback jumps ahead of background prefetches.
const urgentQueue: SynthJob[] = [];
const prefetchQueue: SynthJob[] = [];
let synthRunning = false;

export function isNeuralVoiceURI(uri: string): boolean {
  return uri.startsWith(NEURAL_VOICE_PREFIX);
}

export function getNeuralVoiceId(uri: string): string {
  return uri.startsWith(NEURAL_VOICE_PREFIX) ? uri.slice(NEURAL_VOICE_PREFIX.length) : uri;
}

export function toNeuralVoiceURI(voiceId: string): string {
  return `${NEURAL_VOICE_PREFIX}${voiceId}`;
}

export function getNeuralVoiceLabel(voiceId: string): string {
  return CURATED_NEURAL_VOICES.find((v) => v.id === voiceId)?.label || voiceId;
}

/**
 * Splits a paragraph into short sentence-aligned chunks (~180–230 chars) so WASM
 * synthesis finishes well ahead of playback and transitions are gapless.
 */
export function splitIntoSpeechChunks(text: string, maxLen = 220): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];

  const sentences = clean.split(/(?<=[.!?]["'”’]?)\s+/).filter(Boolean);
  const chunks: string[] = [];
  let buf = "";

  const pushLongSentence = (sentence: string) => {
    if (sentence.length <= maxLen + 40) {
      chunks.push(sentence);
      return;
    }
    const clauses = sentence.split(/(?<=[,;:\u2014—])\s+/).filter(Boolean);
    let sub = "";
    for (const clause of clauses) {
      if (sub && sub.length + 1 + clause.length > maxLen) {
        chunks.push(sub.trim());
        sub = clause;
      } else {
        sub = sub ? `${sub} ${clause}` : clause;
      }
    }
    if (sub.trim()) chunks.push(sub.trim());
  };

  for (const s of sentences) {
    if (!buf) {
      if (s.length > maxLen + 40) pushLongSentence(s);
      else buf = s;
    } else if (buf.length + 1 + s.length <= maxLen) {
      buf += " " + s;
    } else {
      chunks.push(buf.trim());
      if (s.length > maxLen + 40) {
        buf = "";
        pushLongSentence(s);
      } else {
        buf = s;
      }
    }
  }
  if (buf.trim()) chunks.push(buf.trim());
  return chunks;
}

function cacheKey(voiceId: string, text: string): string {
  return `${voiceId}::${text}`;
}

function rememberBlob(key: string, blob: Blob) {
  if (blobCache.has(key)) blobCache.delete(key);
  blobCache.set(key, blob);
  while (blobCache.size > MAX_BLOB_CACHE) {
    const oldest = blobCache.keys().next().value;
    if (oldest !== undefined) blobCache.delete(oldest);
    else break;
  }
}

async function loadVitsModule(): Promise<VitsWebModule> {
  if (!vitsModulePromise) {
    vitsModulePromise = (import("@diffusionstudio/vits-web") as Promise<VitsWebModule>).catch((err) => {
      vitsModulePromise = null;
      throw err;
    });
  }
  return vitsModulePromise;
}

async function voiceCacheDirectory() {
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
  return (await navigator.storage.getDirectory()).getDirectoryHandle("piper", { create: true });
}

const voiceCacheFiles = (voiceId: string) => [`${voiceId}.onnx`, `${voiceId}.onnx.json`];

async function hasVoiceFiles(directory: FileSystemDirectoryHandle, voiceId: string): Promise<boolean> {
  const present = await Promise.all(voiceCacheFiles(voiceId).map(async (name) => {
    try {
      return (await (await directory.getFileHandle(name)).getFile()).size > 0;
    } catch {
      return false;
    }
  }));
  return present.every(Boolean);
}

export async function listCachedNeuralVoices(): Promise<Set<string>> {
  try {
    const mod = await loadVitsModule();
    const ids = await mod.stored?.() ?? [];
    const directory = await voiceCacheDirectory();
    if (!directory) return new Set(ids);
    const stored = await Promise.all(ids.map(async (id) => await hasVoiceFiles(directory, id) ? id : null));
    return new Set(stored.filter((id): id is string => id !== null));
  } catch {
    return new Set();
  }
}

export async function downloadNeuralVoice(voiceId: string, onProgress?: (pct: number) => void): Promise<void> {
  const mod = await loadVitsModule();
  if (!mod.download) throw new Error("Voice downloads are not available.");
  const directory = await voiceCacheDirectory();
  let last = 0;
  onProgress?.(last);
  await mod.download(voiceId, onProgress ? ({ loaded, total }) => {
    if (!(total > 0) || !Number.isFinite(loaded)) return;
    const pct = Math.min(99, Math.round(loaded / total * 100));
    if (pct > last) onProgress(last = pct);
  } : undefined);
  if (directory) {
    // vits-web 1.0.3 resolves download() without waiting for both OPFS writes.
    const deadline = Date.now() + 5000;
    while (!await hasVoiceFiles(directory, voiceId)) {
      if (Date.now() >= deadline) throw new Error("The voice could not be saved for offline use. Check available browser storage and try again.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } else if (!(await mod.stored?.())?.includes(voiceId)) {
    throw new Error("Offline voice storage is not available in this browser.");
  }
  onProgress?.(100);
}

export async function removeCachedNeuralVoice(voiceId: string): Promise<void> {
  const mod = await loadVitsModule();
  if (!mod.remove) throw new Error("Removing cached voices is not available.");
  await mod.remove(voiceId);
  const directory = await voiceCacheDirectory();
  if (directory) {
    // The SDK uses FileSystemFileHandle.remove(), which is not available in every OPFS browser.
    await Promise.all(voiceCacheFiles(voiceId).map(async (name) => {
      try { await directory.removeEntry(name); }
      catch (err) { if (!(err instanceof DOMException) || err.name !== "NotFoundError") throw err; }
    }));
  }
}

export function getCachedNeuralBlob(text: string, voiceId: string): Blob | null {
  return blobCache.get(cacheKey(voiceId, text)) ?? null;
}

/**
 * Computes how many upcoming segments to prefetch so short paragraphs/dialogue
 * never starve WASM synthesis while keeping lookahead bounded.
 */
export function computeLookaheadCount(
  segments: ReadonlyArray<{ text: string }>,
  startIdx: number,
  minChunks = 6,
  minChars = 900,
  maxChunks = 12,
): number {
  let count = 0;
  let chars = 0;
  for (let i = startIdx; i < segments.length && count < maxChunks; i++) {
    chars += segments[i].text.length;
    count += 1;
    if (count >= minChunks && chars >= minChars) break;
  }
  return count;
}

function drainSynthQueue() {
  if (synthRunning) return;
  synthRunning = true;
  void (async () => {
    try {
      while (urgentQueue.length > 0 || prefetchQueue.length > 0) {
        const job = urgentQueue.shift() ?? prefetchQueue.shift()!;
        try {
          const cached = blobCache.get(job.key);
          if (cached) {
            job.resolve(cached);
            continue;
          }
          // Yield briefly so UI events & audio callbacks run cleanly between WASM synthesis calls.
          await new Promise((r) => setTimeout(r, 12));
          const mod = await loadVitsModule();
          const blob = await mod.predict(
            { text: job.text, voiceId: job.voiceId },
            job.onProgress
              ? (progress) => {
                  if (progress && progress.total > 0) {
                    const pct = Math.max(0, Math.min(100, Math.round((progress.loaded / progress.total) * 100)));
                    job.onProgress!(pct);
                  }
                }
              : undefined,
          );
          rememberBlob(job.key, blob);
          job.resolve(blob);
        } catch (err) {
          job.reject(err);
        } finally {
          inFlight.delete(job.key);
        }
      }
    } finally {
      synthRunning = false;
      if (urgentQueue.length > 0 || prefetchQueue.length > 0) drainSynthQueue();
    }
  })();
}

function enqueueSynthJob(
  text: string,
  voiceId: string,
  priority: "urgent" | "prefetch",
  onProgress?: (pct: number) => void,
): Promise<Blob> {
  const key = cacheKey(voiceId, text);
  const cached = blobCache.get(key);
  if (cached) return Promise.resolve(cached);

  const pending = inFlight.get(key);
  if (pending) {
    if (priority === "urgent") {
      const idx = prefetchQueue.findIndex((j) => j.key === key);
      if (idx !== -1) {
        const [job] = prefetchQueue.splice(idx, 1);
        if (onProgress && !job.onProgress) job.onProgress = onProgress;
        urgentQueue.push(job);
      }
    }
    return pending;
  }

  let resolve!: (blob: Blob) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<Blob>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const job: SynthJob = { key, text, voiceId, onProgress, resolve, reject };
  inFlight.set(key, promise);
  if (priority === "urgent") urgentQueue.push(job);
  else prefetchQueue.push(job);
  drainSynthQueue();
  return promise;
}

export function synthesizeNeuralSpeech(
  text: string,
  voiceId: string,
  onProgress?: (pct: number) => void,
): Promise<Blob> {
  return enqueueSynthJob(text, voiceId, "urgent", onProgress);
}

export function prefetchNeuralSpeech(text: string, voiceId: string): void {
  const key = cacheKey(voiceId, text);
  if (blobCache.has(key) || inFlight.has(key)) return;
  void enqueueSynthJob(text, voiceId, "prefetch").catch(() => {});
}

export function clearPrefetchQueue(): void {
  while (prefetchQueue.length > 0) {
    const job = prefetchQueue.shift()!;
    inFlight.delete(job.key);
    job.reject(new Error("Prefetch cancelled"));
  }
}

/**
 * Decodes a synthesized WAV blob into a Web Audio AudioBuffer and trims Piper's
 * leading/trailing dead silence so chunk-to-chunk transitions have zero pause.
 */
export async function decodeTrimmedAudioBuffer(ctx: AudioContext, blob: Blob): Promise<AudioBuffer> {
  const arr = await blob.arrayBuffer();
  const decoded = await ctx.decodeAudioData(arr.slice(0));
  const channels = decoded.numberOfChannels;
  const len = decoded.length;
  const sr = decoded.sampleRate;
  if (len === 0 || channels === 0) return decoded;

  const ch0 = decoded.getChannelData(0);
  const threshold = 0.008;
  let start = 0;
  while (start < len && Math.abs(ch0[start]) < threshold) start++;
  let end = len - 1;
  while (end > start && Math.abs(ch0[end]) < threshold) end--;

  if (end <= start) return decoded;

  // Keep a crisp ~25ms lead-in and ~45ms breath tail.
  const padLead = Math.floor(sr * 0.025);
  const padTail = Math.floor(sr * 0.045);
  const trimStart = Math.max(0, start - padLead);
  const trimEnd = Math.min(len, end + padTail);
  const trimLen = trimEnd - trimStart;
  if (trimLen <= 0 || trimLen >= len - Math.floor(sr * 0.05)) return decoded;

  const out = ctx.createBuffer(channels, trimLen, sr);
  for (let c = 0; c < channels; c++) {
    out.getChannelData(c).set(decoded.getChannelData(c).subarray(trimStart, trimEnd));
  }
  return out;
}
