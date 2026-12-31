// Google Identity Services (GIS) OAuth2 + Google Drive v3 storage for OwlBooks.
// Stores library.json and uploaded PDFs inside the user's own "OwlBooks" Google Drive folder.

const GIS_SCRIPT_URL = "https://accounts.google.com/gsi/client";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const DRIVE_SCOPES = [
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
].join(" ");

const FOLDER_NAME = "OwlBooks";
const LIBRARY_FILE_NAME = "library.json";
const SESSION_KEY = "owlbooks-gdrive-session";
const LOGIN_HINT_KEY = "owlbooks-gdrive-hint";
let sessionGeneration = 0;
let currentSession: DriveSession | null = null;
const supersededTokens = new Set<string>();
let refreshInFlight: Promise<DriveSession | null> | null = null;
const refreshListeners = new Set<(session: DriveSession) => void>();

export type BookStatus = "unread" | "reading" | "finished";

export type Book = {
  id: string;
  title: string;
  author: string;
  fileName: string;
  fileSize: number;
  driveFileId: string;
  coverDataUrl?: string;
  color: string;
  status: BookStatus;
  currentPage: number;
  totalPages: number;
  addedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  lastReadAt: number | null;
  rating: number | null;
  notes: string;
};

export type Bookmark = {
  id: string;
  bookId: string;
  page: number;
  label: string;
  createdAt: number;
};

export type ReadingSession = {
  id: string;
  bookId: string;
  date: string;
  startPage: number;
  endPage: number;
  pagesRead: number;
  durationSec: number;
  createdAt: number;
};

export type LibraryData = {
  version: 1;
  books: Book[];
  bookmarks: Bookmark[];
  sessions: ReadingSession[];
  ignoredDriveIds?: string[];
};

export type GoogleUser = {
  email: string;
  name: string;
  picture?: string;
};

export type DriveSession = {
  accessToken: string;
  expiresAt: number;
  user: GoogleUser;
};

export type DriveLibraryHandle = {
  folderId: string;
  libraryFileId: string | null;
  data: LibraryData;
};

export type DrivePdfFile = {
  id: string;
  name: string;
  size: number;
  createdTime?: string;
};

export class DriveAuthError extends Error {
  constructor(message = "Google Drive session expired. Please sign in again.") {
    super(message);
    this.name = "DriveAuthError";
  }
}

type TokenResponse = {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
};

type TokenClient = {
  requestAccessToken(opts?: { prompt?: string }): void;
};

export function getGoogleClientId(): string {
  return (import.meta.env.VITE_GOOGLE_CLIENT_ID || "").trim();
}

let gisLoadPromise: Promise<void> | null = null;

function loadGisScript(): Promise<void> {
  if (typeof window === "undefined") return Promise.reject(new Error("Browser required"));
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (!gisLoadPromise) {
    gisLoadPromise = new Promise<void>((resolve, reject) => {
      const existing = document.querySelector<HTMLScriptElement>(`script[src="${GIS_SCRIPT_URL}"]`);
      if (existing) {
        existing.addEventListener("load", () => resolve(), { once: true });
        existing.addEventListener("error", () => reject(new Error("Failed to load Google Sign-In script")), { once: true });
        return;
      }
      const script = document.createElement("script");
      script.src = GIS_SCRIPT_URL;
      script.async = true;
      script.defer = true;
      script.onload = () => resolve();
      script.onerror = () => {
        gisLoadPromise = null;
        reject(new Error("Failed to load Google Sign-In script"));
      };
      document.head.appendChild(script);
    });
  }
  return gisLoadPromise;
}

