import assert from "node:assert/strict";
import { test } from "node:test";
import * as drive from "../src/gdrive.ts";

const key = "owlbooks-local-library-v1";
const cover = "data:image/png;base64,AA==";
const library = (books = [], bookmarks = [], sessions = []) => ({ version: 1, books, bookmarks, sessions });
const book = (id, patch = {}) => ({
  id, title: id, author: "", fileName: `${id}.pdf`, fileSize: 42, driveFileId: "",
  color: "#123456", status: "unread", currentPage: 0, totalPages: 100, addedAt: 1,
  startedAt: null, finishedAt: null, lastReadAt: null, rating: null, notes: "", ...patch,
});
const bookmark = (id, bookId, page = 5) => ({ id, bookId, page, label: "A note", createdAt: 1 });
const session = (id, bookId, createdAt = 1) => ({ id, bookId, date: "2026-12-31", startPage: 1, endPage: 2, pagesRead: 1, durationSec: 60, createdAt });
function storage() {
  const values = new Map();
  return { getItem: (id) => values.get(id) ?? null, setItem: (id, value) => values.set(id, value), removeItem: (id) => values.delete(id) };
}

test("local library keeps metadata and sanitizes it on load without storing covers", () => {
  const localStorage = storage();
  const fixture = library([book("local", { coverDataUrl: cover, color: "invalid" })], [bookmark("bm", "local")], [session("read", "local")]);
  drive.saveLocalLibrary(fixture, localStorage);
  assert.equal(Object.hasOwn(JSON.parse(localStorage.getItem(key)).books[0], "coverDataUrl"), false);
  const loaded = drive.loadLocalLibrary(localStorage);
  assert.deepEqual(loaded.books[0], { ...fixture.books[0], color: "", coverDataUrl: undefined });
  assert.deepEqual(loaded.bookmarks, fixture.bookmarks);
  assert.deepEqual(loaded.sessions, fixture.sessions);
});

test("migration merges progress and remaps history, uploading only new PDFs before clearing local data", async () => {
  const localStorage = storage();
  const existing = book("remote", { driveFileId: "drive-1", fileName: "shared.pdf", currentPage: 40, status: "finished", notes: "Drive note", lastReadAt: 10 });
  const shared = book("local-matching", { fileName: "shared.pdf", currentPage: 65, status: "reading", notes: "Local note", lastReadAt: 20 });
  const fresh = book("local-new");
  const remote = library([existing], [bookmark("drive-bm", existing.id)], [session("same", existing.id)]);
  drive.saveLocalLibrary(library([shared, fresh], [bookmark("local-bm", shared.id), bookmark("new-bm", shared.id, 15)], [session("same", shared.id), session("new-reading", shared.id, 2)]), localStorage);
  const uploads = [];
  const result = await drive.migrateLocalLibrary(remote, { [fresh.id]: cover }, {
    uploadBook: async (item) => { uploads.push(item.id); return "drive-2"; },
    saveLibrary: async (merged) => {
      assert.ok(localStorage.getItem(key));
      const matching = merged.books.find((item) => item.id === existing.id);
      assert.equal(matching.driveFileId, "drive-1");
      assert.equal(matching.currentPage, 65);
      assert.equal(matching.lastReadAt, 20);
      assert.equal(matching.status, "finished");
      assert.equal(matching.notes, "Drive note\n\nLocal note");
      assert.deepEqual(merged.books.find((item) => item.id === fresh.id), { ...fresh, driveFileId: "drive-2", coverDataUrl: cover });
      assert.deepEqual(merged.bookmarks, [bookmark("drive-bm", existing.id), bookmark("new-bm", existing.id, 15)]);
      assert.deepEqual(merged.sessions, [session("new-reading", existing.id, 2), session("same", existing.id)]);
      return "library-id";
    },
  }, localStorage);
  assert.equal(result.bookCount, 2);
  assert.equal(result.libraryFileId, "library-id");
  assert.deepEqual(uploads, [fresh.id]);
  assert.equal(localStorage.getItem(key), null);
});

test("migration keeps local data on upload or library-save failure", async () => {
  for (const failingStep of ["upload", "save"]) {
    const localStorage = storage();
    drive.saveLocalLibrary(library([book("local")]), localStorage);
    const before = localStorage.getItem(key);
    await assert.rejects(drive.migrateLocalLibrary(library(), {}, {
      uploadBook: async () => { if (failingStep === "upload") throw new Error("upload failed"); return "drive-id"; },
      saveLibrary: async () => { throw new Error("save failed"); },
    }, localStorage), { message: `${failingStep} failed` });
    assert.equal(localStorage.getItem(key), before);
  }
});

test("migration clears an empty library without writing to Drive, but keeps edits made during a sync", async () => {
  const localStorage = storage();
  drive.saveLocalLibrary(library(), localStorage);
  const unreachable = async () => assert.fail("No data to migrate");
  await drive.migrateLocalLibrary(library(), {}, { uploadBook: unreachable, saveLibrary: unreachable }, localStorage);
  assert.equal(localStorage.getItem(key), null);

  drive.saveLocalLibrary(library([book("local")]), localStorage);
  await assert.rejects(drive.migrateLocalLibrary(library(), {}, {
    uploadBook: async () => "drive-id",
    saveLibrary: async () => {
      drive.saveLocalLibrary(library([book("local", { currentPage: 12 })]), localStorage);
      return "library-id";
    },
  }, localStorage), /changed during sync/);
  assert.equal(drive.loadLocalLibrary(localStorage).books[0].currentPage, 12);
});

test("retry reuses a tagged PDF uploaded before an earlier library save failed", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    const query = new URL(url).searchParams.get("q");
    assert.ok(query.includes("name='Reader\\'s.pdf'"));
    assert.ok(query.includes("key='owlbooksLocalId' and value='local-1'"));
    return Response.json({ files: [{ id: "wrong-size", size: "43" }, { id: "already-uploaded", size: "42" }] });
  });
  assert.equal(await drive.uploadDrivePdf("token", "folder", "Reader's.pdf", new ArrayBuffer(42), "local-1"), "already-uploaded");
  assert.equal(fetch.mock.callCount(), 1);
});

test("pure migration merge retains only the newest 300 unique reading sessions", () => {
  const fromDrive = Array.from({ length: 300 }, (_, i) => session(`old-${i}`, "remote", i));
  const local = library([], [], [session("latest", "remote", 1000)]);
  const result = drive.mergeLocalLibraryIntoDrive(library([], [], fromDrive), local, new Map(), {});
  assert.equal(result.sessions.length, 300);
  assert.equal(result.sessions[0].id, "latest");
  assert.equal(result.sessions.some((entry) => entry.id === "old-0"), false);
});
