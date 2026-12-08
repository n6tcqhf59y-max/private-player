import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  CHUNK_SIZE,
  DECRYPT_BLOB_MAX_BYTES,
  createVaultRecord,
  decryptPvidBlob,
  encryptBlobChunked,
  importDEK,
  parsePvidHeader,
  pvidEncodedSize,
} from "../js/crypto.js";
import { EXPORT_SHARE_MAX_BYTES } from "../js/export.js";
import { inspectEncryptedVideo, preferEncryptedVideo } from "../js/storage.js";

const root = new URL("..", import.meta.url);

function readRoot(path) {
  return readFileSync(new URL(path, root), "utf8");
}

function extractTopLevelFunction(src, name) {
  const text = String(src).replace(/\r\n?/g, "\n");
  const re = new RegExp(`^(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`, "m");
  const m = re.exec(text);
  if (!m) throw new Error(`找不到顶层函数 ${name}`);
  const end = text.indexOf("\n}\n", m.index);
  if (end < 0) throw new Error(`函数 ${name} 没有结束`);
  return text.slice(m.index, end + 3);
}

async function encryptSynthetic(plain) {
  const password = `synthetic-${crypto.randomUUID()}-password`;
  const { dekBytes } = await createVaultRecord(password, { iterations: 1_000 });
  const dek = await importDEK(dekBytes);
  const parts = [];
  await encryptBlobChunked(
    dek,
    new Blob([plain], { type: "video/mp4" }),
    (chunk) => {
      parts.push(chunk);
    },
    { chunkSize: CHUNK_SIZE }
  );
  return { dek, pvidBlob: new Blob(parts) };
}

describe("约 8MB 的小文件导出", () => {
  it("仍走内存解密；空壳 OPFS 不能挡住完整副本，也不能被当成已有密文删掉", async () => {
    const eight = 8 * 1024 * 1024;
    assert.equal(eight > EXPORT_SHARE_MAX_BYTES, false);
    assert.equal(eight > DECRYPT_BLOB_MAX_BYTES, false);
    const plain = new Uint8Array(eight);
    plain[0] = 9;
    plain[CHUNK_SIZE] = 7;
    plain[eight - 1] = 3;
    const { dek, pvidBlob } = await encryptSynthetic(plain);
    const packed = new Uint8Array(await pvidBlob.arrayBuffer());
    const header = parsePvidHeader(packed);
    assert.equal(pvidEncodedSize(header.originalSize, header.chunkSize), packed.byteLength);
    assert.equal(await inspectEncryptedVideo(pvidBlob), "complete");
    const shell = new Blob([packed.subarray(0, 18)]);
    assert.equal(await inspectEncryptedVideo(shell), "short");
    assert.equal(await inspectEncryptedVideo(new Blob([])), "absent");
    const junk = new Uint8Array(32);
    junk.set([0x50, 0x56, 0x49, 0x44]);
    assert.equal(await inspectEncryptedVideo(new Blob([junk])), "corrupt");
    assert.equal(preferEncryptedVideo(shell, pvidBlob, "short", "complete"), pvidBlob);
    assert.equal(preferEncryptedVideo(pvidBlob, shell, "complete", "short"), pvidBlob);
    assert.equal(preferEncryptedVideo(shell, null, "short", "absent"), null);
    const back = new Uint8Array(
      await (await decryptPvidBlob(dek, pvidBlob, { mime: "video/mp4" })).arrayBuffer()
    );
    assert.equal(back.length, eight);
    assert.equal(back[0], 9);
    assert.equal(back[CHUNK_SIZE], 7);
    assert.equal(back[eight - 1], 3);

    const storage = readRoot("js/storage.js");
    const readFn = extractTopLevelFunction(storage, "readEncryptedVideo");
    assert.match(readFn, /inspectEncryptedVideo/);
    assert.match(readFn, /preferEncryptedVideo/);
    const dropFn = extractTopLevelFunction(storage, "dropRedundantIdbBlobs");
    assert.match(dropFn, /inspectEncryptedVideo\(blob\)\) === "complete"/);
    const decryptFn = extractTopLevelFunction(readRoot("js/app.js"), "decryptExportEntry");
    assert.match(decryptFn, /isLargeExportItem\(entry\.item\)/);
    assert.match(decryptFn, /if \(!enc\)/);
    assert.match(decryptFn, /offerRemoveMissingEncrypted/);
    const guardAt = decryptFn.indexOf("isLargeExportItem(entry.item)");
    const blobAt = decryptFn.indexOf("decryptPvidBlob");
    assert.ok(guardAt >= 0 && blobAt > guardAt);
  });
});