export function loadSavedSession(): DriveSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DriveSession;
    if (!parsed?.accessToken || !parsed.expiresAt || parsed.expiresAt <= Date.now() + 30_000) {
      sessionStorage.removeItem(SESSION_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function loadGoogleLoginHint(): string | undefined {
  try {
    return localStorage.getItem(LOGIN_HINT_KEY) || undefined;
  } catch {
    return undefined;
  }
}

function saveGoogleLoginHint(email?: string) {
  try {
    if (email?.includes("@")) localStorage.setItem(LOGIN_HINT_KEY, email);
    else localStorage.removeItem(LOGIN_HINT_KEY);
  } catch {
    // Ignore storage errors
  }
}

function saveSession(session: DriveSession | null) {
  currentSession = session;
  try {
    if (session) sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    else sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // Ignore storage errors
  }
}

async function fetchUserInfo(accessToken: string): Promise<GoogleUser> {
  const res = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    return { email: "Google Drive", name: "Reader" };
  }
  const data = (await res.json()) as { email?: string; name?: string; picture?: string };
  return {
    email: data.email || "Google Drive",
    name: data.name || data.email || "Reader",
    picture: data.picture,
  };
}

async function requestGoogleSession(
  prompt: "" | "consent" | "select_account",
  hint?: string,
  signal?: AbortSignal,
): Promise<DriveSession> {
  const clientId = getGoogleClientId();
  if (!clientId) {
    throw new Error("Missing VITE_GOOGLE_CLIENT_ID. Configure it in Cloudflare Pages/Workers build environment variables.");
  }
  await loadGisScript();
  signal?.throwIfAborted();
  const oauth2 = window.google?.accounts?.oauth2;
  if (!oauth2) throw new Error("Google Identity Services did not initialize.");

  const tokenResp = await new Promise<TokenResponse>((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPES,
      hint,
      callback: (resp) => {
        if (resp.error) reject(new Error(resp.error_description || resp.error));
        else resolve(resp);
      },
      error_callback: (err) => {
        reject(new Error(err?.message || (err?.type === "popup_closed" ? "Sign-in window was closed." : "Google Sign-In failed.")));
      },
    });
    client.requestAccessToken({ prompt });
  });

  signal?.throwIfAborted();
  if (!tokenResp.access_token) throw new Error("Google did not return an access token.");
  const expiresInSec = Number(tokenResp.expires_in) || 3500;
  const expiresAt = Date.now() + expiresInSec * 1000;
  const user = await fetchUserInfo(tokenResp.access_token);
  return { accessToken: tokenResp.access_token, expiresAt, user };
}

function invalidateRefreshes() {
  sessionGeneration += 1;
  refreshInFlight = null;
  supersededTokens.clear();
}

export async function signInWithGoogle(prompt: "" | "consent" | "select_account" = "select_account"): Promise<DriveSession> {
  invalidateRefreshes();
  const generation = sessionGeneration;
  const session = await requestGoogleSession(prompt);
  if (generation !== sessionGeneration) throw new DriveAuthError();
  saveSession(session);
  saveGoogleLoginHint(session.user.email);
  return session;
}

export function subscribeToGoogleSessionRefresh(listener: (session: DriveSession) => void): () => void {
  refreshListeners.add(listener);
  return () => { refreshListeners.delete(listener); };
}

export function silentRefreshGoogleSession(loginHint?: string): Promise<DriveSession | null> {
  if (refreshInFlight) return refreshInFlight;
  const previous = currentSession ?? loadSavedSession();
  const hint = previous?.user.email || loginHint || loadGoogleLoginHint();
  if (!hint?.includes("@")) return Promise.resolve(null);
  const generation = sessionGeneration;
  const controller = new AbortController();
  // GIS can block popup requests without a user gesture or fail to call back.
  let timeout: ReturnType<typeof setTimeout>;
  const deadline = new Promise<null>((resolve) => {
    timeout = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, 8000);
  });
  const refresh = Promise.race([requestGoogleSession("", hint, controller.signal), deadline])
    .then((session) => {
      if (!session || generation !== sessionGeneration || session.user.email.toLowerCase() !== hint.toLowerCase()) return null;
      if (previous && previous.accessToken !== session.accessToken) supersededTokens.add(previous.accessToken);
      saveSession(session);
      saveGoogleLoginHint(session.user.email);
      for (const listener of refreshListeners) listener(session);
      return session;
    })
    .catch(() => null)
    .finally(() => {
      clearTimeout(timeout);
      if (refreshInFlight === refresh) refreshInFlight = null;
    });
  refreshInFlight = refresh;
  return refresh;
}

