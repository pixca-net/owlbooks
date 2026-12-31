import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import {
  clearAllCachedData,
  deleteCachedBook,
  getCachedPdf,
  loadAllCachedCovers,
  openPdfDocument,
  putCachedCover,
  putCachedPdf,
  renderCoverThumbnail,
} from "./pdf";
import {
  deleteDriveFile,
  downloadDrivePdf,
  DriveAuthError,
  getGoogleClientId,
  listDriveFolderPdfs,
  loadDriveLibrary,
  loadGoogleLoginHint,
  loadLocalLibrary,
  migrateLocalLibrary,
  loadSavedSession,
  pickDrivePdfs,
  saveDriveLibrary,
  saveLocalLibrary,
  signInWithGoogle,
  signOutGoogle,
  silentRefreshGoogleSession,
  subscribeToGoogleSessionRefresh,
  uploadDrivePdf,
  type Book,
  type Bookmark,
  type BookStatus,
  type DriveSession,
  type LibraryData,
  type ReadingSession,
} from "./gdrive";
import { EditorialReader } from "./reader";
import {
  CURATED_NEURAL_VOICES,
  DEFAULT_NEURAL_VOICE_URI,
  downloadNeuralVoice,
  getNeuralVoiceId,
  listCachedNeuralVoices,
  removeCachedNeuralVoice,
  toNeuralVoiceURI,
  VOICE_STORAGE_KEY,
} from "./tts";
import {
  IconBook,
  IconChart,
  IconCloud,
  IconDownload,
  IconHeadphones,
  IconLogOut,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconUpload,
} from "./icons";

type ShelfView = "covers" | "spines";
type InstallEvent = Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> };

const GOAL_STORAGE_KEY = "owlbooks-daily-goal-min";
const LOCAL_MODE_KEY = "owlbooks-local-mode";
const SPINE_PALETTE = [
  "#7a1f24",
  "#1a4d3e",
  "#203354",
  "#6d3a1c",
  "#1b3f66",
  "#263e27",
  "#4c2444",
  "#28221d",
] as const;

function hasLocalProgress(library: LibraryData): boolean {
  return library.books.length > 0 || library.bookmarks.length > 0 || library.sessions.length > 0;
}

function pickBookColor(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return SPINE_PALETTE[h % SPINE_PALETTE.length];
}

function titleFromFileName(fileName: string): string {
  return fileName
    .replace(/\.pdf$/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim() || "Untitled Book";
}

function formatDuration(sec: number): string {
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins >= 60) return `${Math.floor(mins / 60)}h ${mins % 60}m`;
  return `${mins}:${String(rem).padStart(2, "0")}`;
}

