import { useEffect, useMemo, useRef, useState } from "react";
import {
  detectHeaderFooterProfile,
  openPdfDocument,
  parsePdfPageText,
  putCachedCover,
  renderCoverThumbnail,
  type HeaderFooterProfile,
  type ParsedPageText,
  type PdfDocumentProxy,
  type PdfRenderTask,
} from "./pdf";
import {
  clearPrefetchQueue,
  computeLookaheadCount,
  computeLeadScrollSec,
  computeScrollDurationMs,
  CURATED_NEURAL_VOICES,
  decodeTrimmedAudioBuffer,
  getCachedNeuralBlob,
  getNeuralVoiceId,
  getNeuralVoiceLabel,
  listCachedNeuralVoices,
  prefetchNeuralSpeech,
  splitIntoSpeechChunks,
  synthesizeNeuralSpeech,
  toNeuralVoiceURI,
} from "./tts";
import type { Book, Bookmark } from "./gdrive";

type ReaderTheme = "parchment" | "sepia" | "night";
type ReaderMode = "text" | "pdf";

type SpeechSegment = {
  id: string;
  kind: "chapter" | "para";
  paraIdx?: number;
  text: string;
};

const RATE_STORAGE_KEY = "owlbooks-tts-rate";
const AUTOSCROLL_STORAGE_KEY = "owlbooks-tts-autoscroll";
const SPEECH_RATES = [0.75, 0.9, 1, 1.15, 1.25, 1.5, 1.75, 2] as const;
const SLEEP_MINUTES = [0, 15, 30, 45, 60];

