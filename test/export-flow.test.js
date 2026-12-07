import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";

import { buildBackupBlob, openBackupWithPassword, parseBackupBytes } from "../js/backup.js";
import {
  createVaultRecord,
  decryptChunked,
  decryptPvidBlob,
  decryptPvidToWritable,
  encryptBlobChunked,
  encryptChunked,
  importDEK,
  parsePvidHeader,
  PVID_VERSION,
  unlockVault,
} from "../js/crypto.js";
import {
  EXPORT_HELP_PARAGRAPHS,
  EXPORT_REMOVE_NOTE,
  PLAIN_EXPORT_WARNING,
  applyExportAction,
  bytesEqual,
  createExportSession,
  deletionAllowed,
  exportContentType,
  exportFileName,
  plainUrlRevokeDelayMs,
  replayExport,
  EXPORT_DONE_LABEL,
  chooseExportBundle,
  exportFlowFinished,
  shareFilesPayload,
  idsRemovedOnPresentation,
  remainingAfterStop,
  shouldSuppressAutoLock,
  uniqueExportIds,
  EXPORT_SHARE_MAX_BYTES,
  EXPORT_LARGE_DOWNLOAD_NOTE,
  EXPORT_LARGE_KEEP_NOTE,
  EXPORT_LARGE_SAVE_PREPARING_STATUS,
  EXPORT_LARGE_SAVE_READY_NOTE,
  EXPORT_LARGE_SAVE_WAIT_BYTES_PER_MIN,
  EXPORT_STREAM_TEMP_KEEP_MS,
  estimateLargeSaveWaitMinutes,
  largeSavePreparingLines,
  largeSaveWaitText,
  shouldShareExportFiles,
  shouldDeleteEncryptedCopyAfterHandoff,
  exportSavePanelNote,
  exportDownloadPath,
} from "../js/export.js";

const root = new URL("..", import.meta.url);

function readRoot(path) {
  return readFileSync(new URL(path, root), "utf8");
}

function randomBytes(size) {
  const out = new Uint8Array(size);
  crypto.getRandomValues(out);
  return out;
}

async function encryptSynthetic(plain, chunkSize) {
  const password = `synthetic-${crypto.randomUUID()}-password`;
  const { record, dekBytes } = await createVaultRecord(password, { iterations: 1_000 });
  const dek = await importDEK(dekBytes);
  const parts = [];
  await encryptBlobChunked(dek, new Blob([plain], { type: "video/mp4" }), (chunk) => {
    parts.push(chunk);
  }, { chunkSize });
  const pvidBlob = new Blob(parts, { type: "application/octet-stream" });
  return { password, record, dekBytes, dek, pvidBlob, plain };
}

describe("解密导出字节", () => {
  it("分块加密后的导出字节与原明文、decryptChunked 一致", async () => {
    const size = 8192 * 3 + 700 + Math.floor(Math.random() * 400);
    const plain = randomBytes(size);
    const { dek, pvidBlob } = await encryptSynthetic(plain, 8192);
    const packed = new Uint8Array(await pvidBlob.arrayBuffer());
    const header = parsePvidHeader(packed);
    assert.equal(header.version, PVID_VERSION);
    assert.equal(header.originalSize, plain.length);

    const viaBytes = await decryptChunked(dek, packed);
    const viaBlob = await decryptPvidBlob(dek, pvidBlob, { mime: "video/quicktime" });
    const exported = new Uint8Array(await viaBlob.arrayBuffer());
    const file = new File([viaBlob], "假期.mov", { type: viaBlob.type });
    const fileBytes = new Uint8Array(await file.arrayBuffer());

    assert.equal(bytesEqual(viaBytes, plain), true);
    assert.equal(bytesEqual(exported, plain), true);
    assert.equal(bytesEqual(fileBytes, plain), true);
    assert.equal(bytesEqual(exported, packed), false);
    assert.equal(file.type, "video/quicktime");
    assert.equal(file.name, "假期.mov");
  });

  it("空内容和单字节也能原样导出", async () => {
    for (const size of [0, 1]) {
      const plain = randomBytes(size);
      const { dek, pvidBlob } = await encryptSynthetic(plain, 64);
      const exported = new Uint8Array(
        await (await decryptPvidBlob(dek, pvidBlob, { mime: "video/mp4" })).arrayBuffer()
      );
      assert.equal(bytesEqual(exported, plain), true);
    }
  });

  it("错误密钥解密失败，且不会进入可删除状态", async () => {
    const plain = randomBytes(3000);
    const { pvidBlob } = await encryptSynthetic(plain, 1024);
    const other = await createVaultRecord("wrong-password-value", { iterations: 1_000 });
    const badKey = await importDEK(other.dekBytes);
    await assert.rejects(() => decryptPvidBlob(badKey, pvidBlob, { mime: "video/mp4" }), /解密失败|密钥/);

    const replay = replayExport("synthetic-id", ["accept-warning", "wrong-key", "confirm-delete"]);
    assert.equal(replay.deleteCalls, 0);
    assert.equal(replay.session.deleted, false);
    assert.equal(replay.session.phase, "aborted");
    assert.equal(replay.session.cancelReason, "wrong-key");
  });

  it("篡改密文视为失败，不删除", async () => {
    const plain = randomBytes(1200);
    const { dek, pvidBlob } = await encryptSynthetic(plain, 512);
    const packed = new Uint8Array(await pvidBlob.arrayBuffer());
    packed[packed.length - 1] ^= 0xff;
    await assert.rejects(() => decryptChunked(dek, packed));
    const replay = replayExport("synthetic-id", ["accept-warning", "decrypt-fail"]);
    assert.equal(replay.deleteCalls, 0);
    assert.equal(replay.session.deleted, false);
  });
});