function computeStreak(sessions: ReadingSession[]): number {
  const days = new Set(sessions.map((s) => s.date));
  if (!days.size) return 0;
  const cursor = new Date();
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  if (!days.has(iso(cursor))) {
    cursor.setDate(cursor.getDate() - 1);
    if (!days.has(iso(cursor))) return 0;
  }
  let streak = 0;
  while (days.has(iso(cursor))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

function bookPct(book: Book): number {
  if (book.status === "finished") return 100;
  if (!book.totalPages || book.totalPages <= 0) return 0;
  return Math.min(100, Math.round((book.currentPage / book.totalPages) * 100));
}

function BookCover({ book, coverUrl, index }: { book: Book; coverUrl?: string; index: number }) {
  const src = coverUrl || book.coverDataUrl;
  if (src) {
    return <img src={src} alt={book.title} className="wb-cover-img" />;
  }
  return (
    <div
      className="wb-leather-cover"
      style={{ background: `linear-gradient(155deg, ${book.color || pickBookColor(book.id)} 0%, #1b1512 100%)` }}
    >
      <div className="wb-leather-border" />
      <div className="wb-leather-num">Book {index + 1}</div>
      <div className="wb-leather-title">{book.title}</div>
      {book.author && <div className="wb-leather-author">{book.author}</div>}
    </div>
  );
}

function BooksApp() {
  const [session, setSession] = useState<DriveSession | null>(() => loadSavedSession());
  const [signingIn, setSigningIn] = useState(false);
  const [reconnectHint] = useState(() => session || !getGoogleClientId() ? undefined : loadGoogleLoginHint());
  const [reconnecting, setReconnecting] = useState(Boolean(reconnectHint));
  const [folderId, setFolderId] = useState<string | null>(null);
  const [libraryFileId, setLibraryFileId] = useState<string | null>(null);

  const [localLibrary] = useState(() => loadLocalLibrary());
  const [localModeEntered, setLocalModeEntered] = useState(() => {
    if (hasLocalProgress(localLibrary)) return true;
    try { return localStorage.getItem(LOCAL_MODE_KEY) === "1"; } catch { return false; }
  });
  const [books, setBooks] = useState(localLibrary.books);
  const [bookmarks, setBookmarks] = useState(localLibrary.bookmarks);
  const [sessions, setSessions] = useState(localLibrary.sessions);
  const [ignoredDriveIds, setIgnoredDriveIds] = useState<string[]>([]);
  const [covers, setCovers] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [shelfView, setShelfView] = useState<ShelfView>("covers");
  const [selectedSpineId, setSelectedSpineId] = useState<string>("");
  const [trackingBookId, setTrackingBookId] = useState<string | null>(null);
  const [showStatsModal, setShowStatsModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [readerVoiceURI, setReaderVoiceURI] = useState<string>();
  const [defaultVoiceURI, setDefaultVoiceURI] = useState(() => {
    try {
      const saved = localStorage.getItem(VOICE_STORAGE_KEY);
      if (saved && CURATED_NEURAL_VOICES.some((voice) => toNeuralVoiceURI(voice.id) === saved)) return saved;
    } catch {}
    return DEFAULT_NEURAL_VOICE_URI;
  });
  const [showAddToast, setShowAddToast] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dailyGoalMin, setDailyGoalMin] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(GOAL_STORAGE_KEY));
      return [15, 25, 45, 60].includes(saved) ? saved : 15;
    } catch {
      return 15;
    }
  });
  const [uploading, setUploading] = useState<{ label: string; pct: number } | null>(null);
  const [readingId, setReadingId] = useState<string | null>(null);
  const [autoSpeakOnOpen, setAutoSpeakOnOpen] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<InstallEvent | undefined>();
  const [showIosInstall, setShowIosInstall] = useState(false);

  const sessionRef = useRef<DriveSession | null>(session);
  sessionRef.current = session;
  const folderIdRef = useRef<string | null>(folderId);
  folderIdRef.current = folderId;
  const libraryFileIdRef = useRef<string | null>(libraryFileId);
  libraryFileIdRef.current = libraryFileId;
  const libraryRef = useRef<LibraryData>({ version: 1, books, bookmarks, sessions, ignoredDriveIds });
  libraryRef.current = { version: 1, books, bookmarks, sessions, ignoredDriveIds };
  const driveLoadingRef = useRef(false);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const attemptedCoverIdsRef = useRef<Set<string>>(new Set());

  const isStandalone = typeof window !== "undefined" && (
    window.matchMedia("(display-mode: standalone)").matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
  const isIos = typeof navigator !== "undefined" && /iphone|ipad|ipod/i.test(navigator.userAgent);
  const hasClientId = Boolean(getGoogleClientId());

  function clearLocalMode() {
    try { localStorage.removeItem(LOCAL_MODE_KEY); } catch {}
    setLocalModeEntered(false);
  }

  function restoreLocalShelf() {
    const local = loadLocalLibrary();
    const localIds = new Set(local.books.map((book) => book.id));
    sessionRef.current = null;
    folderIdRef.current = null;
    libraryFileIdRef.current = null;
    attemptedCoverIdsRef.current.clear();
    setSession(null);
    setFolderId(null);
    setLibraryFileId(null);
    setReadingId(null);
    setReaderVoiceURI(undefined);
    setTrackingBookId(null);
    applyLibrary(local);
    setCovers({});
    void loadLocalCovers();
    return localIds;
  }

  async function loadLocalCovers() {
    const cached = await loadAllCachedCovers();
    if (sessionRef.current) return;
    const localIds = new Set(libraryRef.current.books.map((book) => book.id));
    setCovers((prev) => ({
      ...Object.fromEntries(Object.entries(cached).filter(([id]) => localIds.has(id))),
      ...prev,
    }));
  }

  function handleDriveError(err: unknown, fallback: string) {
    if (err instanceof DriveAuthError && sessionRef.current) {
      const localIds = restoreLocalShelf();
      void clearAllCachedData(localIds);
    }
    setError(err instanceof Error ? err.message : fallback);
  }

  function applyLibrary(nextData: LibraryData) {
    setBooks(nextData.books);
    setBookmarks(nextData.bookmarks);
    setSessions(nextData.sessions);
    setIgnoredDriveIds(nextData.ignoredDriveIds ?? []);
    libraryRef.current = nextData;
  }

  async function persistLibrary(nextData: LibraryData): Promise<void> {
    if (!sessionRef.current) {
      try {
        saveLocalLibrary(nextData);
      } catch {
        const err = new Error("Could not save your local library. Check available browser storage and try again.");
        setError(err.message);
        throw err;
      }
      applyLibrary(nextData);
      return;
    }
    const account = sessionRef.current.user.email;
    applyLibrary(nextData);

    const task = saveChainRef.current.then(async () => {
      const curSession = sessionRef.current;
      const curFolder = folderIdRef.current;
      if (!curSession || !curFolder || curSession.user.email !== account) throw new DriveAuthError();
      setSyncing(true);
      try {
        const nextFileId = await saveDriveLibrary(
          curSession.accessToken,
          curFolder,
          libraryFileIdRef.current,
          nextData,
        );
        libraryFileIdRef.current = nextFileId;
        setLibraryFileId(nextFileId);
      } finally {
        setSyncing(false);
      }
    });
    saveChainRef.current = task.catch(() => {});
    return task;
  }

  async function loadLibrary(activeSession: DriveSession) {
    if (driveLoadingRef.current) return;
    driveLoadingRef.current = true;
    const connecting = !folderIdRef.current;
    setLoading(true);
    setError("");
    try {
      const [handle, cachedCovers] = await Promise.all([
        loadDriveLibrary(activeSession.accessToken),
        loadAllCachedCovers(),
      ]);
      let migrationCount = 0;
      if (connecting) {
        const merged = await migrateLocalLibrary(handle.data, cachedCovers, {
          uploadBook: async (book) => {
            const bytes = await getCachedPdf(book.id);
            if (!bytes) throw new Error(`The local PDF for "${book.title}" is missing. Replace the PDF and try again.`);
            return uploadDrivePdf(activeSession.accessToken, handle.folderId, book.fileName, bytes, book.id);
          },
          saveLibrary: (data) => saveDriveLibrary(activeSession.accessToken, handle.folderId, handle.libraryFileId, data),
        });
        handle.data = merged.data;
        handle.libraryFileId = merged.libraryFileId ?? handle.libraryFileId;
        migrationCount = merged.bookCount;
      }
      if (sessionRef.current?.user.email !== activeSession.user.email) return;
      if (connecting) clearLocalMode();

      // Auto-detect any PDFs in the OwlBooks/ Drive folder not yet tracked in library.json.
      let booksList = handle.data.books;
      const ignoredSet = new Set(handle.data.ignoredDriveIds ?? []);
      let discoveredCount = 0;
      try {
        const drivePdfs = await listDriveFolderPdfs(activeSession.accessToken, handle.folderId);
        const knownDriveIds = new Set(booksList.map((b) => b.driveFileId));
        const newBooks: Book[] = [];
        for (const pdf of drivePdfs) {
          if (knownDriveIds.has(pdf.id) || ignoredSet.has(pdf.id)) continue;
          const bookId = `book-${crypto.randomUUID().slice(0, 12)}`;
          newBooks.push({
            id: bookId,
            title: titleFromFileName(pdf.name),
            author: "",
            fileName: pdf.name,
            fileSize: pdf.size,
            driveFileId: pdf.id,
            color: pickBookColor(bookId),
            status: "unread",
            currentPage: 0,
            totalPages: 0,
            addedAt: pdf.createdTime ? Date.parse(pdf.createdTime) || Date.now() : Date.now(),
            startedAt: null,
            finishedAt: null,
            lastReadAt: null,
            rating: null,
            notes: "",
          });
        }
        if (newBooks.length > 0) {
          discoveredCount = newBooks.length;
          booksList = [...newBooks, ...booksList];
          const nextData: LibraryData = {
            version: 1,
            books: booksList,
            bookmarks: handle.data.bookmarks,
            sessions: handle.data.sessions,
            ignoredDriveIds: handle.data.ignoredDriveIds ?? [],
          };
          const nextFileId = await saveDriveLibrary(
            activeSession.accessToken,
            handle.folderId,
            handle.libraryFileId,
            nextData,
          );
          handle.libraryFileId = nextFileId;
        }
      } catch {
        // Non-fatal: still show existing library.json if folder scan fails.
      }

      if (sessionRef.current?.user.email !== activeSession.user.email) return;
      folderIdRef.current = handle.folderId;
      libraryFileIdRef.current = handle.libraryFileId;
      setFolderId(handle.folderId);
      setLibraryFileId(handle.libraryFileId);
      applyLibrary({ ...handle.data, books: booksList });

      // Hydrate covers from Google Drive library.json first so PC & phone show covers immediately.
      const mergedCovers: Record<string, string> = { ...cachedCovers };
      for (const b of booksList) {
        if (b.coverDataUrl) mergedCovers[b.id] = b.coverDataUrl;
      }
      setCovers(mergedCovers);

      const missingCovers = booksList.filter((b) => !b.coverDataUrl || b.totalPages === 0);
      if (missingCovers.length > 0) {
        void hydrateBookMetadata(missingCovers);
      }

      if (booksList.length > 0 && !selectedSpineId) {
        setSelectedSpineId(booksList[0].id);
      }
      if (migrationCount > 0) {
        setNotice(`Moved ${migrationCount} ${migrationCount === 1 ? "book" : "books"} and your reading progress to Google Drive`);
      } else if (discoveredCount > 0) {
        setNotice(
          discoveredCount === 1
            ? "Detected 1 new PDF in your OwlBooks folder"
            : `Detected ${discoveredCount} new PDFs in your OwlBooks folder`,
        );
      }
    } catch (err) {
      if (connecting) {
        signOutGoogle(activeSession.accessToken);
        restoreLocalShelf();
        const detail = err instanceof Error ? err.message : "Could not load your Google Drive library.";
        setError(`Could not sync to Google Drive. Your local library is unchanged. ${detail}`);
      } else {
        handleDriveError(err, "Failed to load library from Google Drive");
      }
    } finally {
      driveLoadingRef.current = false;
      setLoading(false);
    }
  }

  useEffect(() => {
    const onInstall = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallEvent);
    };
    window.addEventListener("beforeinstallprompt", onInstall);
    return () => window.removeEventListener("beforeinstallprompt", onInstall);
  }, []);

  useEffect(() => subscribeToGoogleSessionRefresh((next) => {
    sessionRef.current = next;
    setSession(next);
  }), []);

  useEffect(() => {
    if (!reconnectHint) return;
    let cancelled = false;
    void silentRefreshGoogleSession(reconnectHint).finally(() => {
      if (!cancelled) setReconnecting(false);
    });
    return () => { cancelled = true; };
  }, [reconnectHint]);

  useEffect(() => {
    if (!session) return;
    const delay = Math.max(30_000, session.expiresAt - Date.now() - 5 * 60_000);
    const timer = window.setTimeout(() => { void silentRefreshGoogleSession(); }, delay);
    return () => window.clearTimeout(timer);
  }, [session]);

  useEffect(() => { void loadLocalCovers(); }, []);

  const signedIn = session !== null;
  useEffect(() => {
    // Refreshes rotate the token, not the account or the loaded library.
    if (signedIn && sessionRef.current) void loadLibrary(sessionRef.current);
  }, [signedIn]);

  async function handleSignIn() {
    if (signingIn || uploading || sessionRef.current || !hasClientId) return;
    setSigningIn(true);
    setShowSettingsModal(false);
    setError("");
    try {
      const nextSession = await signInWithGoogle("select_account");
      setSession(nextSession);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not sign in with Google");
    } finally {
      setSigningIn(false);
    }
  }

  async function hydrateBookMetadata(targets: Book[]) {
    for (const book of targets) {
      const latest = libraryRef.current.books.find((b) => b.id === book.id);
      if (!latest || (latest.coverDataUrl && latest.totalPages > 0)) continue;
      if (attemptedCoverIdsRef.current.has(book.id)) continue;
      const curSession = sessionRef.current;
      if (!curSession) return;

      attemptedCoverIdsRef.current.add(book.id);
      try {
        let bytes = await getCachedPdf(book.id);
        if (!bytes) {
          bytes = await downloadDrivePdf(curSession.accessToken, latest.driveFileId);
          if (!sessionRef.current || !libraryRef.current.books.some((b) => b.id === book.id)) {
            continue;
          }
          await putCachedPdf(book.id, bytes.slice(0));
        }

        const doc = await openPdfDocument(bytes.slice(0));
        const exactPages = doc.numPages;
        const rendered = await renderCoverThumbnail(doc);
        await doc.destroy().catch(() => {});

        const current = libraryRef.current.books.find((b) => b.id === book.id);
        if (!sessionRef.current || !current) continue;
        if (rendered) {
          await putCachedCover(book.id, rendered);
          setCovers((prev) => ({ ...prev, [book.id]: rendered }));
        }
        const patch: Partial<Pick<Book, "coverDataUrl" | "totalPages">> = {};
        if (rendered && !current.coverDataUrl) patch.coverDataUrl = rendered;
        if (exactPages > 0 && current.totalPages === 0) patch.totalPages = exactPages;
        if (Object.keys(patch).length > 0) {
          await patchBook(book.id, patch);
        }
      } catch {
        // Non-fatal: cover and page count will still backfill when the book is opened.
      }
    }
  }

  async function handleSignOut() {
    signOutGoogle(session?.accessToken);
    const localIds = restoreLocalShelf();
    if (hasLocalProgress(libraryRef.current)) setLocalModeEntered(true);
    else clearLocalMode();
    setShowSettingsModal(false);
    setShowAddToast(false);
    setNotice("");
    setError("");
    await clearAllCachedData(localIds);
  }

  async function pickFromGoogleDrive() {
    const curSession = sessionRef.current;
    if (!curSession) {
      setError("Sign in to Google Drive first");
      return;
    }
    setError("");
    setNotice("");
    try {
      const picked = await pickDrivePdfs(curSession.accessToken, folderIdRef.current);
      if (picked.length === 0 || sessionRef.current?.user.email !== curSession.user.email) return;

      const knownDriveIds = new Set(libraryRef.current.books.map((b) => b.driveFileId));
      const newBooks: Book[] = [];
      let skipped = 0;

      for (const pdf of picked) {
        if (knownDriveIds.has(pdf.id)) {
          skipped += 1;
          continue;
        }
        knownDriveIds.add(pdf.id);
        const bookId = `book-${crypto.randomUUID().slice(0, 12)}`;
        newBooks.push({
          id: bookId,
          title: titleFromFileName(pdf.name),
          author: "",
          fileName: pdf.name,
          fileSize: pdf.size,
          driveFileId: pdf.id,
          color: pickBookColor(bookId),
          status: "unread",
          currentPage: 0,
          totalPages: 0,
          addedAt: Date.now(),
          startedAt: null,
          finishedAt: null,
          lastReadAt: null,
          rating: null,
          notes: "",
        });
      }

      if (newBooks.length > 0) {
        const readdedIds = new Set(newBooks.map((b) => b.driveFileId));
        const nextIgnored = (libraryRef.current.ignoredDriveIds ?? []).filter((id) => !readdedIds.has(id));
        const nextBooks = [...newBooks, ...libraryRef.current.books];
        await persistLibrary({ ...libraryRef.current, books: nextBooks, ignoredDriveIds: nextIgnored });
        if (newBooks[0]) setSelectedSpineId(newBooks[0].id);
        void hydrateBookMetadata(newBooks);
        const skipNote = skipped > 0 ? ` (${skipped} already in library)` : "";
        setNotice(
          newBooks.length === 1
            ? `Linked "${newBooks[0].title}" from Google Drive${skipNote}`
            : `Linked ${newBooks.length} PDFs from Google Drive${skipNote}`,
        );
      } else if (skipped > 0) {
        setNotice(skipped === 1 ? "That PDF is already in your library" : "All selected PDFs are already in your library");
      }
    } catch (err) {
      handleDriveError(err, "Could not open Google Drive Picker (ensure Google Picker API is enabled)");
    }
  }

  async function addPdfBooks(files: FileList | File[]) {
    const curSession = sessionRef.current;
    const curFolder = folderIdRef.current;
    if (signingIn || (curSession && !curFolder)) return;
    const list = Array.from(files).filter(
      (f) => f.name.toLowerCase().endsWith(".pdf") || f.type === "application/pdf",
    );
    if (list.length === 0) {
      setError("Select one or more PDF files");
      return;
    }
    setError("");
    setNotice("");
    let addedCount = 0;
    try {
      const added: Book[] = [];
      for (let i = 0; i < list.length; i++) {
        const file = list[i];
        const bookId = `${curSession ? "book" : "local"}-${crypto.randomUUID()}`;
        setUploading({ label: `${file.name} (${i + 1}/${list.length})`, pct: 20 });
        const buf = await file.arrayBuffer();

        let exactPages = 0;
        let coverDataUrl: string | undefined;
        try {
          setUploading({ label: `Reading ${file.name}…`, pct: 40 });
          const doc = await openPdfDocument(buf.slice(0));
          exactPages = doc.numPages;
          const rendered = await renderCoverThumbnail(doc);
          if (rendered) coverDataUrl = rendered;
          await doc.destroy().catch(() => {});
        } catch {
          // Page count & cover can still sync when opened.
        }

        const driveFileId = curSession && curFolder
          ? await uploadDrivePdf(curSession.accessToken, curFolder, file.name, buf)
          : "";
        setUploading({ label: `Saving ${file.name}…`, pct: 70 });
        await putCachedPdf(bookId, buf, !curSession);
        if (coverDataUrl) {
          await putCachedCover(bookId, coverDataUrl);
          setCovers((prev) => ({ ...prev, [bookId]: coverDataUrl! }));
        }

        const now = Date.now();
        const newBook: Book = {
          id: bookId,
          title: titleFromFileName(file.name),
          author: "",
          fileName: file.name,
          fileSize: file.size,
          driveFileId,
          coverDataUrl,
          color: pickBookColor(bookId),
          status: "unread",
          currentPage: 0,
          totalPages: exactPages,
          addedAt: now,
          startedAt: null,
          finishedAt: null,
          lastReadAt: null,
          rating: null,
          notes: "",
        };
        added.unshift(newBook);
        if (!curSession) {
          try {
            await persistLibrary({ ...libraryRef.current, books: [newBook, ...libraryRef.current.books] });
          } catch (err) {
            await deleteCachedBook(bookId);
            throw err;
          }
        }
        addedCount += 1;
      }

      if (curSession) {
        setUploading({ label: "Saving your reading progress…", pct: 95 });
        if (sessionRef.current?.user.email !== curSession.user.email) throw new DriveAuthError();
        await persistLibrary({ ...libraryRef.current, books: [...added, ...libraryRef.current.books] });
      }
      if (added[0]) setSelectedSpineId(added[0].id);
      setNotice(
        addedCount === 1
          ? `Added "${added[0].title}"${curSession ? " to Google Drive" : " locally"}`
          : `Added ${addedCount} PDFs${curSession ? " to Google Drive" : " locally"}`,
      );
    } catch (err) {
      handleDriveError(err, "Could not add PDF");
    } finally {
      setUploading(null);
    }
  }

  async function replaceBookPdf(bookId: string, file: File) {
    const curSession = sessionRef.current;
    const curFolder = folderIdRef.current;
    const existing = libraryRef.current.books.find((b) => b.id === bookId);
    if (signingIn || (curSession && !curFolder) || !existing) return;
    if (!file.name.toLowerCase().endsWith(".pdf") && file.type !== "application/pdf") {
      setError("Select a PDF file");
      return;
    }
    setUploading({ label: `Uploading ${file.name}…`, pct: 35 });
    setError("");
    setNotice("");
    try {
      const buf = await file.arrayBuffer();
      let exactPages = existing.totalPages;
      let coverDataUrl: string | undefined = existing.coverDataUrl;
      try {
        const doc = await openPdfDocument(buf.slice(0));
        exactPages = doc.numPages;
        const rendered = await renderCoverThumbnail(doc);
        if (rendered) coverDataUrl = rendered;
        await doc.destroy().catch(() => {});
      } catch {}

      setUploading({ label: `Saving ${file.name}…`, pct: 75 });
      const newDriveFileId = curSession && curFolder
        ? await uploadDrivePdf(curSession.accessToken, curFolder, file.name, buf)
        : "";
      const previousLocalPdf = curSession ? null : await getCachedPdf(bookId);
      await putCachedPdf(bookId, buf, !curSession);
      const nextBooks = libraryRef.current.books.map((b) =>
        b.id === bookId
          ? {
              ...b,
              fileName: file.name,
              fileSize: file.size,
              driveFileId: newDriveFileId,
              coverDataUrl,
              totalPages: exactPages,
            }
          : b,
      );
      try {
        if (curSession && sessionRef.current?.user.email !== curSession.user.email) throw new DriveAuthError();
        await persistLibrary({ ...libraryRef.current, books: nextBooks });
      } catch (err) {
        if (previousLocalPdf) await putCachedPdf(bookId, previousLocalPdf, true);
        throw err;
      }
      if (curSession && existing.driveFileId) {
        void deleteDriveFile(curSession.accessToken, existing.driveFileId).catch(() => {});
      }
      if (coverDataUrl) {
        await putCachedCover(bookId, coverDataUrl);
        setCovers((prev) => ({ ...prev, [bookId]: coverDataUrl! }));
      }
      setNotice(`Replaced PDF with ${file.name}`);
    } catch (err) {
      handleDriveError(err, "Could not replace PDF");
    } finally {
      setUploading(null);
    }
  }

  async function patchBook(
    bookId: string,
    patch: Partial<Pick<Book, "title" | "author" | "status" | "currentPage" | "totalPages" | "rating" | "notes" | "coverDataUrl">>,
  ) {
    try {
      const now = Date.now();
      const nextBooks = libraryRef.current.books.map((b) => {
        if (b.id !== bookId) return b;
        const nextCurrent = patch.currentPage !== undefined ? Math.max(0, patch.currentPage) : b.currentPage;
        const nextTotal = patch.totalPages !== undefined ? Math.max(0, patch.totalPages) : b.totalPages;
        let nextStatus: BookStatus = patch.status ?? b.status;
        if (patch.status === undefined && patch.currentPage !== undefined && nextCurrent > 0) {
          if (nextTotal > 0 && nextCurrent >= nextTotal) nextStatus = "finished";
          else if (b.status === "unread") nextStatus = "reading";
        }
        return {
          ...b,
          ...patch,
          currentPage: nextCurrent,
          totalPages: nextTotal,
          status: nextStatus,
          startedAt: b.startedAt ?? (nextStatus !== "unread" ? now : null),
          finishedAt: nextStatus === "finished" ? (b.finishedAt ?? now) : null,
          lastReadAt: patch.currentPage !== undefined ? now : b.lastReadAt,
        };
      });
      await persistLibrary({ ...libraryRef.current, books: nextBooks });
      setError("");
    } catch (err) {
      handleDriveError(err, "Could not save changes");
    }
  }

  async function deleteBook(bookId: string, deleteFromDrive: boolean) {
    const existing = libraryRef.current.books.find((b) => b.id === bookId);
    if (!existing) return;
    try {
      const curSession = sessionRef.current;
      if (deleteFromDrive && curSession && existing.driveFileId) {
        await deleteDriveFile(curSession.accessToken, existing.driveFileId);
        if (sessionRef.current?.user.email !== curSession.user.email) throw new DriveAuthError();
      }
      const prevIgnored = libraryRef.current.ignoredDriveIds ?? [];
      const nextIgnored = !deleteFromDrive && existing.driveFileId
        ? Array.from(new Set([...prevIgnored, existing.driveFileId]))
        : prevIgnored.filter((id) => id !== existing.driveFileId);
      const nextData: LibraryData = {
        version: 1,
        books: libraryRef.current.books.filter((b) => b.id !== bookId),
        bookmarks: libraryRef.current.bookmarks.filter((bm) => bm.bookId !== bookId),
        sessions: libraryRef.current.sessions.filter((s) => s.bookId !== bookId),
        ignoredDriveIds: nextIgnored,
      };
      await persistLibrary(nextData);
      await deleteCachedBook(bookId);
      setCovers((prev) => {
        const next = { ...prev };
        delete next[bookId];
        return next;
      });
      if (trackingBookId === bookId) setTrackingBookId(null);
      if (readingId === bookId) setReadingId(null);
      setNotice(
        deleteFromDrive
          ? `Deleted "${existing.title}" from library and Google Drive`
          : `Removed "${existing.title}" from library${curSession ? " (PDF kept in Google Drive)" : ""}`,
      );
    } catch (err) {
      handleDriveError(err, "Could not remove book");
    }
  }

  async function loadPdfBytesForReader(book: Book): Promise<ArrayBuffer> {
    const cached = await getCachedPdf(book.id);
    if (cached) return cached;
    const curSession = sessionRef.current;
    if (!curSession) throw new Error("This PDF is not available in local storage. Replace the PDF to read it again.");
    if (!book.driveFileId) throw new Error("No Google Drive PDF linked to this book.");
    const bytes = await downloadDrivePdf(curSession.accessToken, book.driveFileId);
    if (sessionRef.current === curSession) await putCachedPdf(book.id, bytes.slice(0));
    return bytes;
  }

  async function addBookmark(bookId: string, page: number, label: string) {
    const bm: Bookmark = {
      id: `bm-${crypto.randomUUID().slice(0, 10)}`,
      bookId,
      page,
      label: label.trim() || `Page ${page}`,
      createdAt: Date.now(),
    };
    const nextBookmarks = [...libraryRef.current.bookmarks, bm].sort((a, b) => a.page - b.page);
    await persistLibrary({ ...libraryRef.current, bookmarks: nextBookmarks });
  }

  async function deleteBookmark(id: string) {
    const nextBookmarks = libraryRef.current.bookmarks.filter((b) => b.id !== id);
    await persistLibrary({ ...libraryRef.current, bookmarks: nextBookmarks });
  }

  async function logSession(bookId: string, startPage: number, endPage: number, durationSec: number) {
    const end = Math.max(startPage, endPage);
    const entry: ReadingSession = {
      id: `sess-${crypto.randomUUID().slice(0, 10)}`,
      bookId,
      date: new Date().toISOString().slice(0, 10),
      startPage,
      endPage: end,
      pagesRead: Math.max(0, end - startPage),
      durationSec,
      createdAt: Date.now(),
    };
    const nextSessions = [entry, ...libraryRef.current.sessions].slice(0, 300);
    await persistLibrary({ ...libraryRef.current, sessions: nextSessions });
  }

  async function deleteSession(id: string) {
    const nextSessions = libraryRef.current.sessions.filter((s) => s.id !== id);
    await persistLibrary({ ...libraryRef.current, sessions: nextSessions });
  }

  const stats = useMemo(() => {
    const finished = books.filter((b) => b.status === "finished").length;
    const totalPages = books.reduce((s, b) => s + (b.totalPages || 0), 0);
    const pagesRead = books.reduce((s, b) => s + (b.status === "finished" ? (b.totalPages || b.currentPage) : b.currentPage), 0);
    const overallPct = totalPages > 0 ? Math.min(100, Math.round((pagesRead / totalPages) * 100)) : 0;
    const totalSec = sessions.reduce((s, x) => s + x.durationSec, 0);
    const today = new Date().toISOString().slice(0, 10);
    const todayMin = Math.round(sessions.filter((s) => s.date === today).reduce((sum, s) => sum + s.durationSec, 0) / 60);
    return { finished, totalPages, pagesRead, overallPct, totalSec, todayMin, streak: computeStreak(sessions) };
  }, [books, sessions]);

  const activeBook = useMemo(() => {
    const inProgress = books
      .filter((b) => b.status === "reading")
      .sort((a, b) => (b.lastReadAt || 0) - (a.lastReadAt || 0));
    if (inProgress[0]) return inProgress[0];
    return books.find((b) => b.status === "unread") || books[0] || null;
  }, [books]);

  const selectedBook = books.find((b) => b.id === selectedSpineId) || books[0] || null;
  const readingBook = books.find((b) => b.id === readingId) || null;
  const trackingBook = books.find((b) => b.id === trackingBookId) || null;
  const bookTitleMap = useMemo(() => new Map(books.map((b) => [b.id, b.title])), [books]);

  if ((reconnecting && !session) || (session && !folderId)) {
    return <main className="wb-auth-wrap"><p role="status">{session ? "Syncing your books and progress…" : "Connecting to Google Drive…"}</p></main>;
  }

  const signInDisabled = !hasClientId || signingIn || !!uploading;
  const signInTitle = hasClientId ? "Link Google Drive to back up your PDFs and sync your reading progress" : "Google Drive sign-in is not configured";
  const signInButton = (label: string) => (
    <button type="button" className="wb-pill-btn" disabled={signInDisabled} title={signInTitle} onClick={() => void handleSignIn()}>
      <IconCloud size={15} />
      <span>{signingIn ? "Connecting…" : label}</span>
    </button>
  );

  const homeLinks = (
    <footer style={{ display: "flex", justifyContent: "center", gap: 16, marginTop: 20, color: "var(--muted)", fontSize: "0.85rem" }}>
      <a href="/privacy.html" style={{ color: "inherit" }}>Privacy Policy</a>
      <a href="https://github.com/pixca-net/owlbooks" target="_blank" rel="noopener noreferrer" style={{ color: "inherit" }}>GitHub</a>
    </footer>
  );

  if (!session && !localModeEntered) {
    return (
      <main className="wb-auth-wrap">
        <section className="wb-auth-card" aria-labelledby="landing-title">
          <img src="/icon.svg" alt="" className="wb-auth-icon" />
          <h1 id="landing-title" className="wb-brand-title">OwlBooks</h1>
          <p className="wb-auth-sub">Read PDFs and listen with on-device voices, saved in this browser or synced to your Google Drive.</p>
          <ul className="wb-auth-features">
            <li>Book text and PDF view: Clean reading layout that strips repeated headers and page numbers.</li>
            <li>On-device Read Aloud: Neural voices run in your browser with auto-scroll and a floating player.</li>
            <li>Local or Google Drive: Keep books and reading progress in this browser, or link Google Drive to sync them in your own OwlBooks folder.</li>
          </ul>
          {error && <p className="wb-banner wb-banner-error" role="alert">{error}</p>}
          <div style={{ display: "grid", justifyItems: "center", gap: 12 }}>
            <button type="button" className="wb-cta" disabled={!hasClientId || signingIn} title={signInTitle} onClick={() => void handleSignIn()}>
              <IconCloud size={16} />
              <span>{signingIn ? "Connecting…" : "Link Google Drive"}</span>
            </button>
            <button type="button" className="wb-pill-btn" onClick={() => {
              try { localStorage.setItem(LOCAL_MODE_KEY, "1"); } catch {}
              setLocalModeEntered(true);
            }}>
              Use on this device
            </button>
          </div>
          {homeLinks}
        </section>
      </main>
    );
  }

  const settingsModal = showSettingsModal && (
    <div className="wb-backdrop" onClick={() => setShowSettingsModal(false)}>
      <div className="wb-modal" role="dialog" aria-modal="true" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
        <div className="wb-modal-head">
          <h2 className="wb-modal-title">Settings</h2>
          <button type="button" className="wb-close-circle" onClick={() => setShowSettingsModal(false)} aria-label="Close">×</button>
        </div>

        <div className="wb-settings-row">
          {session ? (
            <>
              <span className="wb-settings-email" title={session.user.email}>{session.user.email}</span>
              <button type="button" className="wb-pill-btn" onClick={() => void handleSignOut()}>
                <IconLogOut size={15} />
                <span>Sign out</span>
              </button>
            </>
          ) : (
            <>
              <span>Saved on this device</span>
              {signInButton("Link Google Drive")}
            </>
          )}
        </div>

        <DefaultVoiceSettings value={defaultVoiceURI} onChange={(uri) => {
          setDefaultVoiceURI(uri);
          try { localStorage.setItem(VOICE_STORAGE_KEY, uri); } catch {}
        }} />

        <div className="wb-settings-actions">
          <button
            type="button"
            className="wb-pill-btn wb-tabular"
            onClick={() => {
              setShowSettingsModal(false);
              setShowStatsModal(true);
            }}
          >
            <IconChart size={15} />
            <span>Stats · {stats.streak}d</span>
          </button>
          {session && (
            <button
              type="button"
              className="wb-pill-btn"
              disabled={loading || syncing}
              onClick={() => {
                setShowSettingsModal(false);
                void loadLibrary(session);
              }}
            >
              <IconRefresh size={15} />
              <span>{syncing || loading ? "Syncing…" : "Sync"}</span>
            </button>
          )}
          <button
            type="button"
            className="wb-pill-btn"
            disabled={isStandalone}
            onClick={async () => {
              if (installPrompt) {
                await installPrompt.prompt();
                await installPrompt.userChoice;
                setInstallPrompt(undefined);
                setShowSettingsModal(false);
              } else if (isIos) {
                setShowIosInstall(true);
                setShowSettingsModal(false);
              } else {
                setNotice("Use your browser menu to install OwlBooks to your device");
                setShowSettingsModal(false);
              }
            }}
          >
            <IconDownload size={15} />
            <span>{isStandalone ? "Installed" : "Install App"}</span>
          </button>
        </div>
      </div>
    </div>
  );

  if (readingBook) {
    return (
      <EditorialReader
        book={readingBook}
        bookmarks={bookmarks.filter((bm) => bm.bookId === readingBook.id)}
        autoSpeak={autoSpeakOnOpen}
        selectedVoiceURI={readerVoiceURI ?? defaultVoiceURI}
        onSelectVoice={setReaderVoiceURI}
        onLoadPdf={() => loadPdfBytesForReader(readingBook)}
        onClose={() => {
          setReadingId(null);
          setReaderVoiceURI(undefined);
          setAutoSpeakOnOpen(false);
        }}
        onSavePage={(page) => patchBook(readingBook.id, { currentPage: page })}
        onSyncTotalPages={(totalPages) => patchBook(readingBook.id, { totalPages })}
        onCoverExtracted={(url) => {
          setCovers((prev) => ({ ...prev, [readingBook.id]: url }));
          if (!readingBook.coverDataUrl) {
            void patchBook(readingBook.id, { coverDataUrl: url });
          }
        }}
        onAddBookmark={(page, label) => addBookmark(readingBook.id, page, label)}
        onDeleteBookmark={deleteBookmark}
        onLogSession={(startPage, endPage, durationSec) => logSession(readingBook.id, startPage, endPage, durationSec)}
      />
    );
  }

  return (
    <div className="wb-app">
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf,.pdf"
        multiple
        className="wb-hidden-input"
        disabled={!!uploading}
        onChange={(e) => {
          const picked = e.target.files;
          if (picked && picked.length > 0) void addPdfBooks(picked);
          e.target.value = "";
        }}
      />

      <header className="wb-header">
        <div className="wb-brand-row">
          <img src="/icon.svg" alt="" className="wb-brand-icon" />
          <h1 className="wb-brand-title">OwlBooks</h1>
        </div>
        <div className="wb-top-pills">
          {!session && signInButton("Link Google")}
          <button
            type="button"
            className="wb-pill-btn wb-pill-btn-crimson"
            disabled={!!uploading}
            aria-expanded={showAddToast}
            onClick={() => setShowAddToast((v) => !v)}
          >
            <IconPlus size={15} />
            <span>{uploading ? `${uploading.pct}%` : "Add books"}</span>
          </button>
          <button
            type="button"
            className="wb-pill-btn"
            onClick={() => {
              setShowAddToast(false);
              setShowSettingsModal(true);
            }}
          >
            <IconSettings size={15} />
            <span>Settings</span>
          </button>
        </div>
      </header>

      {showIosInstall && (
        <div className="wb-banner">
          <span>In Safari, tap <strong>Share</strong> → <strong>Add to Home Screen</strong> to install OwlBooks.</span>
          <button type="button" className="wb-badge" onClick={() => setShowIosInstall(false)}>Dismiss</button>
        </div>
      )}
      {uploading && (
        <div className="wb-banner">
          <span className="wb-tabular">{uploading.label} ({uploading.pct}%)</span>
        </div>
      )}
      {error && (
        <div className="wb-banner wb-banner-error" role="alert">
          <span>{error}</span>
          <button type="button" className="wb-badge" onClick={() => setError("")}>Dismiss</button>
        </div>
      )}
      {notice && (
        <div className="wb-banner" role="status">
          <span>{notice}</span>
          <button type="button" className="wb-badge" onClick={() => setNotice("")}>Dismiss</button>
        </div>
      )}

      {activeBook && (
        <section className="wb-hero" aria-label="Continue reading">
          <div className="wb-hero-top">
            <div className="wb-hero-cover">
              <BookCover book={activeBook} coverUrl={covers[activeBook.id]} index={Math.max(0, books.indexOf(activeBook))} />
            </div>
            <div className="wb-hero-info">
              <div className="wb-kicker">Continue reading</div>
              <h2 className="wb-hero-title">{activeBook.title}</h2>
              <div className="wb-hero-meta wb-tabular">
                {activeBook.currentPage > 0
                  ? `Page ${activeBook.currentPage} of ${activeBook.totalPages || "?"}`
                  : activeBook.author || activeBook.fileName}
              </div>
              <div className="wb-progress-track">
                <div className="wb-progress-fill" style={{ width: `${bookPct(activeBook)}%` }} />
              </div>
              <div className="wb-hero-stats wb-tabular">
                <strong>{bookPct(activeBook)}% complete</strong>
                <span>{activeBook.totalPages ? `${activeBook.totalPages} pages` : session ? "Google Drive PDF" : "Local PDF"}</span>
              </div>
            </div>
          </div>

          <div className="wb-hero-cta-row">
            <button
              type="button"
              className="wb-cta"
              onClick={() => {
                setAutoSpeakOnOpen(false);
                setReadingId(activeBook.id);
              }}
            >
              <IconBook size={16} />
              <span>{activeBook.currentPage > 0 ? "Continue reading" : "Start reading"}</span>
            </button>
            <button
              type="button"
              className="wb-cta wb-cta-audio"
              onClick={() => {
                setAutoSpeakOnOpen(true);
                setReadingId(activeBook.id);
              }}
              title="Open and start Read Aloud"
            >
              <IconHeadphones size={16} />
              <span>Read aloud</span>
            </button>
          </div>
        </section>
      )}

      {books.length > 0 && (
        <section className="wb-journey" aria-label="Library progress">
          <div className="wb-kicker wb-tabular">Library progress · {stats.finished} of {books.length} finished</div>
          <div className="wb-journey-row wb-tabular">
            <span>
              {stats.overallPct}% · {stats.pagesRead.toLocaleString()} pages read ·{" "}
              <button type="button" className="wb-link-btn" onClick={() => setShowStatsModal(true)}>
                View Stats →
              </button>
            </span>
          </div>
          <div
            className="wb-segments"
            style={{ gridTemplateColumns: `repeat(${Math.min(12, Math.max(1, books.length))}, 1fr)` }}
          >
            {books.slice(0, 12).map((b) => {
              const p = bookPct(b);
              return (
                <div key={b.id} className="wb-seg" title={`${b.title}: ${p}%`}>
                  <div className={`wb-seg-fill ${b.status === "finished" ? "wb-seg-fill-done" : ""}`} style={{ width: `${p}%` }} />
                </div>
              );
            })}
          </div>
        </section>
      )}

      <div className="wb-section-head">
        <h2 className="wb-section-title wb-tabular">Your library ({books.length})</h2>
        {books.length > 0 && (
          <div className="wb-toggle" role="tablist" aria-label="Shelf layout">
            <button
              type="button"
              role="tab"
              aria-selected={shelfView === "covers"}
              className={`wb-toggle-btn ${shelfView === "covers" ? "active" : ""}`}
              onClick={() => setShelfView("covers")}
            >
              Covers
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={shelfView === "spines"}
              className={`wb-toggle-btn ${shelfView === "spines" ? "active" : ""}`}
              onClick={() => setShelfView("spines")}
            >
              Spines
            </button>
          </div>
        )}
      </div>

      {loading ? (
        <p style={{ color: "var(--muted)", fontFamily: "var(--serif)" }}>Loading your Google Drive library…</p>
      ) : books.length === 0 ? (
        <section className="wb-empty-shelf" aria-label="Empty library">
          <h3>Your shelf is empty</h3>
          <p>{session
            ? "Add a PDF to start reading or listening. Your books and reading progress sync to the OwlBooks folder in your Google Drive."
            : "Add a PDF to read or listen right here. Your books and reading progress stay in this browser, or link Google Drive anytime to sync across devices."}</p>
          <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", alignItems: "center", gap: 12 }}>
            <button
              type="button"
              className="wb-cta"
              style={{ width: "auto", padding: "12px 24px" }}
              disabled={!!uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              <IconPlus size={16} />
              <span>{uploading ? `Uploading ${uploading.pct}%…` : "Add a PDF"}</span>
            </button>
            {!session && hasClientId && signInButton("Link Google Drive")}
          </div>
        </section>
      ) : shelfView === "covers" ? (
        <section className="wb-covers-grid" aria-label="Book covers">
          {books.map((book, idx) => {
            const pct = bookPct(book);
            return (
              <article key={book.id} className="wb-cover-card">
                <button
                  type="button"
                  className="wb-cover-frame"
                  onClick={() => {
                    setAutoSpeakOnOpen(false);
                    setReadingId(book.id);
                  }}
                >
                  <BookCover book={book} coverUrl={covers[book.id]} index={idx} />
                </button>
                <div>
                  <div className="wb-cover-kicker wb-tabular">
                    {book.totalPages ? `${book.totalPages} pages` : "PDF"}{book.author ? ` · ${book.author}` : ""}
                  </div>
                  <h3 className="wb-cover-title">{book.title}</h3>
                </div>
                <div className="wb-cover-foot wb-tabular">
                  <span>{book.status === "reading" ? `${pct}% · p.${book.currentPage}` : book.status}</span>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className="wb-badge wb-badge-offline"
                      onClick={() => {
                        setAutoSpeakOnOpen(false);
                        setReadingId(book.id);
                      }}
                    >
                      {book.driveFileId ? "Drive" : "Local"}
                    </button>
                    <button type="button" className="wb-badge" onClick={() => setTrackingBookId(book.id)} aria-label={`Edit ${book.title}`}>
                      •••
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </section>
      ) : (
        <>
          <section className="wb-shelf-card" aria-label="Book spines shelf">
            <div
              className="wb-spines-row"
              style={{ gridTemplateColumns: `repeat(${Math.min(10, Math.max(1, books.length))}, minmax(0, 1fr))` }}
            >
              {books.map((book, idx) => {
                const isSelected = selectedBook?.id === book.id;
                const heightPct = 86 + ((idx * 5) % 13);
                return (
                  <button
                    key={book.id}
                    type="button"
                    className={`wb-spine ${isSelected ? "selected" : ""}`}
                    style={{
                      background: book.color || pickBookColor(book.id),
                      height: `${heightPct}%`,
                    }}
                    onClick={() => setSelectedSpineId(book.id)}
                    aria-pressed={isSelected}
                  >
                    <span className="wb-spine-band" />
                    <span className="wb-spine-roman">{idx + 1}</span>
                    <span className="wb-spine-title">{book.title}</span>
                    <span className="wb-spine-band" />
                  </button>
                );
              })}
            </div>
            <div className="wb-wood-ledge" />
          </section>

          {selectedBook && (
            <section className="wb-selected-card" aria-label="Selected book">
              <div className="wb-hero-top">
                <div className="wb-hero-cover">
                  <BookCover book={selectedBook} coverUrl={covers[selectedBook.id]} index={Math.max(0, books.indexOf(selectedBook))} />
                </div>
                <div className="wb-hero-info">
                  <div className="wb-kicker wb-tabular">
                    {selectedBook.totalPages ? `${selectedBook.totalPages} pages` : session ? "Google Drive PDF" : "Local PDF"} · {bookPct(selectedBook)}%
                  </div>
                  <h3 className="wb-hero-title" style={{ textTransform: "none", fontSize: "1.18rem" }}>
                    {selectedBook.title}
                  </h3>
                  <p className="wb-selected-synopsis">
                    {selectedBook.notes || selectedBook.author || selectedBook.fileName}
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="wb-cta"
                onClick={() => {
                  setAutoSpeakOnOpen(false);
                  setReadingId(selectedBook.id);
                }}
              >
                <IconBook size={16} />
                <span>Open book {selectedBook.currentPage > 0 ? `(p. ${selectedBook.currentPage})` : ""}</span>
              </button>
              <div className="wb-action-row">
                <button type="button" className="wb-pill-btn" onClick={() => setTrackingBookId(selectedBook.id)}>
                  Edit &amp; notes
                </button>
                <button
                  type="button"
                  className="wb-pill-btn"
                  onClick={() => {
                    setAutoSpeakOnOpen(true);
                    setReadingId(selectedBook.id);
                  }}
                >
                  <IconHeadphones size={15} />
                  <span>Read aloud</span>
                </button>
              </div>
            </section>
          )}
        </>
      )}

      {homeLinks}

      {showAddToast && (
        <>
          <div className="wb-toast-backdrop" onClick={() => setShowAddToast(false)} />
          <div className="wb-add-toast" role="dialog" aria-label="Add books">
            <div className="wb-add-toast-head">
              <span className="wb-add-toast-title">Add books</span>
              <button
                type="button"
                className="wb-close-circle"
                onClick={() => setShowAddToast(false)}
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <div className="wb-add-toast-actions">
              <button
                type="button"
                className="wb-pill-btn wb-pill-btn-crimson"
                disabled={!!uploading}
                onClick={() => {
                  setShowAddToast(false);
                  fileInputRef.current?.click();
                }}
              >
                <IconUpload size={15} />
                <span>Upload PDF</span>
              </button>
              <button
                type="button"
                className="wb-pill-btn"
                disabled={session ? !!uploading : signInDisabled}
                title={session ? undefined : signInTitle}
                onClick={() => {
                  setShowAddToast(false);
                  if (session) void pickFromGoogleDrive();
                  else void handleSignIn();
                }}
              >
                <IconCloud size={15} />
                <span>{session ? "Pick from Drive" : "Link Google Drive"}</span>
              </button>
            </div>
          </div>
        </>
      )}

      {settingsModal}

      {showStatsModal && (
        <div className="wb-backdrop" onClick={() => setShowStatsModal(false)}>
          <div className="wb-modal" role="dialog" aria-modal="true" aria-label="Reading stats and journal" onClick={(e) => e.stopPropagation()}>
            <div className="wb-modal-head">
              <h2 className="wb-modal-title">Reading stats &amp; journal</h2>
              <button type="button" className="wb-close-circle" onClick={() => setShowStatsModal(false)} aria-label="Close">×</button>
            </div>

            <div className="wb-stats-grid wb-tabular">
              <div className="wb-stat-tile">
                <div className="wb-stat-num">{stats.finished} / {books.length}</div>
                <div className="wb-stat-lbl">Books finished</div>
              </div>
              <div className="wb-stat-tile">
                <div className="wb-stat-num">{stats.pagesRead.toLocaleString()}</div>
                <div className="wb-stat-lbl">Pages read of {stats.totalPages.toLocaleString()}</div>
              </div>
              <div className="wb-stat-tile">
                <div className="wb-stat-num">{stats.streak}d</div>
                <div className="wb-stat-lbl">Reading streak</div>
              </div>
              <div className="wb-stat-tile">
                <div className="wb-stat-num">{formatDuration(stats.totalSec)}</div>
                <div className="wb-stat-lbl">Time logged</div>
              </div>
            </div>

            <div className="wb-goal-card">
              <div className="wb-goal-head wb-tabular">
                <span>Daily reading goal</span>
                <strong style={{ color: "var(--crimson)" }}>{stats.todayMin} / {dailyGoalMin} min today</strong>
              </div>
              <div className="wb-progress-track" style={{ height: 6 }}>
                <div className="wb-progress-fill" style={{ width: `${Math.min(100, Math.round((stats.todayMin / dailyGoalMin) * 100))}%` }} />
              </div>
              <div className="wb-goal-pills">
                {[15, 25, 45, 60].map((mins) => (
                  <button
                    key={mins}
                    type="button"
                    className={`wb-goal-pill ${dailyGoalMin === mins ? "active" : ""}`}
                    onClick={() => {
                      setDailyGoalMin(mins);
                      try { localStorage.setItem(GOAL_STORAGE_KEY, String(mins)); } catch { /* ignore */ }
                    }}
                  >
                    {mins}m
                  </button>
                ))}
              </div>
            </div>

            <div className="wb-journal-list wb-tabular">
              <div className="wb-kicker" style={{ marginBottom: 4 }}>Progress by book</div>
              {books.map((b, idx) => (
                <div key={b.id} className="wb-journal-row">
                  <span>{idx + 1}. {b.title}</span>
                  <strong>{bookPct(b)}%</strong>
                </div>
              ))}
            </div>

            {sessions.length > 0 && (
              <div className="wb-journal-list wb-tabular" style={{ marginTop: 16 }}>
                <div className="wb-kicker" style={{ marginBottom: 4 }}>Reading log</div>
                {sessions.slice(0, 12).map((s) => (
                  <div key={s.id} className="wb-journal-row">
                    <span>
                      <strong>{bookTitleMap.get(s.bookId) || s.bookId}</strong> · p.{s.startPage}–{s.endPage} ({s.date})
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      {formatDuration(s.durationSec)}
                      <button type="button" className="wb-badge" onClick={() => void deleteSession(s.id)} aria-label="Delete session">×</button>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {trackingBook && (
        <TrackBookModal
          book={trackingBook}
          isDriveBook={Boolean(session && trackingBook.driveFileId)}
          bookmarks={bookmarks.filter((bm) => bm.bookId === trackingBook.id)}
          uploadingPct={uploading ? uploading.pct : null}
          onClose={() => setTrackingBookId(null)}
          onSave={(patch) => patchBook(trackingBook.id, patch)}
          onReplacePdf={(file) => replaceBookPdf(trackingBook.id, file)}
          onDeleteBook={(deleteFromDrive) => deleteBook(trackingBook.id, deleteFromDrive)}
          onDeleteBookmark={deleteBookmark}
          onOpenReader={() => {
            setTrackingBookId(null);
            setAutoSpeakOnOpen(false);
            setReadingId(trackingBook.id);
          }}
        />
      )}
    </div>
  );
}

function DefaultVoiceSettings({ value, onChange }: { value: string; onChange(uri: string): void }) {
  const [cached, setCached] = useState<Set<string>>(() => new Set());
  const [operation, setOperation] = useState<"downloading" | "removing" | null>(null);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  const id = getNeuralVoiceId(value);
  const isCached = cached.has(id);

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    void listCachedNeuralVoices().then((voices) => { if (!cancelled) setCached(voices); });
    return () => { mounted.current = false; cancelled = true; };
  }, []);

  async function updateCache() {
    setError("");
    setProgress(0);
    setOperation(isCached ? "removing" : "downloading");
    try {
      if (isCached) await removeCachedNeuralVoice(id);
      else await downloadNeuralVoice(id, (pct) => { if (mounted.current) setProgress(pct); });
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : "Could not update the voice cache.");
    } finally {
      if (mounted.current) {
        const voices = await listCachedNeuralVoices();
        if (mounted.current) {
          setCached(voices);
          setOperation(null);
        }
      }
    }
  }

  return (
    <div className="wb-default-voice">
      <label className="wb-field">
        Default Read Aloud voice
        <select value={value} disabled={operation !== null} onChange={(e) => { setError(""); onChange(e.target.value); }}>
          {CURATED_NEURAL_VOICES.map((voice) => (
            <option key={voice.id} value={toNeuralVoiceURI(voice.id)}>
              {voice.label}{cached.has(voice.id) ? " ✓ Cached" : ""}
            </option>
          ))}
        </select>
      </label>
      <div className="wb-voice-cache-row">
        {isCached && <span role="status">✓ Cached for offline use</span>}
        <button type="button" className="wb-pill-btn" disabled={operation !== null} onClick={() => void updateCache()}>
          {operation === "downloading" ? `Downloading ${progress}%…` : operation === "removing" ? "Removing…" : isCached ? "Remove cache" : "Download voice"}
        </button>
      </div>
      {error && <p className="wb-voice-cache-error" role="alert">{error}</p>}
    </div>
  );
}

function TrackBookModal({
  book,
  isDriveBook,
  bookmarks,
  uploadingPct,
  onClose,
  onSave,
  onReplacePdf,
  onDeleteBook,
  onDeleteBookmark,
  onOpenReader,
}: {
  book: Book;
  isDriveBook: boolean;
  bookmarks: Bookmark[];
  uploadingPct: number | null;
  onClose(): void;
  onSave(patch: Partial<Pick<Book, "title" | "author" | "status" | "currentPage" | "totalPages" | "rating" | "notes">>): Promise<void>;
  onReplacePdf(file: File): Promise<void>;
  onDeleteBook(deleteFromDrive: boolean): Promise<void>;
  onDeleteBookmark(id: string): Promise<void>;
  onOpenReader(): void;
}) {
  const [title, setTitle] = useState(book.title);
  const [author, setAuthor] = useState(book.author);
  const [status, setStatus] = useState<BookStatus>(book.status);
  const [currentPage, setCurrentPage] = useState(String(book.currentPage));
  const [totalPages, setTotalPages] = useState(String(book.totalPages));
  const [rating, setRating] = useState<number | null>(book.rating);
  const [notes, setNotes] = useState(book.notes);
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteFromDrive, setDeleteFromDrive] = useState(false);
  const [deleting, setDeleting] = useState(false);

  return (
    <div className="wb-backdrop" onClick={onClose}>
      <div className="wb-modal" role="dialog" aria-modal="true" aria-label={book.title} onClick={(e) => e.stopPropagation()}>
        <div className="wb-modal-head">
          <h2 className="wb-modal-title">{book.title}</h2>
          <button type="button" className="wb-close-circle" onClick={onClose} aria-label="Close">×</button>
        </div>

        <div className="wb-field-row">
          <label className="wb-field">
            Title
            <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className="wb-field">
            Author
            <input type="text" value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="Optional" />
          </label>
        </div>

        <div className="wb-field-row">
          <label className="wb-field">
            Status
            <select value={status} onChange={(e) => setStatus(e.target.value as BookStatus)}>
              <option value="unread">Unread</option>
              <option value="reading">Reading</option>
              <option value="finished">Finished</option>
            </select>
          </label>
          <div className="wb-field">
            Rating
            <div className="wb-stars">
              {[1, 2, 3, 4, 5].map((star) => (
                <button
                  key={star}
                  type="button"
                  className={`wb-star ${(rating || 0) >= star ? "active" : ""}`}
                  onClick={() => setRating(rating === star ? null : star)}
                >
                  ★
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="wb-field-row">
          <label className="wb-field">
            Current page
            <input type="number" min={0} max={20000} value={currentPage} onChange={(e) => setCurrentPage(e.target.value)} />
          </label>
          <label className="wb-field">
            Total pages
            <input type="number" min={0} max={20000} value={totalPages} onChange={(e) => setTotalPages(e.target.value)} />
          </label>
        </div>

        <label className="wb-field">
          Reading notes
          <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Quotes or chapter notes" />
        </label>

        {bookmarks.length > 0 && (
          <div style={{ marginBottom: 12 }}>
            <div className="wb-kicker" style={{ marginBottom: 8 }}>Bookmarks</div>
            {bookmarks.map((bm) => (
              <div key={bm.id} className="wb-bookmark-item">
                <span className="wb-tabular"><strong>p. {bm.page}</strong> — {bm.label}</span>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className="wb-badge"
                    onClick={async () => {
                      await onSave({ currentPage: bm.page });
                      onOpenReader();
                    }}
                  >
                    Open
                  </button>
                  <button type="button" className="wb-badge" onClick={() => void onDeleteBookmark(bm.id)}>×</button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="wb-action-row">
          <button
            type="button"
            className="wb-pill-btn wb-pill-btn-crimson"
            disabled={saving}
            onClick={async () => {
              setSaving(true);
              try {
                await onSave({
                  title: title.trim() || book.title,
                  author: author.trim(),
                  status,
                  currentPage: Math.max(0, Number.parseInt(currentPage, 10) || 0),
                  totalPages: Math.max(0, Number.parseInt(totalPages, 10) || 0),
                  rating,
                  notes,
                });
                onClose();
              } finally {
                setSaving(false);
              }
            }}
          >
            {saving ? "Saving…" : "Save changes"}
          </button>
          <label className="wb-pill-btn">
            {uploadingPct !== null ? `Uploading ${uploadingPct}%…` : "Replace PDF"}
            <input
              type="file"
              accept="application/pdf,.pdf"
              className="wb-hidden-input"
              disabled={uploadingPct !== null}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void onReplacePdf(file);
              }}
            />
          </label>
          <button
            type="button"
            className="wb-pill-btn"
            style={{ color: "var(--crimson)" }}
            onClick={() => setConfirmingDelete((v) => !v)}
          >
            Remove book
          </button>
        </div>

        {confirmingDelete && (
          <div className="wb-confirm-box" role="alert">
            <div>
              Remove <strong>{book.title}</strong> from your OwlBooks library?
              {isDriveBook ? <> You can re-add it later via <strong>Pick from Drive</strong>.</> : " The local PDF and reading history will be removed from this browser."}
            </div>
            {isDriveBook && <label className="wb-confirm-check">
              <input
                type="checkbox"
                checked={deleteFromDrive}
                onChange={(e) => setDeleteFromDrive(e.target.checked)}
              />
              <span>Also permanently delete the PDF file from Google Drive</span>
            </label>}
            <div className="wb-action-row" style={{ marginTop: 0 }}>
              <button
                type="button"
                className="wb-pill-btn wb-pill-btn-crimson"
                disabled={deleting}
                onClick={async () => {
                  setDeleting(true);
                  try {
                    await onDeleteBook(isDriveBook && deleteFromDrive);
                  } finally {
                    setDeleting(false);
                  }
                }}
              >
                {deleting ? "Removing…" : !isDriveBook ? "Remove local book" : deleteFromDrive ? "Delete from library & Drive" : "Remove from library only"}
              </button>
              <button type="button" className="wb-pill-btn" disabled={deleting} onClick={() => setConfirmingDelete(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BooksApp />
  </React.StrictMode>,
);