export function EditorialReader({
  book,
  bookmarks,
  autoSpeak,
  selectedVoiceURI,
  onSelectVoice,
  onLoadPdf,
  onClose,
  onSavePage,
  onSyncTotalPages,
  onCoverExtracted,
  onAddBookmark,
  onDeleteBookmark,
  onLogSession,
}: {
  book: Book;
  bookmarks: Bookmark[];
  autoSpeak: boolean;
  selectedVoiceURI: string;
  onSelectVoice(uri: string): void;
  onLoadPdf(): Promise<ArrayBuffer>;
  onClose(): void;
  onSavePage(page: number): Promise<void>;
  onSyncTotalPages(totalPages: number): Promise<void>;
  onCoverExtracted(dataUrl: string): void;
  onAddBookmark(page: number, label: string): Promise<void>;
  onDeleteBookmark(id: string): Promise<void>;
  onLogSession(startPage: number, endPage: number, durationSec: number): Promise<void>;
}) {
  const startPageRef = useRef(book.currentPage || 1);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderTaskRef = useRef<PdfRenderTask | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const chapterHeadRef = useRef<HTMLElement | null>(null);
  const paraRefs = useRef<Array<HTMLParagraphElement | null>>([]);
  const speechRunIdRef = useRef(0);
  const continueAfterPageTurnRef = useRef(false);
  const didAutoSpeakRef = useRef(false);
  const autoSkipCountRef = useRef(0);

  const [pdfDoc, setPdfDoc] = useState<PdfDocumentProxy | null>(null);
  const [pdfLoading, setPdfLoading] = useState(true);
  const [pdfError, setPdfError] = useState("");
  const [numPages, setNumPages] = useState(book.totalPages);
  const [page, setPage] = useState(Math.max(1, book.currentPage || 1));
  const [pageInput, setPageInput] = useState(String(Math.max(1, book.currentPage || 1)));
  const [mode, setMode] = useState<ReaderMode>("text");
  const [parsed, setParsed] = useState<ParsedPageText | null>(null);
  const [autoPdfFallback, setAutoPdfFallback] = useState(false);
  const [fontSize, setFontSize] = useState(18);
  const [zoom, setZoom] = useState(1);
  const [stageWidth, setStageWidth] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 800));
  const [hudVisible, setHudVisible] = useState(true);
  const [theme, setTheme] = useState<ReaderTheme>("parchment");
  const [showBookmarks, setShowBookmarks] = useState(false);
  const [bookmarkLabel, setBookmarkLabel] = useState("");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [showAudioBar, setShowAudioBar] = useState(autoSpeak);
  const [audioMinimized, setAudioMinimized] = useState(false);
  const [sleepMinutes, setSleepMinutes] = useState(0);
  const [sleepRemaining, setSleepRemaining] = useState(0);
  const pausedSegmentRef = useRef<number | null>(null);
  const [activeSegmentIdx, setActiveSegmentIdx] = useState<number | null>(null);
  const [showVoicePopup, setShowVoicePopup] = useState(false);
  const voiceDialogRef = useRef<HTMLDialogElement | null>(null);
  const [cachedNeuralVoices, setCachedNeuralVoices] = useState<Set<string>>(() => new Set());
  const [ttsStatus, setTtsStatus] = useState<string>("");
  const [ttsError, setTtsError] = useState<string>("");
  const [speechRate, setSpeechRate] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(RATE_STORAGE_KEY));
      return saved >= 0.5 && saved <= 2.5 ? saved : 1;
    } catch {
      return 1;
    }
  });
  const [autoScroll, setAutoScroll] = useState<boolean>(() => {
    try {
      return localStorage.getItem(AUTOSCROLL_STORAGE_KEY) !== "false";
    } catch {
      return true;
    }
  });

  type ScheduledSlot = {
    idx: number;
    voiceId: string;
    buffer: AudioBuffer;
    source: AudioBufferSourceNode;
    startTime: number;
    endTime: number;
    rate: number;
  };
  const audioCtxRef = useRef<AudioContext | null>(null);
  const activeSlotRef = useRef<ScheduledSlot | null>(null);
  const scheduledSlotsRef = useRef<ScheduledSlot[]>([]);
  const schedulingIdxSetRef = useRef<Set<number>>(new Set());
  const prefetchedNextPageRef = useRef<number | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const scrollLeadTimerRef = useRef<number | null>(null);
  const hudAutoHideTimerRef = useRef<number | null>(null);
  const statusTimerRef = useRef<number | null>(null);
  const lastScrolledTargetRef = useRef<string | null>(null);
  const [hfProfile, setHfProfile] = useState<HeaderFooterProfile | null>(null);
  const hfProfileRef = useRef<HeaderFooterProfile | null>(null);
  hfProfileRef.current = hfProfile;
  const pdfDocRef = useRef<PdfDocumentProxy | null>(null);
  pdfDocRef.current = pdfDoc;
  const pageRef = useRef(page);
  pageRef.current = page;
  const numPagesRef = useRef(numPages);
  numPagesRef.current = numPages;
  const activeSegmentIdxRef = useRef<number | null>(activeSegmentIdx);
  activeSegmentIdxRef.current = activeSegmentIdx;
  const cachedNeuralRef = useRef<Set<string>>(cachedNeuralVoices);
  cachedNeuralRef.current = cachedNeuralVoices;
  const selectedVoiceURIRef = useRef(selectedVoiceURI);
  const speechRateRef = useRef(speechRate);
  speechRateRef.current = speechRate;
  const autoScrollRef = useRef(autoScroll);
  autoScrollRef.current = autoScroll;

  const speechSegments = useMemo<SpeechSegment[]>(() => {
    if (!parsed) return [];
    const segs: SpeechSegment[] = [];
    const heading = [parsed.chapterLabel, parsed.chapterTitle].filter(Boolean).join(". ");
    if (heading) segs.push({ id: "chapter", kind: "chapter", text: heading });
    parsed.paragraphs.forEach((p, idx) => {
      const chunks = splitIntoSpeechChunks(p);
      chunks.forEach((chunk, cIdx) => {
        segs.push({ id: `p-${idx}-${cIdx}`, kind: "para", paraIdx: idx, text: chunk });
      });
    });
    return segs;
  }, [parsed]);
  const speechSegmentsRef = useRef<SpeechSegment[]>(speechSegments);
  speechSegmentsRef.current = speechSegments;

  const clearStatusTimer = () => {
    if (statusTimerRef.current !== null) {
      window.clearTimeout(statusTimerRef.current);
      statusTimerRef.current = null;
    }
  };

  const clearHudAutoHide = () => {
    if (hudAutoHideTimerRef.current !== null) {
      window.clearTimeout(hudAutoHideTimerRef.current);
      hudAutoHideTimerRef.current = null;
    }
  };

  const scheduleHudAutoHide = () => {
    clearHudAutoHide();
    hudAutoHideTimerRef.current = window.setTimeout(() => {
      hudAutoHideTimerRef.current = null;
      setHudVisible(false);
    }, 3500);
  };

  const getAudioContext = (): AudioContext => {
    if (!audioCtxRef.current || audioCtxRef.current.state === "closed") {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      audioCtxRef.current = new Ctx();
    }
    if (audioCtxRef.current.state === "suspended") {
      void audioCtxRef.current.resume().catch(() => {});
    }
    return audioCtxRef.current;
  };

  const stopSlot = (slot: ScheduledSlot | null) => {
    if (!slot) return;
    try {
      slot.source.onended = null;
      slot.source.stop();
      slot.source.disconnect();
    } catch {
      // Ignore if already stopped.
    }
  };

  const clearScrollLeadTimer = () => {
    if (scrollLeadTimerRef.current !== null) {
      window.clearTimeout(scrollLeadTimerRef.current);
      scrollLeadTimerRef.current = null;
    }
  };

  const cleanupNextAudio = () => {
    for (const slot of scheduledSlotsRef.current) stopSlot(slot);
    scheduledSlotsRef.current = [];
    schedulingIdxSetRef.current.clear();
  };

  const cancelScroll = () => {
    if (scrollFrameRef.current !== null) {
      cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = null;
      lastScrolledTargetRef.current = null;
    }
  };

  const cleanupAudioElement = () => {
    clearScrollLeadTimer();
    cancelScroll();
    stopSlot(activeSlotRef.current);
    activeSlotRef.current = null;
  };

  const stopSpeech = (preserveAutoAdvance = false) => {
    speechRunIdRef.current += 1;
    clearStatusTimer();
    clearHudAutoHide();
    clearScrollLeadTimer();
    clearPrefetchQueue();
    lastScrolledTargetRef.current = null;
    pausedSegmentRef.current = null;
    if (!preserveAutoAdvance) {
      setSleepMinutes(0);
      continueAfterPageTurnRef.current = false;
      autoSkipCountRef.current = 0;
    }
    cleanupAudioElement();
    cleanupNextAudio();
    setSpeaking(false);
    setTtsStatus("");
    setActiveSegmentIdx(null);
    activeSegmentIdxRef.current = null;
  };

  useEffect(() => {
    if (sleepMinutes === 0) return;
    const deadline = Date.now() + sleepMinutes * 60_000;
    let timer: number;
    const update = () => {
      const left = deadline - Date.now();
      if (left <= 0) {
        stopSpeech();
        return;
      }
      setSleepRemaining(Math.ceil(left / 60_000));
      timer = window.setTimeout(update, left % 60_000 || 60_000);
    };
    update();
    return () => window.clearTimeout(timer);
  }, [sleepMinutes]);

  useEffect(() => {
    const dialog = voiceDialogRef.current;
    if (showVoicePopup && dialog && !dialog.open) dialog.showModal();
  }, [showVoicePopup]);

  // Inspect OPFS-cached neural voices when the audio bar or Voice popup opens.
  useEffect(() => {
    if (!showAudioBar && !speaking && !showVoicePopup) return;
    let cancelled = false;
    void listCachedNeuralVoices().then((ids) => {
      if (!cancelled) setCachedNeuralVoices(ids);
    });
    return () => { cancelled = true; };
  }, [showAudioBar, speaking, showVoicePopup]);

  // Load PDF from read-through cache or download from Google Drive on demand.
  useEffect(() => {
    let cancelled = false;
    let loadedDoc: PdfDocumentProxy | null = null;
    setPdfLoading(true);
    setPdfError("");
    setHfProfile(null);
    (async () => {
      try {
        const buf = await onLoadPdf();
        if (cancelled) return;
        const doc = await openPdfDocument(new Uint8Array(buf));
        if (cancelled) {
          await doc.destroy().catch(() => {});
          return;
        }
        loadedDoc = doc;
        // Detect repeated running header/footer patterns across pages before parsing.
        const profile = await detectHeaderFooterProfile(doc).catch(() => null);
        if (cancelled) return;
        setHfProfile(profile);
        hfProfileRef.current = profile;
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        if (doc.numPages > 0 && doc.numPages !== book.totalPages) {
          void onSyncTotalPages(doc.numPages);
        }
        setPage((prev) => {
          const clamped = Math.max(1, Math.min(prev, doc.numPages));
          setPageInput(String(clamped));
          return clamped;
        });
        void renderCoverThumbnail(doc).then((url) => {
          if (url && !cancelled) {
            void putCachedCover(book.id, url);
            onCoverExtracted(url);
          }
        });
      } catch (err) {
        if (!cancelled) setPdfError(err instanceof Error ? err.message : "Failed to open PDF");
      } finally {
        if (!cancelled) setPdfLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      stopSpeech();
      if (audioCtxRef.current && audioCtxRef.current.state !== "closed") {
        void audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
      renderTaskRef.current?.cancel();
      if (loadedDoc) void loadedDoc.destroy().catch(() => {});
    };
  }, [book.id]);

  // Track stage width for fit-to-width canvas rendering.
  useEffect(() => {
    const updateWidth = () => {
      const w = stageRef.current?.clientWidth || window.innerWidth;
      setStageWidth(Math.max(260, w - 16));
    };
    updateWidth();
    window.addEventListener("resize", updateWidth);
    return () => window.removeEventListener("resize", updateWidth);
  }, []);

  // Parse PDF page text whenever page changes (and detect image-only pages like cover/illustrations).
  useEffect(() => {
    if (!pdfDoc) return;
    let cancelled = false;
    paraRefs.current = [];
    prefetchedNextPageRef.current = null;
    stopSpeech(continueAfterPageTurnRef.current);
    (async () => {
      try {
        const pdfPage = await pdfDoc.getPage(page);
        const [content, viewport] = await Promise.all([
          pdfPage.getTextContent(),
          Promise.resolve(pdfPage.getViewport({ scale: 1 })),
        ]);
        if (cancelled) return;
        const result = parsePdfPageText(content.items, viewport.height, hfProfile);
        setParsed(result);
        setAutoPdfFallback(result.wordCount < 12 && !result.chapterTitle);
        if (stageRef.current) stageRef.current.scrollTop = 0;
      } catch {
        if (!cancelled) {
          setParsed(null);
          setAutoPdfFallback(true);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [pdfDoc, page, hfProfile]);

  const effectiveMode: ReaderMode = mode === "pdf" || autoPdfFallback ? "pdf" : "text";

  // Render PDF page to canvas when in PDF mode (or on image-only pages).
  useEffect(() => {
    if (!pdfDoc || effectiveMode !== "pdf" || !canvasRef.current) return;
    let cancelled = false;
    (async () => {
      try {
        renderTaskRef.current?.cancel();
        const pdfPage = await pdfDoc.getPage(page);
        if (cancelled || !canvasRef.current) return;
        const baseViewport = pdfPage.getViewport({ scale: 1 });
        const fitScale = Math.min(stageWidth / baseViewport.width, 2.2);
        const cssScale = Math.max(0.4, fitScale * zoom);
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = pdfPage.getViewport({ scale: cssScale * dpr });
        const canvas = canvasRef.current;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;
        const task = pdfPage.render({ canvasContext: ctx, viewport });
        renderTaskRef.current = task;
        await task.promise;
      } catch (err) {
        const name = (err as { name?: string })?.name;
        if (!cancelled && name !== "RenderingCancelledException") {
          setPdfError(err instanceof Error ? err.message : "Failed to render page");
        }
      }
    })();
    return () => {
      cancelled = true;
      renderTaskRef.current?.cancel();
    };
  }, [pdfDoc, page, effectiveMode, zoom, stageWidth]);

  const MAX_SCHEDULED_SLOTS = 3;

  function segmentTargetKey(seg: SpeechSegment): string {
    return seg.kind === "chapter" ? "chapter" : `p-${seg.paraIdx ?? ""}`;
  }

  function scrollSegmentIntoView(seg: SpeechSegment, force = false) {
    if (!autoScrollRef.current) return;
    const targetKey = segmentTargetKey(seg);
    if (!force && lastScrolledTargetRef.current === targetKey) return;
    const el = seg.kind === "chapter"
      ? chapterHeadRef.current
      : (typeof seg.paraIdx === "number" ? paraRefs.current[seg.paraIdx] : null);
    const stage = stageRef.current;
    if (!el || !stage) return;
    cancelScroll();
    lastScrolledTargetRef.current = targetKey;
    const bounds = el.getBoundingClientRect();
    const offset = bounds.top + bounds.height / 2 - stage.getBoundingClientRect().top - stage.clientHeight / 2;
    if (!force && Math.abs(offset) <= stage.clientHeight * 0.28) return;
    const from = stage.scrollTop;
    const to = Math.max(0, Math.min(from + offset, stage.scrollHeight - stage.clientHeight));
    if (from === to) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      stage.scrollTop = to;
      return;
    }
    const start = performance.now();
    const duration = computeScrollDurationMs(speechRateRef.current);
    const animate = (now: number) => {
      const progress = Math.min(1, (now - start) / duration);
      stage.scrollTop = from + (to - from) * (1 - (1 - progress) ** 3);
      scrollFrameRef.current = progress < 1 ? requestAnimationFrame(animate) : null;
    };
    scrollFrameRef.current = requestAnimationFrame(animate);
  }

  // Start smooth-scrolling slightly before the next paragraph begins speaking so the eye lands on time.
  function scheduleLeadScroll(slot: ScheduledSlot, runId: number) {
    clearScrollLeadTimer();
    if (!autoScrollRef.current) return;
    const segs = speechSegmentsRef.current;
    const curSeg = segs[slot.idx];
    const nextSeg = segs[slot.idx + 1];
    if (!curSeg || !nextSeg || segmentTargetKey(curSeg) === segmentTargetKey(nextSeg)) return;
    const ctx = getAudioContext();
    const delayMs = Math.max(0, (slot.endTime - ctx.currentTime - computeLeadScrollSec(slot.rate)) * 1000);
    scrollLeadTimerRef.current = window.setTimeout(() => {
      scrollLeadTimerRef.current = null;
      if (speechRunIdRef.current !== runId) return;
      scrollSegmentIntoView(nextSeg);
    }, delayMs);
  }

  function prefetchUpcoming(fromIdx: number, voiceId: string, runId: number) {
    const segs = speechSegmentsRef.current;
    const lookahead = computeLookaheadCount(segs, fromIdx);
    for (let k = 0; k < lookahead; k++) {
      const upcoming = segs[fromIdx + k];
      if (upcoming) prefetchNeuralSpeech(upcoming.text, voiceId);
    }

    // Start pre-parsing & prefetching the next page well before the current page ends.
    let remainingChars = 0;
    for (let i = fromIdx; i < segs.length; i++) remainingChars += segs[i].text.length;
    const remainingChunks = Math.max(0, segs.length - fromIdx);
    const nextPageNum = pageRef.current + 1;
    if (
      (remainingChunks <= 5 || remainingChars < 600)
      && pdfDocRef.current
      && nextPageNum <= (numPagesRef.current || 0)
      && prefetchedNextPageRef.current !== nextPageNum
    ) {
      prefetchedNextPageRef.current = nextPageNum;
      const doc = pdfDocRef.current;
      void doc.getPage(nextPageNum).then(async (p) => {
        if (speechRunIdRef.current !== runId) return;
        const [content, vp] = await Promise.all([p.getTextContent(), Promise.resolve(p.getViewport({ scale: 1 }))]);
        if (speechRunIdRef.current !== runId) return;
        const nextParsed = parsePdfPageText(content.items, vp.height, hfProfileRef.current);
        const firstTexts: string[] = [];
        const h = [nextParsed.chapterLabel, nextParsed.chapterTitle].filter(Boolean).join(". ");
        if (h) firstTexts.push(h);
        for (const para of nextParsed.paragraphs) {
          for (const ch of splitIntoSpeechChunks(para)) {
            firstTexts.push(ch);
            if (firstTexts.length >= 4) break;
          }
          if (firstTexts.length >= 4) break;
        }
        for (const t of firstTexts) prefetchNeuralSpeech(t, voiceId);
      }).catch(() => {});
    }
  }

  function createScheduledSlot(
    idx: number,
    buffer: AudioBuffer,
    voiceId: string,
    startAt: number,
    rate: number,
    runId: number,
  ): ScheduledSlot {
    const ctx = getAudioContext();
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    source.connect(ctx.destination);
    const actualStart = Math.max(ctx.currentTime + 0.004, startAt);
    const endTime = actualStart + buffer.duration / rate;
    const slot: ScheduledSlot = { idx, voiceId, buffer, source, startTime: actualStart, endTime, rate };

    // Attach onended at creation so short pre-scheduled chunks never miss transitions during main-thread stalls.
    source.onended = () => {
      if (speechRunIdRef.current !== runId) return;
      if (activeSlotRef.current === slot) {
        activeSlotRef.current = null;
      } else {
        const qIdx = scheduledSlotsRef.current.indexOf(slot);
        if (qIdx !== -1) scheduledSlotsRef.current.splice(qIdx, 1);
      }

      const nextIdx = slot.idx + 1;
      const segs = speechSegmentsRef.current;
      const preScheduled = scheduledSlotsRef.current[0];
      // Next chunk is ALREADY playing on the native Web Audio thread at 0ms gap — just promote it!
      if (preScheduled && preScheduled.idx === nextIdx && preScheduled.voiceId === slot.voiceId && segs[nextIdx]) {
        scheduledSlotsRef.current.shift();
        activeSlotRef.current = preScheduled;
        setActiveSegmentIdx(nextIdx);
        activeSegmentIdxRef.current = nextIdx;
        setTtsStatus("");
        scrollSegmentIntoView(segs[nextIdx]);
        scheduleLeadScroll(preScheduled, runId);
        fillScheduledQueue(runId);
        return;
      }
      if (!activeSlotRef.current) {
        speakSegmentAt(nextIdx);
      }
    };

    source.start(actualStart);
    return slot;
  }

  function fillScheduledQueue(runId: number) {
    const active = activeSlotRef.current;
    if (!active || speechRunIdRef.current !== runId) return;
    prefetchUpcoming(active.idx + 1, active.voiceId, runId);

    if (scheduledSlotsRef.current.length >= MAX_SCHEDULED_SLOTS) return;
    const tail = scheduledSlotsRef.current[scheduledSlotsRef.current.length - 1] ?? active;
    const nextIdx = tail.idx + 1;
    const segs = speechSegmentsRef.current;
    const nextSeg = segs[nextIdx];
    if (!nextSeg || schedulingIdxSetRef.current.has(nextIdx)) return;

    schedulingIdxSetRef.current.add(nextIdx);
    const voiceId = active.voiceId;
    void synthesizeNeuralSpeech(nextSeg.text, voiceId)
      .then((blob) => {
        if (speechRunIdRef.current !== runId) return null;
        return decodeTrimmedAudioBuffer(getAudioContext(), blob);
      })
      .then((buffer) => {
        if (!buffer || speechRunIdRef.current !== runId) return;
        const latestActive = activeSlotRef.current;
        if (!latestActive) return;
        const latestTail = scheduledSlotsRef.current[scheduledSlotsRef.current.length - 1] ?? latestActive;
        if (latestTail.idx + 1 !== nextIdx) return;
        const ctx = getAudioContext();
        if (ctx.currentTime >= latestTail.endTime - 0.01) return;
        const slot = createScheduledSlot(
          nextIdx,
          buffer,
          voiceId,
          latestTail.endTime,
          speechRateRef.current,
          runId,
        );
        scheduledSlotsRef.current.push(slot);
        // Keep topping up the hardware lookahead queue while buffers are ready.
        fillScheduledQueue(runId);
      })
      .catch(() => {})
      .finally(() => {
        schedulingIdxSetRef.current.delete(nextIdx);
      });
  }

  async function playAudioBuffer(buffer: AudioBuffer, idx: number, voiceId: string, runId: number) {
    const ctx = getAudioContext();
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch {
        // Handled below if still suspended.
      }
    }
    if (speechRunIdRef.current !== runId) return;
    if (ctx.state !== "running") {
      stopSpeech();
      setShowAudioBar(true);
      setTtsError("Tap Play to enable audio in this browser.");
      return;
    }
    cleanupAudioElement();
    cleanupNextAudio();
    try {
      const slot = createScheduledSlot(idx, buffer, voiceId, ctx.currentTime + 0.005, speechRateRef.current, runId);
      activeSlotRef.current = slot;
      scheduleLeadScroll(slot, runId);
      fillScheduledQueue(runId);
    } catch (err) {
      setTtsError(err instanceof Error ? err.message : "Tap Play to start audio.");
      stopSpeech();
    }
  }

  function speakSegmentAt(idx: number) {
    if (typeof window === "undefined") return;
    const segs = speechSegmentsRef.current;
    if (segs.length === 0) {
      stopSpeech();
      return;
    }
    if (idx < 0) idx = 0;
    if (idx >= segs.length) {
      const maxPage = numPagesRef.current || book.totalPages || 0;
      if (maxPage > 0 && pageRef.current < maxPage) {
        continueAfterPageTurnRef.current = true;
        jumpToPage(pageRef.current + 1, true);
      } else {
        stopSpeech();
      }
      return;
    }

    const runId = ++speechRunIdRef.current;
    clearStatusTimer();
    clearPrefetchQueue();
    cleanupAudioElement();
    cleanupNextAudio();
    const ctx = getAudioContext();

    const seg = segs[idx];
    pausedSegmentRef.current = null;
    const voiceId = getNeuralVoiceId(selectedVoiceURIRef.current);
    const label = getNeuralVoiceLabel(voiceId);
    const isCached = cachedNeuralRef.current.has(voiceId);

    setSpeaking(true);
    setShowAudioBar(true);
    setTtsError("");
    setActiveSegmentIdx(idx);
    activeSegmentIdxRef.current = idx;
    autoSkipCountRef.current = 0;
    scrollSegmentIntoView(seg);

    // Fast path: chunk already in memory cache -> decode & play immediately with zero status flicker.
    const cachedBlob = getCachedNeuralBlob(seg.text, voiceId);
    if (cachedBlob) {
      setTtsStatus("");
      prefetchUpcoming(idx + 1, voiceId, runId);
      void decodeTrimmedAudioBuffer(ctx, cachedBlob)
        .then((buffer) => {
          if (speechRunIdRef.current !== runId) return;
          playAudioBuffer(buffer, idx, voiceId, runId);
          scheduleHudAutoHide();
        })
        .catch(() => {
          if (speechRunIdRef.current !== runId) return;
          stopSpeech();
        });
      return;
    }

    // Only show "Preparing…" if synthesis actually takes >300ms (always show download progress on first load).
    if (!isCached) {
      setTtsStatus(`Loading ${label}…`);
    } else {
      statusTimerRef.current = window.setTimeout(() => {
        if (speechRunIdRef.current === runId) setTtsStatus(`Preparing ${label}…`);
      }, 300);
    }

    void synthesizeNeuralSpeech(seg.text, voiceId, (pct) => {
      if (speechRunIdRef.current !== runId) return;
      if (!cachedNeuralRef.current.has(voiceId)) {
        clearStatusTimer();
        setTtsStatus(pct < 100 ? `Downloading ${label}… ${pct}%` : `Preparing ${label}…`);
      }
    })
      .then((wavBlob) => {
        if (speechRunIdRef.current !== runId) return null;
        return decodeTrimmedAudioBuffer(ctx, wavBlob);
      })
      .then((buffer) => {
        if (!buffer || speechRunIdRef.current !== runId) return;
        clearStatusTimer();
        setCachedNeuralVoices((prev) => {
          if (prev.has(voiceId)) return prev;
          const next = new Set(prev);
          next.add(voiceId);
          return next;
        });
        setTtsStatus("");
        playAudioBuffer(buffer, idx, voiceId, runId);
        scheduleHudAutoHide();
      })
      .catch((err) => {
        if (speechRunIdRef.current !== runId) return;
        clearStatusTimer();
        setTtsError(err instanceof Error ? err.message : "Could not load neural voice (check connection).");
        stopSpeech();
      });
    // Start prefetching upcoming chunks behind the urgent current chunk right away.
    prefetchUpcoming(idx + 1, voiceId, runId);
  }

  function stepParagraph(delta: -1 | 1) {
    const segs = speechSegmentsRef.current;
    if (segs.length === 0) return;
    const curIdx = activeSegmentIdxRef.current ?? pausedSegmentRef.current ?? 0;
    const curSeg = segs[curIdx];
    const curKey = curSeg?.kind === "chapter" ? "chapter" : `p-${curSeg?.paraIdx ?? -1}`;
    if (delta > 0) {
      let i = curIdx + 1;
      while (i < segs.length) {
        const k = segs[i].kind === "chapter" ? "chapter" : `p-${segs[i].paraIdx ?? -1}`;
        if (k !== curKey) {
          speakSegmentAt(i);
          return;
        }
        i += 1;
      }
      speakSegmentAt(segs.length);
    } else {
      let i = curIdx - 1;
      while (i >= 0) {
        const k = segs[i].kind === "chapter" ? "chapter" : `p-${segs[i].paraIdx ?? -1}`;
        if (k !== curKey) {
          while (i > 0) {
            const pk = segs[i - 1].kind === "chapter" ? "chapter" : `p-${segs[i - 1].paraIdx ?? -1}`;
            if (pk !== k) break;
            i -= 1;
          }
          speakSegmentAt(i);
          return;
        }
        i -= 1;
      }
      speakSegmentAt(0);
    }
  }

  // Auto-start Read Aloud if launched from the headphones button or auto-advancing across pages.
  useEffect(() => {
    if (!parsed) return;
    if (continueAfterPageTurnRef.current) {
      if (speechSegments.length > 0) {
        continueAfterPageTurnRef.current = false;
        speakSegmentAt(0);
      } else if (autoSkipCountRef.current < 3) {
        const maxPage = numPagesRef.current || book.totalPages || 0;
        if (maxPage > 0 && pageRef.current < maxPage) {
          autoSkipCountRef.current += 1;
          jumpToPage(pageRef.current + 1, true);
        } else {
          continueAfterPageTurnRef.current = false;
        }
      } else {
        continueAfterPageTurnRef.current = false;
      }
      return;
    }
    if (autoSpeak && !didAutoSpeakRef.current && !speaking) {
      if (speechSegments.length > 0) {
        didAutoSpeakRef.current = true;
        speakSegmentAt(0);
      } else if (autoSkipCountRef.current < 3) {
        const maxPage = numPagesRef.current || book.totalPages || 0;
        if (maxPage > 0 && pageRef.current < maxPage) {
          autoSkipCountRef.current += 1;
          continueAfterPageTurnRef.current = true;
          didAutoSpeakRef.current = true;
          jumpToPage(pageRef.current + 1, true);
        } else {
          didAutoSpeakRef.current = true;
          setShowAudioBar(true);
          setTtsError("No readable text on this page — turn to a text page to listen.");
        }
      }
    }
  }, [autoSpeak, parsed, speechSegments]);

  function pauseSpeech() {
    const idx = activeSegmentIdxRef.current;
    stopSpeech();
    pausedSegmentRef.current = idx;
  }

  function toggleSpeech() {
    if (speaking) {
      pauseSpeech();
      return;
    }
    if (speechSegmentsRef.current.length === 0) {
      setShowAudioBar(true);
      setTtsError("No readable text on this page — turn to a text page to listen.");
      return;
    }
    speakSegmentAt(pausedSegmentRef.current ?? 0);
  }

  useEffect(() => {
    if (selectedVoiceURIRef.current === selectedVoiceURI) return;
    selectedVoiceURIRef.current = selectedVoiceURI;
    setTtsError("");
    if (speaking && activeSegmentIdxRef.current !== null) speakSegmentAt(activeSegmentIdxRef.current);
  }, [selectedVoiceURI]);

  const audioBarOpen = !pdfLoading && !pdfError && effectiveMode === "text" && (showAudioBar || speaking);
  useEffect(() => {
    if (!audioBarOpen || !navigator.mediaSession) return;
    const media = navigator.mediaSession;
    if (typeof MediaMetadata !== "undefined") {
      media.metadata = new MediaMetadata({ title: book.title, artist: book.author });
    }
    media.playbackState = speaking ? "playing" : "paused";
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ["play", () => { if (!speaking) toggleSpeech(); }],
      ["pause", () => { if (speaking) pauseSpeech(); }],
      ["previoustrack", () => stepParagraph(-1)],
      ["nexttrack", () => stepParagraph(1)],
      ["stop", () => stopSpeech()],
    ];
    for (const [action, handler] of handlers) {
      try { media.setActionHandler(action, handler); } catch { /* Browser does not support this action. */ }
    }
    return () => {
      for (const [action] of handlers) {
        try { media.setActionHandler(action, null); } catch { /* Unsupported action. */ }
      }
      media.metadata = null;
      media.playbackState = "none";
    };
  }, [audioBarOpen, speaking, book.title, book.author, page, numPages]);

  function handleRateChange(nextRate: number) {
    const clamped = Math.max(0.5, Math.min(2.5, Number(nextRate.toFixed(2))));
    setSpeechRate(clamped);
    speechRateRef.current = clamped;
    try {
      localStorage.setItem(RATE_STORAGE_KEY, String(clamped));
    } catch {}
    const active = activeSlotRef.current;
    if (active && audioCtxRef.current) {
      const runId = speechRunIdRef.current;
      const now = audioCtxRef.current.currentTime;
      const playedBufSec = Math.max(0, (now - active.startTime) * active.rate);
      const remainingBufSec = Math.max(0, active.buffer.duration - playedBufSec);
      active.source.playbackRate.value = clamped;
      active.rate = clamped;
      active.startTime = now - playedBufSec / clamped;
      active.endTime = now + remainingBufSec / clamped;
      scheduleLeadScroll(active, runId);

      // Reschedule all pre-scheduled chunks at the updated endTime chain so 0ms alignment holds.
      const prevQueue = scheduledSlotsRef.current;
      scheduledSlotsRef.current = [];
      let cursorEnd = active.endTime;
      for (const pre of prevQueue) {
        const { idx, voiceId, buffer } = pre;
        stopSlot(pre);
        const rescheduled = createScheduledSlot(idx, buffer, voiceId, cursorEnd, clamped, runId);
        scheduledSlotsRef.current.push(rescheduled);
        cursorEnd = rescheduled.endTime;
      }
    }
  }

  function stepSpeechRate(delta: -1 | 1) {
    const cur = speechRateRef.current;
    let bestIdx = 0;
    let bestDiff = Infinity;
    SPEECH_RATES.forEach((r, i) => {
      const diff = Math.abs(r - cur);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    });
    const nextIdx = Math.max(0, Math.min(SPEECH_RATES.length - 1, bestIdx + delta));
    handleRateChange(SPEECH_RATES[nextIdx]);
  }

  function toggleAutoScroll() {
    setAutoScroll((prev) => {
      const next = !prev;
      autoScrollRef.current = next;
      try {
        localStorage.setItem(AUTOSCROLL_STORAGE_KEY, String(next));
      } catch {}
      if (!next) {
        clearScrollLeadTimer();
        cancelScroll();
      } else if (activeSegmentIdxRef.current !== null) {
        const seg = speechSegmentsRef.current[activeSegmentIdxRef.current];
        if (seg) scrollSegmentIntoView(seg, true);
      }
      return next;
    });
  }

  function jumpToPage(next: number, preserveAudio = false) {
    if (!preserveAudio) continueAfterPageTurnRef.current = false;
    const maxPage = numPages || book.totalPages || 20000;
    const clamped = Math.max(1, Math.min(next, maxPage));
    setPage(clamped);
    setPageInput(String(clamped));
    void onSavePage(clamped);
  }

  useEffect(() => {
    const timer = window.setInterval(() => setElapsedSec((s) => s + 1), 1000);
    const onFs = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("fullscreenchange", onFs);
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target;
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || (target instanceof HTMLElement && (
        target.isContentEditable || target.closest("input, select, textarea, [role='dialog']")
      ))) return;
      if (e.key === "h" || e.key === "H") setHudVisible((v) => !v);
      else if (e.key === "ArrowRight" || e.key === "PageDown") jumpToPage(page + 1);
      else if (e.key === "ArrowLeft" || e.key === "PageUp") jumpToPage(page - 1);
      else if (audioBarOpen && e.code === "Space" && !(target instanceof Element && target.closest("button, a"))) {
        e.preventDefault();
        if (!e.repeat) toggleSpeech();
      } else if (audioBarOpen && (e.key === "[" || e.key === "]")) {
        e.preventDefault();
        if (!e.repeat) stepParagraph(e.key === "[" ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [page, numPages, audioBarOpen, speaking]);

  async function handleExit() {
    stopSpeech();
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
    }
    if (page > startPageRef.current || elapsedSec >= 60) {
      await onLogSession(startPageRef.current, Math.max(startPageRef.current, page), elapsedSec).catch(() => {});
    } else if (page !== book.currentPage) {
      await onSavePage(page).catch(() => {});
    }
    onClose();
  }

  function cycleTheme() {
    setTheme((t) => (t === "parchment" ? "sepia" : t === "sepia" ? "night" : "parchment"));
  }

  async function toggleFullscreen() {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen().catch(() => {});
    } else {
      await document.exitFullscreen().catch(() => {});
    }
  }

  const totalDisplay = numPages || book.totalPages || 0;
  const pct = totalDisplay > 0 ? Math.min(100, Math.round((page / totalDisplay) * 100)) : 0;
  const minsLeft = totalDisplay > page ? Math.max(1, Math.round((totalDisplay - page) * 1.4)) : 0;
  const shortTitle = book.title;

  return (
    <div className={`wb-reader wb-theme-${theme}`}>
      {hudVisible && (
        <header className="wb-reader-bar">
          <div className="wb-reader-group">
            <button type="button" className="wb-rbtn" onClick={() => void handleExit()}>← Library</button>
            <button
              type="button"
              className={`wb-rbtn ${effectiveMode === "text" ? "active" : ""}`}
              onClick={() => {
                setAutoPdfFallback(false);
                setMode("text");
              }}
            >
              Book Text
            </button>
            <button
              type="button"
              className={`wb-rbtn ${effectiveMode === "pdf" ? "active" : ""}`}
              onClick={() => {
                stopSpeech();
                setMode("pdf");
              }}
            >
              PDF Page
            </button>
          </div>

          <div className="wb-reader-group">
            {effectiveMode === "text" ? (
              <>
                <button type="button" className="wb-rbtn" onClick={() => setFontSize((s) => Math.max(14, s - 2))}>A−</button>
                <button type="button" className="wb-rbtn" onClick={() => setFontSize((s) => Math.min(28, s + 2))}>A+</button>
                <button type="button" className={`wb-rbtn ${speaking ? "active" : ""}`} onClick={toggleSpeech} title="Read aloud">
                  {speaking ? "⏹ Stop" : "🎧 Read"}
                </button>
                <button
                  type="button"
                  className={`wb-rbtn ${showAudioBar ? "active" : ""}`}
                  onClick={() => setShowAudioBar((v) => !v)}
                  title="Show or hide audio controls"
                >
                  {speechRate}× ▾
                </button>
              </>
            ) : (
              <>
                <button type="button" className="wb-rbtn" onClick={() => setZoom((z) => Math.max(0.6, +(z - 0.2).toFixed(2)))}>−</button>
                <button type="button" className="wb-rbtn" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
                <button type="button" className="wb-rbtn" onClick={() => setZoom((z) => Math.min(2.4, +(z + 0.2).toFixed(2)))}>+</button>
              </>
            )}
            <button type="button" className="wb-rbtn" onClick={() => setShowVoicePopup(true)} title="Voice" aria-label="Voice" aria-haspopup="dialog">⚙</button>
            <button type="button" className="wb-rbtn" onClick={cycleTheme}>{theme}</button>
            <button type="button" className="wb-rbtn" onClick={() => setShowBookmarks((v) => !v)}>★ {bookmarks.length}</button>
            <button type="button" className="wb-rbtn" onClick={() => void toggleFullscreen()}>
              {isFullscreen ? "Exit" : "Full"}
            </button>
          </div>
        </header>
      )}

      <div
        ref={stageRef}
        className="wb-reader-stage"
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("button, a, input, form, .wb-bookmarks-drawer")) return;
          setHudVisible((v) => !v);
        }}
        onTouchStart={(e) => {
          if (e.touches.length === 1) {
            touchStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
          }
        }}
        onTouchEnd={(e) => {
          const start = touchStartRef.current;
          touchStartRef.current = null;
          if (!start || (effectiveMode === "pdf" && zoom > 1.05) || e.changedTouches.length !== 1) return;
          const dx = e.changedTouches[0].clientX - start.x;
          const dy = e.changedTouches[0].clientY - start.y;
          if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.4) {
            if (dx < 0) jumpToPage(page + 1);
            else jumpToPage(page - 1);
          }
        }}
      >
        {showBookmarks && (
          <div className="wb-bookmarks-drawer" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <strong>Bookmarks</strong>
              <button type="button" className="wb-badge" onClick={() => setShowBookmarks(false)}>×</button>
            </div>
            <form
              style={{ display: "flex", gap: 6, marginBottom: 10 }}
              onSubmit={async (e) => {
                e.preventDefault();
                await onAddBookmark(page, bookmarkLabel.trim() || `Page ${page}`);
                setBookmarkLabel("");
              }}
            >
              <input
                style={{ flex: 1, background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 8, padding: "5px 8px" }}
                placeholder={`Label for p. ${page}`}
                value={bookmarkLabel}
                onChange={(e) => setBookmarkLabel(e.target.value)}
              />
              <button type="submit" className="wb-pill-btn wb-pill-btn-crimson" style={{ padding: "5px 10px" }}>Add</button>
            </form>
            {bookmarks.length === 0 ? (
              <p style={{ color: "var(--muted)", fontSize: "0.84rem", margin: 0 }}>No bookmarks yet.</p>
            ) : (
              bookmarks.map((bm) => (
                <div key={bm.id} className="wb-bookmark-item">
                  <button
                    type="button"
                    style={{ background: "none", border: "none", color: "inherit", cursor: "pointer", textAlign: "left", padding: 0 }}
                    onClick={() => {
                      jumpToPage(bm.page);
                      setShowBookmarks(false);
                    }}
                  >
                    <strong>p. {bm.page}</strong> — {bm.label}
                  </button>
                  <button type="button" className="wb-badge" onClick={() => void onDeleteBookmark(bm.id)}>×</button>
                </div>
              ))
            )}
          </div>
        )}

        {pdfLoading ? (
          <div className="wb-reader-status">Opening {shortTitle}…</div>
        ) : pdfError ? (
          <div className="wb-reader-status">
            <p style={{ color: "var(--crimson)" }}>{pdfError}</p>
            <button type="button" className="wb-pill-btn" onClick={() => void handleExit()}>
              ← Back to Library
            </button>
          </div>
        ) : effectiveMode === "text" && parsed ? (
          <article className="wb-book-page" style={{ fontSize: `${fontSize}px` }}>
            <div className="wb-running-header">
              {parsed.chapterLabel
                ? `${parsed.chapterLabel}${parsed.chapterTitle ? ` · ${parsed.chapterTitle}` : ""}`
                : shortTitle}
            </div>

            {parsed.chapterLabel && (
              <header
                ref={chapterHeadRef}
                className={`wb-chapter-head ${
                  activeSegmentIdx !== null && speechSegments[activeSegmentIdx]?.kind === "chapter" ? "wb-speaking" : ""
                }`}
              >
                <div className="wb-chapter-num">{parsed.chapterLabel}</div>
                {parsed.chapterTitle && <h1 className="wb-chapter-title">{parsed.chapterTitle}</h1>}
                <div className="wb-chapter-ornament">✦</div>
              </header>
            )}

            {parsed.paragraphs.map((para, idx) => {
              const showDropCap = idx === 0 && !!parsed.chapterLabel && /^[A-Za-z]/.test(para);
              const segIdx = speechSegments.findIndex((s) => s.kind === "para" && s.paraIdx === idx);
              const activeSeg = activeSegmentIdx !== null ? speechSegments[activeSegmentIdx] : null;
              const isSpoken = activeSeg?.kind === "para" && activeSeg.paraIdx === idx;
              return (
                <p
                  key={idx}
                  ref={(el) => {
                    paraRefs.current[idx] = el;
                  }}
                  className={`wb-para ${idx === 0 ? "wb-para-first" : ""} ${isSpoken ? "wb-para-speaking" : ""}`}
                  onClick={(e) => {
                    if (hudVisible && speaking && segIdx !== -1) {
                      e.stopPropagation();
                      speakSegmentAt(segIdx);
                    }
                  }}
                >
                  {showDropCap ? (
                    <>
                      <span className="wb-dropcap">{para.slice(0, 1)}</span>
                      {para.slice(1)}
                    </>
                  ) : (
                    para
                  )}
                </p>
              );
            })}
          </article>
        ) : (
          <div className="wb-canvas-wrap">
            <canvas ref={canvasRef} className="wb-reader-canvas" />
          </div>
        )}
      </div>

      {audioBarOpen && (
        <div className={`wb-audio-bar${audioMinimized ? " wb-audio-minimized" : ""}`} role="group" aria-label="Read Aloud controls">
          <div className="wb-audio-row">
            {audioMinimized ? (
              <span className={`wb-audio-dot${speaking ? " active" : ""}`} aria-hidden="true" />
            ) : (
              <button type="button" className="wb-rbtn" onClick={() => stepParagraph(-1)}
                disabled={speechSegments.length === 0 || (activeSegmentIdx ?? pausedSegmentRef.current ?? 0) <= 0}
                aria-label="Previous paragraph" title="Previous paragraph">⏮</button>
            )}
            <button type="button" className={`wb-rbtn ${speaking ? "active" : ""}`} onClick={toggleSpeech}
              disabled={speechSegments.length === 0}>{speaking ? "⏸ Pause" : "▶ Play"}</button>
            {!audioMinimized && (
              <>
                <button type="button" className="wb-rbtn" onClick={() => stepParagraph(1)}
                  disabled={speechSegments.length === 0} aria-label="Next paragraph" title="Next paragraph">⏭</button>
                <button type="button" className="wb-rbtn" onClick={() => stepSpeechRate(-1)}
                  disabled={speechRate <= SPEECH_RATES[0]} aria-label="Slower" title="Slower">−</button>
                <button type="button" className="wb-rbtn" onClick={() => handleRateChange(1)}
                  title="Reset speed to 1×">{speechRate}×</button>
                <button type="button" className="wb-rbtn" onClick={() => stepSpeechRate(1)}
                  disabled={speechRate >= SPEECH_RATES[SPEECH_RATES.length - 1]} aria-label="Faster" title="Faster">+</button>
                <button type="button" className={`wb-rbtn ${autoScroll ? "active" : ""}`} onClick={toggleAutoScroll}
                  aria-pressed={autoScroll} aria-label="Follow audio" title="Auto-scroll text to follow audio">⇣</button>
                <button type="button" className={`wb-rbtn ${sleepMinutes ? "active" : ""}`}
                  onClick={() => setSleepMinutes(SLEEP_MINUTES[(SLEEP_MINUTES.indexOf(sleepMinutes) + 1) % SLEEP_MINUTES.length])}
                  aria-label={`Sleep timer: ${sleepMinutes ? `${sleepRemaining} minutes left` : "Off"}`}
                  title="Cycle sleep timer: Off, 15m, 30m, 45m, 60m">{sleepMinutes ? `${sleepRemaining}m` : "🌙"}</button>
                {!speaking && <button type="button" className="wb-rbtn" onClick={() => {
                  setShowAudioBar(false);
                  setSleepMinutes(0);
                }} aria-label="Hide audio bar" title="Hide audio bar">×</button>}
              </>
            )}
            <button type="button" className="wb-rbtn" onClick={() => setAudioMinimized((v) => !v)}
              aria-expanded={!audioMinimized} aria-label={audioMinimized ? "Expand audio bar" : "Minimize audio bar"}>
              {audioMinimized ? "▴" : "▾"}
            </button>
          </div>
          {!audioMinimized && (ttsStatus || ttsError) && (
            <div className={`wb-audio-status ${ttsError ? "wb-audio-error" : ""}`} role="status">
              {ttsError || ttsStatus}
            </div>
          )}
        </div>
      )}

      {showVoicePopup && (
        <dialog ref={voiceDialogRef} className="wb-reader-voice-dialog" role="dialog" aria-modal="true" aria-label="Voice"
          onClose={() => setShowVoicePopup(false)}>
          <div className="wb-modal-head">
            <h2 className="wb-modal-title">Voice</h2>
            <button type="button" className="wb-close-circle" aria-label="Close voice picker"
              onClick={() => voiceDialogRef.current?.close()}>×</button>
          </div>
          <ul className="wb-reader-voice-list">
            {CURATED_NEURAL_VOICES.map((voice) => {
              const uri = toNeuralVoiceURI(voice.id);
              const selected = uri === selectedVoiceURI;
              return (
                <li key={voice.id}>
                  <button type="button" className={`wb-rbtn${selected ? " active" : ""}`} aria-pressed={selected}
                    onClick={() => {
                      onSelectVoice(uri);
                      voiceDialogRef.current?.close();
                    }}>
                    <span>{selected && <span aria-hidden="true">✓ </span>}{voice.label}</span>
                    {cachedNeuralVoices.has(voice.id) && <small>Cached</small>}
                  </button>
                </li>
              );
            })}
          </ul>
        </dialog>
      )}

      {!pdfLoading && !pdfError && (
        hudVisible ? (
          <footer className="wb-reader-nav-footer">
            <button type="button" className="wb-rbtn" onClick={() => jumpToPage(page - 1)} disabled={page <= 1}>
              ← Prev
            </button>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                jumpToPage(Number.parseInt(pageInput, 10) || page);
              }}
              style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
            >
              <input
                aria-label="Current page"
                className="wb-page-input"
                type="number"
                min={1}
                max={totalDisplay || 20000}
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value)}
              />
              <span style={{ fontSize: "0.8rem", opacity: 0.7 }}>/ {totalDisplay || "?"} ({pct}%)</span>
            </form>
            <button
              type="button"
              className="wb-rbtn active"
              onClick={() => jumpToPage(page + 1)}
              disabled={totalDisplay > 0 && page >= totalDisplay}
            >
              Next →
            </button>
          </footer>
        ) : (
          <footer className="wb-reader-footer">
            <button type="button" className="wb-reader-footer-trigger" onClick={() => setHudVisible(true)} title="Show reader controls">
              <span>{minsLeft > 0 ? `${minsLeft} min left` : "Finished"}</span>
              <span>Page {page} of {totalDisplay || "?"}</span>
              <span>{pct}%</span>
            </button>
          </footer>
        )
      )}
    </div>
  );
}