export function signOutGoogle(accessToken?: string | null): void {
  accessToken = (currentSession ?? loadSavedSession())?.accessToken ?? accessToken;
  invalidateRefreshes();
  saveSession(null);
  saveGoogleLoginHint();
  if (accessToken) {
    void fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: accessToken }),
      keepalive: true,
    }).catch(() => {});
  }
}

async function driveFetch(token: string, url: string, init?: RequestInit): Promise<Response> {
  const generation = sessionGeneration;
  const send = (accessToken: string) => {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${accessToken}`);
    return fetch(url, { ...init, headers });
  };
  let latest = currentSession ?? loadSavedSession();
  if (latest && supersededTokens.has(token)) token = latest.accessToken;
  const res = await send(token);
  if (res.status !== 401) return res;
  if (generation !== sessionGeneration) throw new DriveAuthError();

  latest = currentSession ?? loadSavedSession();
  const refreshed = latest && latest.accessToken !== token
    ? (supersededTokens.has(token) ? latest : null)
    : await silentRefreshGoogleSession();
  if (generation !== sessionGeneration) throw new DriveAuthError();
  if (refreshed) {
    supersededTokens.add(token);
    const retry = await send(refreshed.accessToken);
    if (retry.status !== 401) return retry;
  }
  latest = currentSession ?? loadSavedSession();
  if (generation === sessionGeneration && latest?.accessToken === (refreshed?.accessToken ?? token)) saveSession(null);
  throw new DriveAuthError();
}

function emptyLibrary(): LibraryData {
  return { version: 1, books: [], bookmarks: [], sessions: [] };
}

export function normalizeLibrary(raw: unknown): LibraryData {
  if (!raw || typeof raw !== "object") return emptyLibrary();
  const obj = raw as Partial<LibraryData>;
  return {
    version: 1,
    books: Array.isArray(obj.books) ? obj.books.filter((book) => book && typeof book === "object" && !Array.isArray(book)).map((book) => ({
      ...book,
      coverDataUrl: typeof book.coverDataUrl === "string" && /^data:image\/(?:jpeg|png|webp);base64,/i.test(book.coverDataUrl)
        ? book.coverDataUrl
        : undefined,
      color: typeof book.color === "string" && /^#[0-9a-f]{6}$/i.test(book.color) ? book.color : "",
    })) : [],
    bookmarks: Array.isArray(obj.bookmarks) ? obj.bookmarks : [],
    sessions: Array.isArray(obj.sessions) ? obj.sessions : [],
    ignoredDriveIds: Array.isArray(obj.ignoredDriveIds)
      ? obj.ignoredDriveIds.filter((x): x is string => typeof x === "string")
      : [],
  };
}

export const LOCAL_LIBRARY_KEY = "owlbooks-local-library-v1";

export function loadLocalLibrary(storage: Pick<Storage, "getItem"> = localStorage): LibraryData {
  try {
    return normalizeLibrary(JSON.parse(storage.getItem(LOCAL_LIBRARY_KEY) ?? "null"));
  } catch {
    return emptyLibrary();
  }
}

export function saveLocalLibrary(data: LibraryData, storage: Pick<Storage, "setItem"> = localStorage): void {
  storage.setItem(LOCAL_LIBRARY_KEY, JSON.stringify({
    ...data,
    books: data.books.map(({ coverDataUrl, ...book }) => book),
  }));
}

export function clearLocalLibrary(storage: Pick<Storage, "removeItem"> = localStorage): void {
  storage.removeItem(LOCAL_LIBRARY_KEY);
}

const bookFileKey = (book: Book) => JSON.stringify([book.fileName, book.fileSize]);
const driveBookMatches = (drive: LibraryData) => new Map(drive.books.filter((book) => book.driveFileId)
  .map((book) => [bookFileKey(book), book.id]));

export function mergeLocalLibraryIntoDrive(
  drive: LibraryData,
  local: LibraryData,
  uploaded: ReadonlyMap<string, string>,
  cachedCovers: Readonly<Record<string, string>>,
): LibraryData {
  const matches = driveBookMatches(drive);
  const books = new Map(drive.books.map((book) => [book.id, book]));
  const ids = new Map<string, string>();
  for (const book of local.books) {
    const match = matches.get(bookFileKey(book));
    const existing = match ? books.get(match) : undefined;
    const coverDataUrl = cachedCovers[book.id] || book.coverDataUrl;
    if (existing) {
      ids.set(book.id, existing.id);
      const notes = book.notes?.trim();
      const existingNotes = existing.notes?.trim();
      books.set(existing.id, {
        ...existing,
        currentPage: Math.max(existing.currentPage, book.currentPage),
        totalPages: existing.totalPages || book.totalPages,
        lastReadAt: Math.max(existing.lastReadAt ?? 0, book.lastReadAt ?? 0) || null,
        status: existing.status === "finished" || book.status === "finished" ? "finished"
          : existing.status === "reading" || book.status === "reading" ? "reading" : "unread",
        startedAt: existing.startedAt ?? book.startedAt,
        finishedAt: existing.finishedAt ?? book.finishedAt,
        notes: notes && !(`\n\n${existingNotes || ""}\n\n`).includes(`\n\n${notes}\n\n`)
          ? [existingNotes, notes].filter(Boolean).join("\n\n") : existing.notes,
        coverDataUrl: existing.coverDataUrl || coverDataUrl,
      });
    } else {
      const driveFileId = uploaded.get(book.id);
      if (!driveFileId || books.has(book.id)) throw new Error(`Could not sync ${book.title}.`);
      ids.set(book.id, book.id);
      books.set(book.id, { ...book, driveFileId, coverDataUrl });
    }
  }
  const remap = <T extends { bookId: string }>(entry: T): T => ({ ...entry, bookId: ids.get(entry.bookId) ?? entry.bookId });
  const unique = <T,>(items: T[], key: (item: T) => string): T[] => {
    const seen = new Set<string>();
    return items.filter((item) => {
      const value = key(item);
      if (seen.has(value)) return false;
      seen.add(value);
      return true;
    });
  };
  return {
    ...drive,
    books: [...books.values()],
    bookmarks: unique([...drive.bookmarks, ...local.bookmarks.map(remap)], (bm) => JSON.stringify([bm.bookId, bm.page, bm.label])),
    sessions: unique([...drive.sessions, ...local.sessions.map(remap)], (entry) => entry.id)
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 300),
  };
}

export async function migrateLocalLibrary(
  drive: LibraryData,
  cachedCovers: Readonly<Record<string, string>>,
  io: { uploadBook(book: Book): Promise<string>; saveLibrary(data: LibraryData): Promise<string> },
  storage: Pick<Storage, "getItem" | "removeItem"> = localStorage,
): Promise<{ data: LibraryData; libraryFileId: string | null; bookCount: number }> {
  const raw = storage.getItem(LOCAL_LIBRARY_KEY);
  if (raw === null) return { data: drive, libraryFileId: null, bookCount: 0 };
  const local = normalizeLibrary(JSON.parse(raw));
  if (!local.books.length && !local.bookmarks.length && !local.sessions.length) {
    clearLocalLibrary(storage);
    return { data: drive, libraryFileId: null, bookCount: 0 };
  }
  const matches = driveBookMatches(drive);
  const uploaded = new Map<string, string>();
  for (const book of local.books) {
    if (!matches.has(bookFileKey(book))) uploaded.set(book.id, await io.uploadBook(book));
  }
  const data = mergeLocalLibraryIntoDrive(drive, local, uploaded, cachedCovers);
  const libraryFileId = await io.saveLibrary(data);
  if (!libraryFileId) throw new Error("Drive did not confirm saving your library.");
  if (storage.getItem(LOCAL_LIBRARY_KEY) !== raw) throw new Error("Local library changed during sync. Sign in again to sync your latest changes.");
  clearLocalLibrary(storage);
  return { data, libraryFileId, bookCount: local.books.length };
}

async function ensureAppFolder(token: string): Promise<string> {
  const q = encodeURIComponent(
    `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
  );
  const listRes = await driveFetch(token, `${DRIVE_API}/files?q=${q}&fields=files(id,name)&spaces=drive`);
  if (!listRes.ok) throw new Error(`Drive folder lookup failed (${listRes.status})`);
  const listed = (await listRes.json()) as { files?: Array<{ id: string }> };
  if (listed.files && listed.files.length > 0) return listed.files[0].id;

  const createRes = await driveFetch(token, `${DRIVE_API}/files?fields=id`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: FOLDER_NAME,
      mimeType: "application/vnd.google-apps.folder",
    }),
  });
  if (!createRes.ok) throw new Error(`Could not create ${FOLDER_NAME} folder (${createRes.status})`);
  const created = (await createRes.json()) as { id: string };
  return created.id;
}

