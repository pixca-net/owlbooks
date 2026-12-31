import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import * as tts from "../src/tts.ts";

const fixture = `
  const files = new Set();
  export const stored = () => [...files];
  export async function download(voiceId, progress) {
    progress({ loaded: 1, total: 0 });
    progress({ loaded: -4, total: 100 });
    progress({ loaded: 42.1, total: 100 });
    progress({ loaded: 103, total: 100 });
    files.add(voiceId);
    setTimeout(() => {
      globalThis.fixtureVoiceFiles.set(voiceId + ".onnx", 10);
      globalThis.fixtureVoiceFiles.set(voiceId + ".onnx.json", 2);
    }, 30);
  }
  // Simulate SDK removal on a browser without FileSystemFileHandle.remove().
  export async function remove() {}
`;

test("voice downloads report bounded progress and can be removed from the cache", async () => {
  const files = new Map();
  globalThis.fixtureVoiceFiles = files;
  const storage = Object.getOwnPropertyDescriptor(navigator, "storage");
  const missing = () => new DOMException("Missing cached file", "NotFoundError");
  Object.defineProperty(navigator, "storage", { configurable: true, value: {
    getDirectory: async () => ({ getDirectoryHandle: async () => ({
      async getFileHandle(name) {
        if (!files.has(name)) throw missing();
        return { getFile: async () => ({ size: files.get(name) }) };
      },
      async removeEntry(name) { if (!files.delete(name)) throw missing(); },
    }) }),
  } });
  const sdk = registerHooks({
    resolve(specifier, context, nextResolve) {
      return specifier === "@diffusionstudio/vits-web"
        ? { url: `data:text/javascript,${encodeURIComponent(fixture)}`, shortCircuit: true }
        : nextResolve(specifier, context);
    },
  });
  try {
    const id = tts.CURATED_NEURAL_VOICES[0].id;
    const progress = [];
    await tts.downloadNeuralVoice(id, (pct) => progress.push(pct));
    assert.deepEqual(progress, [0, 42, 99, 100]);
    assert.deepEqual([...await tts.listCachedNeuralVoices()], [id]);
    await tts.removeCachedNeuralVoice(id);
    assert.deepEqual([...await tts.listCachedNeuralVoices()], []);
  } finally {
    sdk.deregister();
    if (storage) Object.defineProperty(navigator, "storage", storage);
    else delete navigator.storage;
    delete globalThis.fixtureVoiceFiles;
  }
});
