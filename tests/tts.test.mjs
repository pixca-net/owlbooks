import assert from "node:assert/strict";
import { test } from "node:test";
import { computeLookaheadCount, splitIntoSpeechChunks } from "../src/tts.ts";

test("computeLookaheadCount extends preload across short dialogue paragraphs", () => {
  const shortDialogue = Array.from({ length: 15 }, (_, i) => ({ text: `"Line ${i}."` }));
  assert.equal(computeLookaheadCount(shortDialogue, 0), 12);

  const normalParas = Array.from({ length: 10 }, () => ({ text: "a".repeat(200) }));
  assert.equal(computeLookaheadCount(normalParas, 1), 6);

  assert.equal(computeLookaheadCount(normalParas, 8), 2);
  assert.equal(computeLookaheadCount(normalParas, 10), 0);
});

test("splitIntoSpeechChunks keeps short text intact and splits long paragraphs", () => {
  assert.deepEqual(splitIntoSpeechChunks("  Hello, OwlBooks.  "), ["Hello, OwlBooks."]);
  const longPara = Array.from({ length: 6 }, (_, i) => `Sentence number ${i + 1} has plenty of words to read aloud smoothly.`).join(" ");
  const chunks = splitIntoSpeechChunks(longPara, 140);
  assert.ok(chunks.length >= 2);
  assert.equal(chunks.join(" "), longPara);
});
