import assert from "node:assert/strict";
import { test } from "node:test";
import * as drive from "../src/gdrive.ts";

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
