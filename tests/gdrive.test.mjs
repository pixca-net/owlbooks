import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";

// Supply the build-time Vite config while exercising the real Drive module in Node.
const driveUrl = new URL("../src/gdrive.ts", import.meta.url).href;
const config = registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== driveUrl) return loaded;
    return { ...loaded, source: `import.meta.env = { VITE_GOOGLE_CLIENT_ID: "test-client" };\n${loaded.source}` };
  },
});
const drive = await import(driveUrl);
config.deregister();

function browser(t) {
  const local = new Map();
  const session = new Map();
  const storage = (map) => ({
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  });
  const requests = [];
  const pending = [];
  const oauth2 = {
    initTokenClient(config) {
      return { requestAccessToken({ prompt }) {
        requests.push({ hint: config.hint, prompt });
        pending.push(config);
      } };
    },
  };
  for (const [name, value] of Object.entries({
    window: { google: { accounts: { oauth2 } } },
    localStorage: storage(local),
    sessionStorage: storage(session),
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  return { local, session, requests, pending };
}

// GIS callbacks are asynchronous in a browser.
const tick = () => new Promise(setImmediate);
const userInfo = () => Response.json({ email: "reader@example.com", name: "Reader" });

test("sign-in persists only an email hint across tabs and explicit sign-out clears it", async (t) => {
  const { local, session, pending } = browser(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => userInfo());
  const signIn = drive.signInWithGoogle();
  await tick();
  pending.shift().callback({ access_token: "private-token", expires_in: 3600 });
  const signedIn = await signIn;

  assert.deepEqual([...local], [["owlbooks-gdrive-hint", "reader@example.com"]]);
  assert.equal(drive.loadSavedSession()?.accessToken, "private-token");
  assert.equal(drive.loadGoogleLoginHint(), "reader@example.com");

  drive.signOutGoogle(signedIn.accessToken);
  assert.equal(session.size, 0);
  assert.equal(local.size, 0);
  assert.equal(fetch.mock.calls.at(-1).arguments[0], "https://oauth2.googleapis.com/revoke");
});

test("concurrent Drive 401s refresh once with the hint and retry with the new token", async (t) => {
  const { local, requests, pending } = browser(t);
  local.set("owlbooks-gdrive-hint", "reader@example.com");
  const authHeaders = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/userinfo")) return userInfo();
    const auth = new Headers(options.headers).get("Authorization");
    authHeaders.push(auth);
    return auth === "Bearer new" ? Response.json({ files: [{ id: "pdf", name: "Book.pdf" }] }) : new Response(null, { status: 401 });
  });

  const results = Promise.all([
    drive.listDriveFolderPdfs("old", "folder"),
    drive.listDriveFolderPdfs("old", "folder"),
  ]);
  // Attach a rejection handler immediately so the red run reports the failed assertion.
  void results.catch(() => {});
  await tick();
  assert.deepEqual(requests, [{ hint: "reader@example.com", prompt: "" }]);
  pending.shift().callback({ access_token: "new", expires_in: 3600 });
  assert.deepEqual((await results).map(([pdf]) => pdf.id), ["pdf", "pdf"]);
  assert.deepEqual(authHeaders, ["Bearer old", "Bearer old", "Bearer new", "Bearer new"]);
  assert.equal(drive.loadSavedSession()?.accessToken, "new");
  drive.signOutGoogle();
});

test("a second 401 fails without looping and sign-out invalidates a pending silent grant", async (t) => {
  const { local, requests, pending } = browser(t);
  local.set("owlbooks-gdrive-hint", "reader@example.com");
  t.mock.method(globalThis, "fetch", async (url) => url.endsWith("/userinfo") ? userInfo() : new Response(null, { status: 401 }));

  const rejection = assert.rejects(drive.listDriveFolderPdfs("old", "folder"), drive.DriveAuthError);
  await tick();
  assert.equal(requests.length, 1);
  pending.shift().callback({ access_token: "invalid", expires_in: 3600 });
  await rejection;
  assert.equal(requests.length, 1);
  assert.equal(drive.loadSavedSession(), null);

  const reconnect = drive.silentRefreshGoogleSession();
  await tick();
  drive.signOutGoogle();
  pending.shift().callback({ access_token: "too-late", expires_in: 3600 });
  assert.equal(await reconnect, null);
  assert.equal(drive.loadSavedSession(), null);
  assert.equal(local.size, 0);
});

test("signOutGoogle revokes the token without Google Identity Services", (t) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete globalThis.window;
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null));

  drive.signOutGoogle("test+token/=");

  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "https://oauth2.googleapis.com/revoke");
  assert.equal(options.method, "POST");
  assert.equal(new Headers(options.headers).get("Content-Type"), "application/x-www-form-urlencoded");
  assert.equal(options.body.toString(), "token=test%2Btoken%2F%3D");
  assert.equal(options.keepalive, true);
});

test("normalizeLibrary keeps only raster data URLs and six-digit hex colors", () => {
  const covers = [
    "https://evil.example/x.png", "javascript:void(0)", "data:image/svg+xml;base64,AA==",
    "data:image/png,AA==", 42, null,
  ];
  const colors = ["url(https://evil.example)", "#123", "#12345678", "blue", 42, null];
  const validCovers = ["data:image/jpeg;base64,AA==", "data:image/png;base64,AA==", "DATA:IMAGE/WEBP;BASE64,AA=="];
  const books = [
    ...covers.map((coverDataUrl, i) => ({ coverDataUrl, color: colors[i] })),
    ...validCovers.map((coverDataUrl) => ({ coverDataUrl, color: "#a1B2c3" })),
  ].map((book, i) => ({ ...book, id: `book-${i}` }));

  const normalized = drive.normalizeLibrary({ books });

  assert.deepEqual(normalized.books, books.map((book, i) => i < covers.length
    ? { ...book, coverDataUrl: undefined, color: "" }
    : book));
});