export async function listDriveFolderPdfs(token: string, folderId: string): Promise<DrivePdfFile[]> {
  const q = encodeURIComponent(
    `'${folderId}' in parents and trashed=false and mimeType='application/pdf'`,
  );
  const res = await driveFetch(
    token,
    `${DRIVE_API}/files?q=${q}&fields=files(id,name,size,createdTime)&orderBy=createdTime desc&pageSize=100&spaces=drive`,
  );
  if (!res.ok) throw new Error(`Could not list PDFs in ${FOLDER_NAME} folder (${res.status})`);
  const data = (await res.json()) as {
    files?: Array<{ id: string; name: string; size?: string; createdTime?: string }>;
  };
  return (data.files || []).map((f) => ({
    id: f.id,
    name: f.name,
    size: Number(f.size) || 0,
    createdTime: f.createdTime,
  }));
}

export async function loadDriveLibrary(token: string): Promise<DriveLibraryHandle> {
  const folderId = await ensureAppFolder(token);
  const q = encodeURIComponent(
    `name='${LIBRARY_FILE_NAME}' and '${folderId}' in parents and trashed=false`,
  );
  const listRes = await driveFetch(token, `${DRIVE_API}/files?q=${q}&fields=files(id,name)&spaces=drive`);
  if (!listRes.ok) throw new Error(`Drive library lookup failed (${listRes.status})`);
  const listed = (await listRes.json()) as { files?: Array<{ id: string }> };
  const fileId = listed.files?.[0]?.id ?? null;
  if (!fileId) {
    return { folderId, libraryFileId: null, data: emptyLibrary() };
  }

  const dlRes = await driveFetch(token, `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`);
  if (!dlRes.ok) throw new Error(`Could not load your reading progress (${dlRes.status})`);
  const json = await dlRes.json().catch(() => null);
  return { folderId, libraryFileId: fileId, data: normalizeLibrary(json) };
}