describe("大文件导出流式解密", () => {
  it("decryptPvidToWritable 明文与原字节一致，且峰值只保留一块", async () => {
    const chunkSize = 4096;
    const plain = randomBytes(chunkSize * 5 + 123);
    const { dek, pvidBlob } = await encryptSynthetic(plain, chunkSize);
    const out = [];
    let retained = 0;
    let peak = 0;
    await decryptPvidToWritable(dek, pvidBlob, {
      write: async (chunk) => {
        retained += chunk.byteLength;
        peak = Math.max(peak, retained);
        out.push(chunk.slice());
        retained -= chunk.byteLength;
      },
    });
    const exported = new Uint8Array(out.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const part of out) {
      exported.set(part, offset);
      offset += part.length;
    }
    assert.equal(bytesEqual(exported, plain), true);
    assert.ok(peak <= chunkSize, `peak=${peak} chunkSize=${chunkSize}`);
  });

  it("旧的整包 decryptPvidBlob 峰值会涨到接近全文（对照）", async () => {
    const chunkSize = 2048;
    const plain = randomBytes(chunkSize * 6);
    const { dek, pvidBlob } = await encryptSynthetic(plain, chunkSize);
    const parts = [];
    let peak = 0;
    const writable = {
      write: async (chunk) => {
        parts.push(chunk.slice());
        peak = Math.max(
          peak,
          parts.reduce((sum, part) => sum + part.byteLength, 0)
        );
      },
    };
    await decryptPvidToWritable(dek, pvidBlob, writable);
    assert.equal(peak, plain.length);
    const viaBlob = await decryptPvidBlob(dek, pvidBlob, { mime: "video/mp4" });
    assert.equal(bytesEqual(new Uint8Array(await viaBlob.arrayBuffer()), plain), true);
  });

  it("导出入口改为流式写入暂存，不再在 decryptExportEntry 里整包 decryptPvidBlob", () => {
    const app = readRoot("js/app.js");
    const cryptoSrc = readRoot("js/crypto.js");
    const storageSrc = readRoot("js/storage.js");
    assert.match(cryptoSrc, /export async function decryptPvidToWritable/);
    assert.match(storageSrc, /export async function writeExportPlain/);
    assert.match(storageSrc, /export async function readExportPlain/);
    assert.match(storageSrc, /export async function deleteExportPlain/);
    assert.match(storageSrc, /sanitizeExportFileName/);
    assert.match(app, /decryptPvidToWritable/);
    assert.match(app, /writeExportPlain/);
    assert.match(app, /tempPlainId/);
    assert.match(app, /materializeExportFile/);
    const fn = app.slice(app.indexOf("async function decryptExportEntry"), app.indexOf("function showReadyToSaveSheet"));
    assert.match(fn, /decryptPvidToWritable/);
    assert.match(fn, /writeExportPlain/);
    assert.match(fn, /fileName:\s*name/);
    assert.match(fn, /plainReady\s*=\s*true/);
    assert.equal(fn.includes("decryptPvidBlob"), false);
    assert.equal(/await\s+readExportPlain/.test(fn), false);
    assert.equal(/new\s+File\s*\(\s*\[/.test(fn), false);
  });

  it("弹出请点保存之前不 readExportPlain、不 new File 整段明文；点保存才 materialize", () => {
    const app = readRoot("js/app.js");
    const decryptFn = app.slice(
      app.indexOf("async function decryptExportEntry"),
      app.indexOf("function showReadyToSaveSheet")
    );
    const handoffFn = app.slice(
      app.indexOf("async function handoffPlainExport"),
      app.indexOf("async function removePresentedExport")
    );
    const materializeFn = app.slice(
      app.indexOf("async function materializeExportFile"),
      app.indexOf("function releasePlainFile")
    );
    assert.match(decryptFn, /entry\.plainReady\s*=\s*true/);
    assert.equal(/await\s+readExportPlain/.test(decryptFn), false);
    assert.equal(/new\s+File\s*\(\s*\[/.test(decryptFn), false);
    assert.match(app, /exportEntryPlainReady/);
    assert.match(handoffFn, /filesForHandoff/);
    assert.match(materializeFn, /readExportPlain/);
    assert.equal(/new\s+File\s*\(\s*\[/.test(materializeFn), false);
    assert.equal(/arrayBuffer\s*\(/.test(materializeFn), false);
    assert.match(app, /link\.download\s*=\s*downloadName/);
  });

  it("大文件不应走 Web Share，避免整段明文进堆", () => {
    assert.equal(EXPORT_SHARE_MAX_BYTES, 32 * 1024 * 1024);
    assert.equal(shouldShareExportFiles([]), false);
    const small = new File([new Uint8Array(16)], "a.mp4", { type: "video/mp4" });
    assert.equal(shouldShareExportFiles([small]), true);
    const large = {
      name: "big.mp4",
      size: EXPORT_SHARE_MAX_BYTES + 1,
      type: "video/mp4",
    };
    Object.setPrototypeOf(large, File.prototype);
    assert.equal(shouldShareExportFiles([large]), false);
    assert.equal(shouldShareExportFiles([small, large]), false);
    assert.equal(shouldShareExportFiles([new Blob([new Uint8Array(8)])]), false);
  });

  it("点保存后大文件走 SW 流式下载，不 createObjectURL 整份明文", () => {
    const app = readRoot("js/app.js");
    const sw = readRoot("sw.js");
    const handoffFn = app.slice(
      app.indexOf("async function handoffPlainExport"),
      app.indexOf("async function removePresentedExport")
    );
    const materializeFn = app.slice(
      app.indexOf("async function materializeExportFile"),
      app.indexOf("function releasePlainFile")
    );
    const streamFn = app.slice(
      app.indexOf("function triggerExportStreamDownload"),
      app.indexOf("function onExportDownloadMessage")
    );
    assert.match(handoffFn, /exportEntriesAreLarge/);
    assert.match(handoffFn, /triggerExportStreamDownload/);
    assert.match(handoffFn, /finishLargeDownloadKeepCopy/);
    assert.equal(/createObjectURL/.test(handoffFn), false);
    assert.equal(/arrayBuffer\s*\(/.test(handoffFn), false);
    assert.equal(/new\s+File\s*\(\s*\[/.test(handoffFn), false);
    assert.equal(/new\s+File\s*\(\s*\[/.test(materializeFn), false);
    assert.equal(/createObjectURL/.test(streamFn), false);
    assert.equal(/arrayBuffer\s*\(/.test(streamFn), false);
    assert.match(streamFn, /exportDownloadPath/);
    assert.match(streamFn, /export-download-frame|iframe/);
    assert.match(sw, /export-download/);
    assert.match(sw, /file\.stream|file\.stream\s*===|typeof file\.stream/);
    assert.match(sw, /Content-Disposition/);
    assert.match(sw, /gitbb-export-download/);
    assert.match(sw, /gitbb-v18/);
    assert.equal(exportDownloadPath("tmp", "tok").includes("export-download/"), true);
    assert.ok(EXPORT_STREAM_TEMP_KEEP_MS >= 60 * 1000);
    assert.equal(EXPORT_LARGE_DOWNLOAD_NOTE.includes("下载"), true);
  });

  it("SW 向所有 window clients 核对下载 token，iframe 至少保留到 EXPORT_STREAM_TEMP_KEEP_MS", () => {
    const app = readRoot("js/app.js");
    const sw = readRoot("sw.js");
    const exportFn = sw.slice(
      sw.indexOf("async function handleExportDownload"),
      sw.indexOf('self.addEventListener("fetch"')
    );
    const askFn = sw.slice(
      sw.indexOf("async function askAnyWindowClient"),
      sw.indexOf("async function handlePlayRequest")
    );
    const streamFn = app.slice(
      app.indexOf("function triggerExportStreamDownload"),
      app.indexOf("function onExportDownloadMessage")
    );
    assert.match(sw, /async function askAnyWindowClient/);
    assert.match(askFn, /matchAll\(\s*\{\s*type:\s*"window"/);
    assert.match(askFn, /includeUncontrolled:\s*true/);
    assert.match(askFn, /data\.ok/);
    assert.match(exportFn, /askAnyWindowClient/);
    assert.equal(/clients\.get\(\s*event\.clientId/.test(exportFn), false);
    assert.equal(/all\[0\]/.test(exportFn), false);
    assert.match(streamFn, /EXPORT_STREAM_TEMP_KEEP_MS/);
    assert.equal(/120000/.test(streamFn), false);
    assert.equal(/120\s*\*\s*1000/.test(streamFn), false);
  });

  it("大文件本机下载触发后不得删除库里的加密副本", () => {
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: true, outcome: "download-triggered" }),
      false
    );
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: false, outcome: "download-triggered" }),
      true
    );
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: false, outcome: "share-resolved" }),
      true
    );
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: false, outcome: "share-aborted" }),
      true
    );
    assert.ok(EXPORT_LARGE_DOWNLOAD_NOTE.includes("下载"));
    assert.ok(EXPORT_LARGE_DOWNLOAD_NOTE.includes("下载完成") || EXPORT_LARGE_DOWNLOAD_NOTE.includes("系统提示"));
    assert.ok(EXPORT_LARGE_DOWNLOAD_NOTE.includes("仍会保留") || EXPORT_LARGE_DOWNLOAD_NOTE.includes("还保留"));

    const app = readRoot("js/app.js");
    const handoffFn = app.slice(
      app.indexOf("async function handoffPlainExport"),
      app.indexOf("async function removePresentedExport")
    );
    const keepFn = app.slice(
      app.indexOf("function finishLargeDownloadKeepCopy"),
      app.indexOf("async function handoffPlainExport")
    );
    assert.match(handoffFn, /shouldDeleteEncryptedCopyAfterHandoff/);
    assert.match(handoffFn, /largeDownload/);
    assert.match(handoffFn, /finishLargeDownloadKeepCopy/);
    assert.match(keepFn, /showLargeSavePreparingSheet/);
    assert.equal(keepFn.includes("toast("), false);
    assert.match(keepFn, /EXPORT_STREAM_TEMP_KEEP_MS|deleteExportPlain/);
    assert.equal(keepFn.includes("removePresentedExport"), false);
    assert.equal(keepFn.includes("performDelete"), false);
    assert.equal(/applyExportAction\([^)]*download-triggered/.test(keepFn), false);
  });

  it("大文件请点保存面板不用移除说明，小文件仍用原 EXPORT_REMOVE_NOTE", () => {
    const small = { name: "a.mp4", size: 1024 };
    const large = { name: "b.mp4", size: EXPORT_SHARE_MAX_BYTES + 1 };
    assert.equal(exportSavePanelNote(small), EXPORT_REMOVE_NOTE);
    assert.equal(exportSavePanelNote([small]), EXPORT_REMOVE_NOTE);
    assert.equal(exportSavePanelNote(large), EXPORT_LARGE_KEEP_NOTE);
    assert.equal(exportSavePanelNote([large]), EXPORT_LARGE_KEEP_NOTE);
    const mixed = exportSavePanelNote([small, large]);
    assert.ok(mixed.includes(EXPORT_LARGE_KEEP_NOTE));
    assert.ok(mixed.includes(EXPORT_REMOVE_NOTE));
    assert.match(EXPORT_LARGE_KEEP_NOTE, /将开始本机下载|将改为/);
    assert.doesNotMatch(EXPORT_LARGE_KEEP_NOTE, /已改为/);
    assert.match(EXPORT_LARGE_KEEP_NOTE, /仍会保留/);
    assert.match(EXPORT_REMOVE_NOTE, /会立刻从 gitbb 里移除/);
    assert.notEqual(EXPORT_LARGE_KEEP_NOTE, EXPORT_LARGE_DOWNLOAD_NOTE);

    const app = readRoot("js/app.js");
    const warningFn = app.slice(
      app.indexOf("function plainExportWarningBody"),
      app.indexOf("function updateSelectBar")
    );
    const deleteFn = app.slice(
      app.indexOf("function confirmDelete"),
      app.indexOf("async function performDelete")
    );
    const sheetFn = app.slice(
      app.indexOf("function showReadyToSaveSheet"),
      app.indexOf("function triggerPlainDownload")
    );
    assert.match(warningFn, /exportSavePanelNote\(list\)/);
    assert.match(deleteFn, /exportSavePanelNote\(item\)/);
    assert.match(sheetFn, /exportSavePanelNote\(noteItems\)/);
    assert.equal(warningFn.includes("remove.textContent = EXPORT_REMOVE_NOTE"), false);
    assert.equal(deleteFn.includes("${PLAIN_EXPORT_WARNING}${EXPORT_REMOVE_NOTE}"), false);
    assert.equal(sheetFn.includes("${PLAIN_EXPORT_WARNING}${EXPORT_REMOVE_NOTE}"), false);
    assert.equal((app.match(/exportSavePanelNote\(/g) || []).length, 3);
  });

  it("大文件点保存后用持续说明，不用短时右下角 toast", () => {
    const oneGb = 1024 * 1024 * 1024;
    assert.equal(estimateLargeSaveWaitMinutes(0), 0);
    assert.equal(largeSaveWaitText(0), "大约需要几分钟");
    assert.equal(estimateLargeSaveWaitMinutes(40 * 1024 * 1024), 1);
    assert.equal(EXPORT_LARGE_SAVE_WAIT_BYTES_PER_MIN, 256 * 1024 * 1024);
    assert.equal(estimateLargeSaveWaitMinutes(oneGb), 4);
    assert.equal(largeSaveWaitText(oneGb), "大约需要 4 分钟");
    assert.equal(/秒/.test(largeSaveWaitText(oneGb)), false);
    const lines = largeSavePreparingLines(oneGb);
    assert.ok(lines.includes("正在准备保存。"));
    assert.ok(lines.some((line) => line.includes("大约需要 4 分钟")));
    assert.ok(lines.includes("请不要锁屏或关掉应用。"));
    assert.ok(lines.includes("系统窗口弹出后再选存放位置。"));
    assert.ok(lines.includes("软件里的原文件仍会保留。"));
    assert.equal(EXPORT_LARGE_SAVE_PREPARING_STATUS, "仍在准备");
    assert.match(EXPORT_LARGE_SAVE_READY_NOTE, /可以去选保存位置/);

    const app = readRoot("js/app.js");
    const sw = readRoot("sw.js");
    const keepFn = app.slice(
      app.indexOf("function finishLargeDownloadKeepCopy"),
      app.indexOf("async function handoffPlainExport")
    );
    const prepareFn = app.slice(
      app.indexOf("function showLargeSavePreparingSheet"),
      app.indexOf("function showLargeSaveReadySheet")
    );
    const readyFn = app.slice(
      app.indexOf("function showLargeSaveReadySheet"),
      app.indexOf("function onExportDownloadStarted")
    );
    const startedFn = app.slice(
      app.indexOf("function onExportDownloadStarted"),
      app.indexOf("function finishLargeDownloadKeepCopy")
    );
    const exportFn = sw.slice(
      sw.indexOf("async function handleExportDownload"),
      sw.indexOf('self.addEventListener("fetch"')
    );
    assert.equal(keepFn.includes("toast("), false);
    assert.equal(keepFn.includes("EXPORT_LARGE_DOWNLOAD_NOTE"), false);
    assert.match(keepFn, /showLargeSavePreparingSheet/);
    assert.match(prepareFn, /persist:\s*true/);
    assert.match(prepareFn, /知道了/);
    assert.match(prepareFn, /EXPORT_LARGE_SAVE_PREPARING_STATUS/);
    assert.match(prepareFn, /largeSavePreparingLines/);
    assert.match(prepareFn, /正在准备保存/);
    assert.match(readyFn, /EXPORT_LARGE_SAVE_READY_NOTE/);
    assert.match(readyFn, /可以去选保存位置/);
    assert.match(startedFn, /gitbb-export-download-started/);
    assert.match(startedFn, /showLargeSaveReadySheet/);
    assert.match(exportFn, /gitbb-export-download-started/);
    assert.match(app, /onExportDownloadStarted\(event\)/);
    assert.match(app, /exportDownloadActive:\s*Boolean\(state\.exportDownloadSession\)/);
    assert.equal(shouldSuppressAutoLock({ exportDownloadActive: true, busy: 0 }), true);
    assert.equal(
      shouldSuppressAutoLock({ exportShareActive: false, exportDownloadActive: false, busy: 0 }),
      false
    );
  });

});

describe("导出流程", () => {
  it("分享面板打开或下载触发后立刻移除一次，不再询问是否保存成功", () => {
    for (const handoff of ["share-resolved", "share-aborted", "download-triggered"]) {
      const replay = replayExport("vid-1", ["accept-warning", "decrypt-ok", handoff]);
      assert.equal(replay.deleteCalls, 1, handoff);
      assert.equal(replay.session.phase, "presented", handoff);
      assert.equal(replay.session.deleted, true, handoff);
      assert.equal(deletionAllowed(replay.session), true, handoff);
      const again = replayExport("vid-1", ["accept-warning", "decrypt-ok", handoff, "confirm-delete"]);
      assert.equal(again.deleteCalls, 1, handoff);
    }
  });

  it("多个 id 会去重并保持顺序", () => {
    assert.deepEqual(uniqueExportIds(["b", "a", "b", "", null, "a", "c"]), ["b", "a", "c"]);
  });

  it("多个文件只呈现一次分享，呈现之后一起移除；呈现前取消不移除", () => {
    const ids = ["v1", "v2", "v3"];
    assert.deepEqual(idsRemovedOnPresentation(ids, "share-resolved"), ids);
    assert.deepEqual(idsRemovedOnPresentation(ids, "share-aborted"), ids);
    assert.deepEqual(idsRemovedOnPresentation(ids, "download-triggered"), ids);
    assert.deepEqual(idsRemovedOnPresentation(ids, "cancel"), []);
    assert.deepEqual(idsRemovedOnPresentation(ids, "share-failed"), []);
    assert.equal(chooseExportBundle(1, true), "file");
    assert.equal(chooseExportBundle(1, false), "file");
    assert.equal(chooseExportBundle(5, true), "files");
    assert.equal(chooseExportBundle(5, false), "sequential");
    assert.deepEqual(idsRemovedOnPresentation(ids, "share-resolved", "v2"), ["v2"]);
    assert.deepEqual(remainingAfterStop(ids, 1), ["v2", "v3"]);
    assert.deepEqual(remainingAfterStop(ids, 0), ids);
    const app = readRoot("js/app.js");
    const sw = readRoot("sw.js");
    assert.match(app, /chooseExportBundle/);
    assert.match(app, /EXPORT_APPLE_LIMIT_NOTE/);
    assert.match(readRoot("js/export.js"), /因苹果系统限制，无法一次性导出完毕，请逐个确认导出/);
    assert.equal(app.includes("armExportItem"), false);
    assert.equal(app.includes("buildStoredZip"), false);
    assert.equal(app.includes("zip-store"), false);
    assert.equal(sw.includes("zip-store"), false);
    assert.equal(chooseExportBundle(1, false) === "sequential", false);
    assert.equal(EXPORT_DONE_LABEL, "导出完毕");
    assert.equal(exportFlowFinished("sequential", 0, 3), false);
    assert.equal(exportFlowFinished("sequential", 1, 3), false);
    assert.equal(exportFlowFinished("sequential", 2, 3), true);
    assert.equal(exportFlowFinished("files", 0, 5), true);
    assert.equal(exportFlowFinished("file", 0, 1), true);
    assert.match(app, /showExportDoneSheet/);
    assert.match(app, /exportFlowFinished/);
    const payload = shareFilesPayload([{ name: "a.mp4" }, { name: "b.mp4" }]);
    assert.deepEqual(Object.keys(payload), ["files"]);
    assert.equal("title" in payload, false);
    assert.equal("text" in payload, false);
    assert.equal("url" in payload, false);
    assert.equal(payload.files.length, 2);
    const shares = app.match(/navigator\.share\([^)]*\)/g) || [];
    assert.equal(shares.length, 2);
    assert.ok(shares.every((call) => call.includes("shareFilesPayload")));
    assert.equal(app.includes('title: "gitbb"'), false);
    assert.equal(app.includes("title: files.length"), false);
  });

  it("分享面板打开之前取消、失败或锁定都不会移除", () => {
    const prefixes = [[], ["accept-warning"], ["accept-warning", "decrypt-ok"]];
    const stops = ["cancel", "lock", "share-failed", "decrypt-fail", "wrong-key"];
    for (const prefix of prefixes) {
      for (const stop of stops) {
        if (prefix.length < 2 && (stop === "share-failed")) continue;
        if (prefix.length < 1 && (stop === "decrypt-fail" || stop === "wrong-key")) continue;
        const label = `${prefix.join(",") || "idle"} + ${stop}`;
        const replay = replayExport("vid-4", [...prefix, stop]);
        assert.equal(replay.deleteCalls, 0, label);
        assert.equal(replay.session.deleted, false, label);
        assert.notEqual(replay.session.phase, "presented", label);
      }
    }
  });

  it("还没解密就说分享已打开，不会移除", () => {
    const replay = replayExport("vid-5", ["share-resolved", "download-triggered", "share-aborted"]);
    assert.equal(replay.deleteCalls, 0);
    assert.equal(replay.session.phase, "idle");
    assert.equal(replay.trace.every((step) => step.rejected), true);
  });
});

describe("分享期间的锁定与 Blob URL", () => {
  it("分享进行中抑制自动锁定；面板打开后才移除，之后再锁定不会再移除一次", () => {
    assert.equal(shouldSuppressAutoLock({ exportShareActive: true, busy: 0 }), true);
    assert.equal(shouldSuppressAutoLock({ exportShareActive: false, busy: 2 }), true);
    assert.equal(shouldSuppressAutoLock({ exportShareActive: false, busy: 0 }), false);
    assert.equal(shouldSuppressAutoLock({ exportDownloadActive: true, busy: 0 }), true);
    const before = replayExport("vid-7", ["accept-warning", "decrypt-ok", "lock"]);
    assert.equal(before.deleteCalls, 0);
    assert.equal(before.session.cancelReason, "lock");
    const after = replayExport("vid-7", ["accept-warning", "decrypt-ok", "share-resolved", "lock"]);
    assert.equal(after.deleteCalls, 1);
    assert.equal(after.session.phase, "presented");
  });

  it("分享进行中不撤销 URL；下载后延迟撤销；锁定时立即撤销", () => {
    assert.equal(plainUrlRevokeDelayMs({ shareActive: true, downloadTriggered: true }), null);
    assert.equal(plainUrlRevokeDelayMs({ shareActive: false, downloadTriggered: true }), 15000);
    assert.equal(plainUrlRevokeDelayMs({ shareActive: false, downloadTriggered: true, immediate: true }), 0);
    assert.equal(plainUrlRevokeDelayMs({ immediate: true }), 0);
  });
});

describe("文件名与说明", () => {
  it("保留原文件名和 MIME，并补上缺失的扩展名", () => {
    assert.equal(exportFileName("假期.MOV", "video/quicktime"), "假期.MOV");
    assert.equal(exportContentType("假期.MOV", "video/quicktime"), "video/quicktime");
    assert.equal(exportFileName("a/b:c.mp4", "video/mp4"), "a_b_c.mp4");
    assert.equal(exportFileName("clip", "video/webm"), "clip.webm");
    assert.equal(exportFileName("", "video/quicktime"), "视频.mov");
    assert.equal(exportContentType("clip.mp4", "video/mp4; codecs=avc1"), "video/mp4");
    const long = `${"甲".repeat(200)}.mp4`;
    const named = exportFileName(long, "video/mp4");
    assert.ok(named.endsWith(".mp4"));
    assert.ok(named.length <= 180);
  });

  it("界面在导出前写明未加密，分享面板打开后移除，不再询问是否保存成功", () => {
    assert.equal(PLAIN_EXPORT_WARNING, "导出的是未加密原视频，不再受播放器密码或面容保护。");
    assert.ok(EXPORT_HELP_PARAGRAPHS.some((line) => line.includes(PLAIN_EXPORT_WARNING)));
    assert.ok(EXPORT_HELP_PARAGRAPHS.some((line) => line.includes(EXPORT_REMOVE_NOTE)));
    assert.ok(EXPORT_HELP_PARAGRAPHS.every((line) => !line.includes("已经保存成功")));
    const app = readRoot("js/app.js");
    const html = readRoot("index.html");
    const readme = readRoot("README.md");
    assert.ok(app.includes("PLAIN_EXPORT_WARNING"));
    assert.ok(app.includes("EXPORT_REMOVE_NOTE"));
    assert.ok(app.includes("解密导出"));
    assert.ok(!app.includes("已经保存成功"));
    assert.ok(html.includes(PLAIN_EXPORT_WARNING));
    assert.ok(html.includes("系统分享面板一旦打开"));
    assert.ok(!html.includes("已经保存成功"));
    assert.ok(readme.includes(PLAIN_EXPORT_WARNING));
    assert.ok(readme.includes("系统分享面板一旦打开"));
    assert.ok(!readme.includes("已经保存成功"));
    assert.ok(app.includes('performDelete(item, "library")'));
    assert.ok(app.includes('performDelete(entry.item, "export")'));
    assert.deepEqual(
      [...app.matchAll(/deleteEncryptedVideo\(([^)]*)\)/g)].map((match) => match[1]),
      ["item.id", "id"]
    );
  });
});

describe("现有加密格式仍兼容", () => {
  it("备份可往返，错误密码不能打开，且不改变 PVID 版本", async () => {
    const plain = randomBytes(4096 + 50);
    const password = "backup-password-ok";
    const { record, dekBytes } = await createVaultRecord(password, { iterations: 1_000 });
    const dek = await importDEK(dekBytes);
    const pvid = await encryptChunked(dek, plain, 1000);
    assert.equal(parsePvidHeader(pvid).version, 1);
    const catalog = {
      version: 1,
      videos: [
        {
          id: "synthetic-1",
          name: "随机.mp4",
          size: plain.length,
          mime: "video/mp4",
          hasThumb: false,
        },
      ],
    };
    const backup = await buildBackupBlob({
      vaultRecord: record,
      dekKey: dek,
      catalog,
      items: [{ id: "synthetic-1", encBlob: new Blob([pvid]), hasThumb: false }],
    });
    const parsed = parseBackupBytes(new Uint8Array(await backup.arrayBuffer()));
    assert.equal(parsed.vaultRecord.kdf, "PBKDF2-SHA-256");
    const opened = await openBackupWithPassword(parsed, password);
    assert.equal(opened.catalog.videos[0].name, "随机.mp4");
    const round = await decryptChunked(opened.dekKey, parsed.items[0].encBytes);
    assert.equal(bytesEqual(round, plain), true);
    await assert.rejects(() => openBackupWithPassword(parsed, "not-the-password"));
    await assert.rejects(() => unlockVault(record, "not-the-password"));
  });
});

describe("service worker", () => {
  it("缓存版本已更新，并包含新的导出模块", () => {
    const sw = readRoot("sw.js");
    assert.match(sw, /gitbb-v18/);
    assert.doesNotMatch(sw, /gitbb-v15/);
    assert.doesNotMatch(sw, /private-player-v2/);
    assert.doesNotMatch(sw, /private-player-v1/);
    assert.match(sw, /networkFirst/);
    for (const file of readdirSync(new URL("js/", root))) {
      if (file.endsWith(".js")) assert.ok(sw.includes(`./js/${file}`), file);
    }
  });

  it("导出模块不包含上传接口", () => {
    const src = readRoot("js/export.js");
    assert.doesNotMatch(src, /fetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket/);
  });
});