function buildMultipartBody(
  metadata: Record<string, unknown>,
  contentType: string,
  payload: Uint8Array,
): { body: Blob; boundary: string } {
  const boundary = `owlbooks_${crypto.randomUUID().replace(/-/g, "")}`;
  const head =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${contentType}\r\n\r\n`;
  const tail = `\r\n--${boundary}--`;
  const bytes = new Uint8Array(payload.byteLength);
  bytes.set(payload);
  return {
    boundary,
    body: new Blob([head, bytes, tail], { type: `multipart/related; boundary=${boundary}` }),
  };
}

export async function saveDriveLibrary(
  token: string,
  folderId: string,
  libraryFileId: string | null,
  data: LibraryData,
): Promise<string> {
  const payload = new TextEncoder().encode(JSON.stringify(data, null, 2));
  const metadata = libraryFileId
    ? { name: LIBRARY_FILE_NAME, mimeType: "application/json" }
    : { name: LIBRARY_FILE_NAME, mimeType: "application/json", parents: [folderId] };
  const { body, boundary } = buildMultipartBody(metadata, "application/json", payload);
  const url = libraryFileId
    ? `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(libraryFileId)}?uploadType=multipart&fields=id`
    : `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`;
  const res = await driveFetch(token, url, {
    method: libraryFileId ? "PATCH" : "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
  if (!res.ok) throw new Error(`Could not save your reading progress (${res.status})`);
  const saved = (await res.json()) as { id: string };
  return saved.id;
}

export async function uploadDrivePdf(
  token: string,
  folderId: string,
  fileName: string,
  bytes: ArrayBuffer,
  localBookId?: string,
): Promise<string> {
  const metadata: { name: string; mimeType: string; parents: string[]; appProperties?: Record<string, string> } = {
    name: fileName, mimeType: "application/pdf", parents: [folderId],
  };
  if (localBookId) {
    // An earlier migration may have uploaded the PDF before saving library.json.
    const escape = (value: string) => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const q = `'${escape(folderId)}' in parents and trashed=false and mimeType='application/pdf' and name='${escape(fileName)}' and appProperties has { key='owlbooksLocalId' and value='${escape(localBookId)}' }`;
    const lookup = await driveFetch(token, `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,size)&spaces=drive`);
    if (!lookup.ok) throw new Error(`Could not check the previous PDF upload (${lookup.status})`);
    const result = (await lookup.json()) as { files?: { id: string; size: string }[] };
    const existing = result.files?.find((file) => Number(file.size) === bytes.byteLength);
    if (existing) return existing.id;
    metadata.appProperties = { owlbooksLocalId: localBookId };
  }
  const { body, boundary } = buildMultipartBody(
    metadata,
    "application/pdf",
    new Uint8Array(bytes),
  );
  const res = await driveFetch(token, `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`, {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
  if (!res.ok) throw new Error(`Could not upload PDF to Google Drive (${res.status})`);
  const uploaded = (await res.json()) as { id: string };
  return uploaded.id;
}

export async function downloadDrivePdf(token: string, driveFileId: string): Promise<ArrayBuffer> {
  const res = await driveFetch(token, `${DRIVE_API}/files/${encodeURIComponent(driveFileId)}?alt=media`);
  if (!res.ok) throw new Error(`Could not download PDF from Google Drive (${res.status})`);
  return res.arrayBuffer();
}

export async function deleteDriveFile(token: string, driveFileId: string): Promise<void> {
  const res = await driveFetch(token, `${DRIVE_API}/files/${encodeURIComponent(driveFileId)}`, {
    method: "DELETE",
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`Could not delete file from Google Drive (${res.status})`);
  }
}

const GAPI_SCRIPT_URL = "https://apis.google.com/js/api.js";

type PickerDoc = {
  id: string;
  name?: string;
  sizeBytes?: number;
  mimeType?: string;
};

type PickerCallbackData = {
  action: string;
  docs?: PickerDoc[];
};

declare global {
  interface Window {
    gapi?: {
      load(api: string, cb: { callback: () => void; onerror?: () => void }): void;
    };
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient(config: {
            client_id: string;
            scope: string;
            hint?: string;
            callback: (resp: TokenResponse) => void;
            error_callback?: (err: { type?: string; message?: string }) => void;
          }): TokenClient;
          revoke(token: string, done?: () => void): void;
        };
      };
      picker?: {
        ViewId: { DOCS: string };
        Feature: { MULTISELECT_ENABLED: string };
        Action: { PICKED: string; CANCEL: string };
        DocsView: new (viewId?: string) => {
          setMimeTypes(mimeTypes: string): unknown;
          setIncludeFolders(v: boolean): unknown;
          setParent(folderId: string): unknown;
        };
        PickerBuilder: new () => {
          setOAuthToken(token: string): unknown;
          setAppId(appId: string): unknown;
          setOrigin(origin: string): unknown;
          enableFeature(feature: string): unknown;
          addView(view: unknown): unknown;
          setTitle(title: string): unknown;
          setCallback(cb: (data: PickerCallbackData) => void): unknown;
          build(): { setVisible(v: boolean): void };
        };
      };
    };
  }
}

let pickerLoadPromise: Promise<void> | null = null;

function loadGooglePicker(): Promise<void> {
  if (typeof window === "undefined") return Promise.reject(new Error("Browser required"));
  if (window.google?.picker) return Promise.resolve();
  if (!pickerLoadPromise) {
    pickerLoadPromise = new Promise<void>((resolve, reject) => {
      const initPicker = () => {
        if (!window.gapi) {
          pickerLoadPromise = null;
          reject(new Error("Google API loader did not initialize."));
          return;
        }
        window.gapi.load("picker", {
          callback: () => resolve(),
          onerror: () => {
            pickerLoadPromise = null;
            reject(new Error("Could not load Google Drive Picker."));
          },
        });
      };

      if (window.gapi) {
        initPicker();
        return;
      }
      const existing = document.querySelector<HTMLScriptElement>(`script[src="${GAPI_SCRIPT_URL}"]`);
      if (existing) {
        existing.addEventListener("load", initPicker, { once: true });
        existing.addEventListener("error", () => {
          pickerLoadPromise = null;
          reject(new Error("Failed to load Google API script."));
        }, { once: true });
        return;
      }
      const script = document.createElement("script");
      script.src = GAPI_SCRIPT_URL;
      script.async = true;
      script.defer = true;
      script.onload = initPicker;
      script.onerror = () => {
        pickerLoadPromise = null;
        reject(new Error("Failed to load Google API script."));
      };
      document.head.appendChild(script);
    });
  }
  return pickerLoadPromise;
}

/**
 * Opens Google Drive Picker filtered to PDFs (starting in the OwlBooks folder when available).
 * Grants OwlBooks drive.file access to the existing file ID without copying or duplicating it.
 */
export async function pickDrivePdfs(token: string, folderId?: string | null): Promise<DrivePdfFile[]> {
  await loadGooglePicker();
  const pickerNs = window.google?.picker;
  if (!pickerNs) throw new Error("Google Drive Picker is unavailable.");

  const clientId = getGoogleClientId();
  const appId = clientId.split("-")[0] || "";

  return new Promise<DrivePdfFile[]>((resolve) => {
    const view = new pickerNs.DocsView(pickerNs.ViewId.DOCS);
    view.setMimeTypes("application/pdf");
    view.setIncludeFolders(true);
    if (folderId) view.setParent(folderId);

    const builder = new pickerNs.PickerBuilder();
    builder.setOAuthToken(token);
    if (appId) builder.setAppId(appId);
    builder.setOrigin(window.location.origin);
    builder.enableFeature(pickerNs.Feature.MULTISELECT_ENABLED);
    builder.addView(view);
    builder.setTitle("Select PDFs from Google Drive");
    builder.setCallback((data: PickerCallbackData) => {
      if (data.action === pickerNs.Action.PICKED) {
        const picked = (data.docs || []).map((doc) => ({
          id: doc.id,
          name: doc.name || "Untitled.pdf",
          size: Number(doc.sizeBytes) || 0,
        }));
        resolve(picked);
      } else if (data.action === pickerNs.Action.CANCEL) {
        resolve([]);
      }
    });
    builder.build().setVisible(true);
  });
}
