import assert from "node:assert/strict";
import { openAsBlob, readFileSync, readdirSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createContext, runInContext } from "node:vm";

import { buildBackupBlob, openBackupWithPassword, parseBackupBytes } from "../js/backup.js";
import {
  createVaultRecord,
  decryptChunked,
  decryptPvidBlob,
  decryptPvidRange,
  decryptPvidToWritable,
  encryptBlobChunked,
  encryptChunk,
  encryptChunked,
  importDEK,
  parsePvidHeader,
  encodePvidHeader,
  DECRYPT_BLOB_MAX_BYTES,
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
  EXPORT_APPLE_LIMIT_NOTE,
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
  EXPORT_LARGE_SAVE_TO_FILES_HINT,
  exportLargeDownloadMime,
  EXPORT_STREAM_TEMP_KEEP_MS,
  largePlainKeepMs,
  EXPORT_WINDOW_BYTES,
  EXPORT_QUEUE_WINDOWS,
  EXPORT_START_TIMEOUT_MS,
  createRateMeter,
  reduceExportStream,
  exportStreamStatusLines,
  syntheticPlainBytes,
  shouldShareExportFiles,
  shouldDeleteEncryptedCopyAfterHandoff,
  shouldOfferHandoffEscape,
  exportSavePanelNote,
  exportConfirmText,
  exportDownloadPath,
  exportDownloadCoversFile,
  takeExportRequest,
  exportSkipsFullPlaintext,
  largeExportDelivery,
  exportNavigationStoresPlaintext,
  EXPORT_FULL_PLAIN_MAX_BYTES,
  byteWindow,
  MSG_EXPORT_OPEN,
  MSG_EXPORT_RANGE,
} from "../js/export.js";
import {
  exportByteRange,
  planExportByteResponse,
  exportWindows,
  nextExportWindow,
  pvidChunkLayout,
} from "../js/stream-play.js";
import { exportPlainFallback, MEMORY_FALLBACK_MAX_BYTES, staleAppCacheNames } from "../js/storage.js";
const root = new URL("..", import.meta.url);

function readRoot(path) {
  return readFileSync(new URL(path, root), "utf8");
}

function extractTopLevelFunction(src, name) {
  // 主线工作树检出为 CRLF，先统一成 LF 再按 "\n}\n" 找函数结束。
  const text = String(src).replace(/\r\n?/g, "\n");
  const re = new RegExp(`^(?:async\\s+)?function\\s+${name}\\s*\\(`, "m");
  const m = re.exec(text);
  if (!m) throw new Error(`找不到顶层函数 ${name}`);
  const end = text.indexOf("\n}\n", m.index);
  if (end < 0) throw new Error(`函数 ${name} 没有结束`);
  return text.slice(m.index, end + 3);
}

function plainFileStandIn(size) {
  return {
    size,
    name: "synthetic.mp4",
    slice(_start, _end, type) {
      return new Blob([], { type: type || "application/octet-stream" });
    },
  };
}

/** 执行 app.js 里真正的 confirmLargeExportShare / removeTransferredLargeExport / performDelete。 */
async function runAppBlobSave(plainSize, options = {}) {
  const app = readRoot("js/app.js");
  const hasMore = options.hasMore === true;
  const item = { id: "vid-save", name: "synthetic.mp4", size: plainSize };
  const nextItem = { id: "vid-next", name: "next.mp4", size: plainSize };
  const state = {
    unlocked: true,
    dekKey: {},
    handoffDismissed: false,
    plainExport: null,
    exportBatch: hasMore ? { ids: [item.id, nextItem.id], index: 0 } : null,
    exportStream: {
      sid: "sid-save",
      token: "tok-save",
      state: "ready",
      streamDownload: false,
      plainFile: plainFileStandIn(plainSize),
      plainSize,
      fileName: "synthetic.mp4",
      item,
      videoId: item.id,
      libraryRemoved: false,
      libraryRemoveStarted: false,
      saveConfirmed: false,
      downloadUrls: [],
      tempPlainId: "temp-save",
    },
    catalog: { videos: hasMore ? [item, nextItem] : [item] },
  };
  const created = [];
  const clicks = [];
  const scheduled = [];
  const deletedTemps = [];
  let continued = false;
  const sandbox = {
    state,
    created,
    clicks,
    document: {
      createElement(tag) {
        created.push(tag);
        const el = {
          href: "",
          download: "",
          rel: "",
          className: "",
          target: "",
          name: "",
          title: "",
          style: {},
          isConnected: true,
          setAttribute() {},
          append() {},
          click() {
            if (tag !== "a") return;
            if (options.clickThrows) throw new Error("click failed");
            clicks.push({ href: el.href, download: el.download, target: el.target });
          },
          remove() {},
        };
        return el;
      },
      body: { append() {} },
    },
    URL: {
      createObjectURL() {
        return "blob:synthetic-save";
      },
      revokeObjectURL() {},
    },
    navigator: {},
    setTimeout(fn, ms) {
      scheduled.push({ fn, ms });
      return scheduled.length;
    },
    clearTimeout() {},
    largeExportDelivery,
    shouldShareExportFiles,
    shouldDeleteEncryptedCopyAfterHandoff,
    exportLargeDownloadMime,
    exportFailText() {
      return "";
    },
    largePlainKeepMs,
    toast() {},
    bumpActivity() {},
    renderExportStreamSheet() {},
    applyExportStreamEvent(event) {
      state.exportStream = { ...state.exportStream, lastEvent: event?.type || null };
    },
    hasMoreExportBatch() {
      return hasMore;
    },
    releaseExportStreamTransport() {},
    maybeShowAppUpdate() {},
    continueLargeExportBatch: async () => {
      continued = true;
    },
    releaseDownloadUrls() {},
    beginBusy() {},
    endBusy() {},
    deletionAllowed() {
      return false;
    },
    deleteEncryptedVideo: async () => {},
    deleteEncryptedThumb: async () => {},
    persistCatalog: async () => {},
    renderLibrary() {},
    deleteExportPlain: async (id) => {
      deletedTemps.push(id);
    },
    exportDownloadPath,
    ensureExportDownloadFrame() {
      throw new Error("这一档不应该创建隐藏下载框架");
    },
    EXPORT_START_TIMEOUT_MS,
  };
  sandbox.globalThis = sandbox;
  const context = createContext(sandbox);
  const source = [
    extractTopLevelFunction(app, "performDelete"),
    extractTopLevelFunction(app, "removeTransferredLargeExport"),
    extractTopLevelFunction(app, "endExportStreamSession"),
    extractTopLevelFunction(app, "confirmLargeExportShare"),
    "resultPromise = confirmLargeExportShare();",
  ].join("\n");
  runInContext(source, context);
  await sandbox.resultPromise;
  return {
    videos: state.catalog.videos.map((video) => video.id),
    clicks,
    created,
    libraryRemoved: Boolean(state.exportStream?.libraryRemoved),
    scheduled,
    deletedTemps,
    continued,
  };
}

/** 两个不超过 32MB 的合成文件：逐个分享，分享开始后只删当前这一个。 */
async function runAppSmallHandoff({ shareImpl = null, times = 1 } = {}) {
  const app = readRoot("js/app.js");
  const a = { id: "v1", name: "a.mp4", size: 1200, mime: "video/mp4" };
  const b = { id: "v2", name: "b.mp4", size: 1400, mime: "video/mp4" };
  const fileA = new File([new Uint8Array(16)], "a.mp4", { type: "video/mp4" });
  const fileB = new File([new Uint8Array(16)], "b.mp4", { type: "video/mp4" });
  const ready = (id) => {
    const accepted = applyExportAction(createExportSession(id), { type: "accept-warning" });
    return applyExportAction(accepted.session, { type: "decrypt-ok" }).session;
  };
  const state = {
    unlocked: true,
    dekKey: {},
    exportGen: 1,
    exportShareActive: false,
    exportBatch: { ids: ["v1", "v2"], index: 0 },
    handoffDismissed: false,
    catalog: { videos: [a, b] },
    plainExport: {
      gen: 1,
      mode: "sequential",
      index: 0,
      sharing: false,
      downloadTriggered: false,
      url: null,
      entries: [
        { item: a, session: ready("v1"), file: fileA, plainReady: true, exportName: "a.mp4", exportMime: "video/mp4" },
        { item: b, session: ready("v2"), file: fileB, plainReady: true, exportName: "b.mp4", exportMime: "video/mp4" },
      ],
    },
  };
  const shared = [];
  const nextDecrypt = [];
  const sandbox = {
    state,
    navigator: {
      share: async (payload) => {
        if (shareImpl) await shareImpl(payload);
        shared.push(payload.files.map((file) => file.name));
      },
      canShare() {
        return true;
      },
    },
    toast() {},
    beginBusy() {},
    endBusy() {},
    showReadyToSaveSheet() {},
    showExportDoneSheet() {},
    decryptExportEntry: async (index) => {
      nextDecrypt.push(index);
    },
    releasePlainFile() {},
    deleteExportPlain: async () => {},
    deleteEncryptedVideo: async () => {},
    deleteEncryptedThumb: async () => {},
    persistCatalog: async () => {},
    renderLibrary() {},
    shouldShareExportFiles,
    shouldDeleteEncryptedCopyAfterHandoff,
    shareFilesPayload,
    applyExportAction,
    deletionAllowed,
    exportFlowFinished,
    EXPORT_SHARE_MAX_BYTES,
    EXPORT_APPLE_LIMIT_NOTE,
    exportStillCurrent(gen) {
      return Boolean(state.unlocked && state.dekKey && state.plainExport && state.plainExport.gen === gen);
    },
    startLargeExportStream: async () => {
      throw new Error("小文件不应改走大文件保存");
    },
    abortPlainExport() {},
  };
  sandbox.globalThis = sandbox;
  const context = createContext(sandbox);
  const source = [
    extractTopLevelFunction(app, "exportEntryPlainReady"),
    extractTopLevelFunction(app, "materializeExportFile"),
    extractTopLevelFunction(app, "filesForHandoff"),
    extractTopLevelFunction(app, "exportEntriesAreLarge"),
    extractTopLevelFunction(app, "canShareFiles"),
    extractTopLevelFunction(app, "performDelete"),
    extractTopLevelFunction(app, "removePresentedExport"),
    extractTopLevelFunction(app, "handoffPlainExport"),
  ].join("\n");
  runInContext(source, context);
  const steps = [];
  for (let i = 0; i < times; i += 1) {
    runInContext("resultPromise = handoffPlainExport(1);", context);
    await sandbox.resultPromise;
    steps.push({
      videos: Array.from(state.catalog.videos, (video) => String(video.id)),
      shared: shared.map((names) => Array.from(names, (name) => String(name))),
      nextDecrypt: Array.from(nextDecrypt),
      index: state.plainExport?.index ?? null,
    });
    if (!state.plainExport) break;
  }
  return steps;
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

  it("32MB 以下的导出只放在内存里，不再写 OPFS 明文", () => {
    const app = readRoot("js/app.js");
    const cryptoSrc = readRoot("js/crypto.js");
    const storageSrc = readRoot("js/storage.js");
    assert.match(cryptoSrc, /export async function decryptPvidToWritable/);
    assert.match(storageSrc, /export async function writeExportPlain/);
    assert.match(storageSrc, /export async function readExportPlain/);
    assert.match(storageSrc, /export async function deleteExportPlain/);
    assert.match(storageSrc, /sanitizeExportFileName/);
    assert.match(app, /tempPlainId|startLargeExportStream/);
    assert.match(app, /materializeExportFile/);
    const fn = app.slice(app.indexOf("async function decryptExportEntry"), app.indexOf("function showReadyToSaveSheet"));
    assert.match(fn, /decryptPvidBlob/);
    assert.match(fn, /new File\(/);
    assert.match(fn, /plainReady\s*=\s*true/);
    assert.equal(fn.includes("writeExportPlain"), false);
    assert.equal(fn.includes("decryptPvidToWritable"), false);
    assert.equal(/await\s+readExportPlain/.test(fn), false);
    const guardAt = fn.indexOf("isLargeExportItem(entry.item)");
    const blobAt = fn.indexOf("decryptPvidBlob");
    assert.ok(guardAt >= 0 && blobAt > guardAt);
  });

  it("小文件在解密时放进内存 File，点保存不再读 OPFS，也不把整段再拷一遍", () => {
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
    assert.match(decryptFn, /new File\(/);
    assert.match(app, /exportEntryPlainReady/);
    assert.match(handoffFn, /filesForHandoff/);
    assert.match(materializeFn, /readExportPlain/);
    assert.equal(/new\s+File\s*\(\s*\[/.test(materializeFn), false);
    assert.equal(/arrayBuffer\s*\(/.test(materializeFn), false);
    assert.match(app, /link\.download\s*=\s*downloadName/);
  });

  it("问题 11：filesForHandoff 真实存在，点保存经 materialize 取暂存 File/Blob", async () => {
    const app = readRoot("js/app.js");
    // 定义必须存在（此前只调用、未定义，点击 keepOpen 按钮静默 ReferenceError）。
    const defs = app.match(/^(?:async\s+)?function\s+filesForHandoff\s*\(/gm) || [];
    assert.equal(defs.length, 1);
    const filesFn = extractTopLevelFunction(app, "filesForHandoff");
    assert.match(filesFn, /await\s+materializeExportFile\(entry\)/);
    assert.equal(/new\s+File\s*\(/.test(filesFn), false);
    assert.equal(/arrayBuffer\s*\(/.test(filesFn), false);

    const handoffFn = extractTopLevelFunction(app, "handoffPlainExport");
    assert.match(handoffFn, /await\s+filesForHandoff\(exp\)/);
    const materializeFn = extractTopLevelFunction(app, "materializeExportFile");
    assert.equal(/new\s+File\s*\(/.test(materializeFn), false);
    assert.equal(/arrayBuffer\s*\(/.test(materializeFn), false);

    // CRLF 场景（主线工作树检出）：同一源码转成 CRLF 后仍能抽出函数并跑通。
    const appCrlf = app.replace(/\r?\n/g, "\r\n");
    assert.ok(appCrlf.includes("\r\n}\r\n"));
    for (const fnName of ["filesForHandoff", "materializeExportFile", "exportEntryPlainReady", "handoffPlainExport"]) {
      assert.equal(extractTopLevelFunction(appCrlf, fnName), extractTopLevelFunction(app, fnName));
    }

    // keepOpen 按钮出错时要 toast，不再静默「点了没反应」。
    const sheetFn = extractTopLevelFunction(app, "openSheet");
    const keepOpenBranch = sheetFn.slice(sheetFn.indexOf("if (action.keepOpen)"), sheetFn.indexOf("const run = action.onClick"));
    assert.match(keepOpenBranch, /try\s*\{[\s\S]*await\s+action\.onClick\?\.\(\)[\s\S]*\}\s*catch[\s\S]*toast\(/);

    // 行为：两个合计 <10MB 的小视频，一次分享时一起取；逐个模式只取当前一个。
    const stagedA = new File([randomBytes(3 * 1024)], "a.mp4", { type: "video/mp4" });
    const stagedB = new Blob([randomBytes(2 * 1024)], { type: "video/mp4" });
    const store = new Map([
      ["t-a", stagedA],
      ["t-b", stagedB],
    ]);
    const reads = [];
    const run = new Function(
      "readExportPlain",
      [
        extractTopLevelFunction(app, "exportEntryPlainReady"),
        materializeFn,
        filesFn,
        "return filesForHandoff;",
      ].join("\n")
    )(async (tempId, options) => {
      reads.push([tempId, options?.fileName]);
      return store.get(tempId) || null;
    });
    const mkEntry = (tempPlainId, exportName) => ({
      tempPlainId,
      exportName,
      plainReady: true,
      file: null,
      session: { phase: "ready" },
    });
    const a = mkEntry("t-a", "a.mp4");
    const b = mkEntry("t-b", "b.mp4");
    const files = await run({ mode: "files", entries: [a, b], index: 0 });
    assert.equal(files.length, 2);
    assert.equal(files[0], stagedA);
    assert.equal(files[1], stagedB);
    assert.deepEqual(reads, [
      ["t-a", "a.mp4"],
      ["t-b", "b.mp4"],
    ]);
    const one = await run({ mode: "sequential", entries: [a, b], index: 1 });
    assert.equal(one.length, 1);
    assert.equal(one[0], stagedB);
    const memoryFile = new File([randomBytes(4)], "mem.mp4", { type: "video/mp4" });
    reads.length = 0;
    const fromMemory = await run({
      mode: "files",
      entries: [
        {
          tempPlainId: null,
          exportName: "mem.mp4",
          plainReady: true,
          file: memoryFile,
          session: { phase: "ready" },
        },
      ],
      index: 0,
    });
    assert.equal(fromMemory.length, 1);
    assert.equal(fromMemory[0], memoryFile);
    assert.deepEqual(reads, []);

    // 暂存丢失或未就绪时返回空数组，交给 handoff 提示，不抛错。
    // 已经取进内存的 File 还在；这里清掉，模拟还没取到、磁盘暂存也没了。
    a.file = null;
    b.file = null;
    store.delete("t-b");
    assert.deepEqual(await run({ mode: "files", entries: [a, b], index: 0 }), []);
    const notReady = { ...mkEntry("t-a", "a.mp4"), plainReady: false };
    assert.deepEqual(await run({ mode: "files", entries: [notReady], index: 0 }), []);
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
    assert.equal(largePlainKeepMs(0), 60_000);
    assert.equal(largePlainKeepMs(EXPORT_SHARE_MAX_BYTES), 60_000);
    assert.equal(largePlainKeepMs(EXPORT_SHARE_MAX_BYTES * 8), 8 * 15_000);
  });

  it("点保存后大文件先 OPFS 解密再下载，不 Web Share、不用 iframe/_blank", () => {
    const app = readRoot("js/app.js");
    const sw = readRoot("sw.js");
    const handoffFn = app.slice(
      app.indexOf("async function handoffPlainExport"),
      app.indexOf("async function removePresentedExport")
    );
    const streamFn = app.slice(
      app.indexOf("async function startLargeExportStream"),
      app.indexOf("async function filesForHandoff")
    );
    assert.match(handoffFn, /exportEntriesAreLarge/);
    assert.match(handoffFn, /startLargeExportStream/);
    assert.equal(/createObjectURL/.test(handoffFn), false);
    assert.equal(/createObjectURL/.test(streamFn), false);
    assert.match(streamFn, /largeExportDelivery\(header\.originalSize\)/);
    assert.match(streamFn, /decryptPvidBlob/);
    assert.match(streamFn, /writeExportPlain/);
    assert.match(streamFn, /decryptPvidToWritable/);
    assert.match(streamFn, /streamDownload\s*=\s*false/);
    assert.match(streamFn, /streamDownload\s*=\s*true/);
    assert.match(streamFn, /type:\s*"ready"/);
    assert.equal(/navigator\.share/.test(streamFn), false);
    assert.equal(/openExportStreamHandoff/.test(streamFn), false);
    assert.equal(/export-download-frame|createElement\(["']iframe["']\)/.test(streamFn), false);
    const saveFn = extractTopLevelFunction(app, "confirmLargeExportShare");
    assert.match(saveFn, /shouldShareExportFiles/);
    assert.match(saveFn, /plainFile\.slice/);
    assert.match(saveFn, /exportLargeDownloadMime/);
    assert.match(saveFn, /createObjectURL/);
    assert.match(saveFn, /link\.download/);
    assert.equal(/navigator\.share/.test(saveFn), false);
    assert.equal(/target\s*=\s*["']_blank["']/.test(saveFn), false);
    const blobBranch = saveFn.slice(saveFn.indexOf("if (!sess.plainFile)"));
    assert.equal(/createElement\(\s*["']iframe["']\s*\)/.test(blobBranch), false);
    assert.match(sw, /export-download/);
    assert.match(sw, /gitbb-v41/);
    assert.equal(exportDownloadPath("tmp", "tok").includes("export-download/"), true);
    const namedPath = exportDownloadPath("tmp", "tok", "假期.mp4");
    assert.match(namedPath, /export-download\/tmp\//);
    assert.match(namedPath, /\.mp4\?/);
    assert.equal(namedPath.includes(".html"), false);
    assert.equal(exportDownloadPath("tmp", "tok", "x.mp4.html").includes(".html.bin"), true);
  });

  it("SW 向可见页面核对并按窗口拉取明文", () => {
    const sw = readRoot("sw.js");
    const exportFn = sw.slice(
      sw.indexOf("async function handleExportDownload"),
      sw.indexOf('self.addEventListener("fetch"')
    );
    assert.match(sw, /async function askAnyWindowClient/);
    assert.match(sw, /includeUncontrolled:\s*true/);
    assert.match(exportFn, /askAnyWindowClient/);
    assert.match(exportFn, /pullExportRange/);
    assert.match(sw, /gitbb-export-range/);
    assert.match(exportFn, /ReadableStream/);
    assert.equal(/openExportPlainFile/.test(exportFn), false);
  });

  it("大文件仅在 share-resolved 后删除库里的加密副本，其它 outcome 不删", () => {
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: true, outcome: "download-triggered" }),
      false
    );
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({
        largeDownload: true,
        outcome: "download-triggered",
        userSave: true,
      }),
      true
    );
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: true, outcome: "cancelled", userSave: true }),
      false
    );
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: true, outcome: "complete" }),
      false
    );
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: true, outcome: "transferred" }),
      false
    );
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: true, outcome: "share-resolved" }),
      true
    );
    for (const outcome of ["cancelled", "error", "interrupted", "failed", "lock", "start-timeout", "share-aborted"]) {
      assert.equal(
        shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: true, outcome }),
        false,
        outcome
      );
    }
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
    const app = readRoot("js/app.js");
    assert.match(app, /startLargeExportStream/);
    assert.doesNotMatch(app, /软件里的原视频会保留|原视频仍保留|软件里的原文件仍会保留/);
    assert.equal(/function finishLargeDownloadKeepCopy/.test(app), false);
  });

  it("导出说明各档同一句短文案，不再按大小叠成相反的两段", () => {
    const small = { name: "a.mp4", size: 1024 };
    const large = { name: "b.mp4", size: EXPORT_SHARE_MAX_BYTES + 1 };
    const opfs = { name: "c.mp4", size: DECRYPT_BLOB_MAX_BYTES + 1 };
    assert.equal(exportSavePanelNote(small), EXPORT_LARGE_KEEP_NOTE);
    assert.equal(exportSavePanelNote(large), EXPORT_LARGE_KEEP_NOTE);
    assert.equal(exportSavePanelNote(opfs), EXPORT_LARGE_KEEP_NOTE);
    assert.equal(exportSavePanelNote([small, large, opfs]), EXPORT_LARGE_KEEP_NOTE);
    assert.match(EXPORT_LARGE_KEEP_NOTE, /保存开始后会从 gitbb 移除/);
    assert.match(EXPORT_LARGE_KEEP_NOTE, /还没开始保存则仍留在库里/);
    assert.doesNotMatch(EXPORT_LARGE_KEEP_NOTE, /删除图标|留在 gitbb|百度网盘|仍会保留/);
    assert.notEqual(EXPORT_LARGE_KEEP_NOTE, EXPORT_LARGE_DOWNLOAD_NOTE);
    assert.match(EXPORT_REMOVE_NOTE, /会立刻从 gitbb 里移除/);

    const one = exportConfirmText({ name: "合成.mp4", size: opfs.size });
    const many = exportConfirmText([small, large]);
    assert.equal(
      one,
      "将在本机解密「合成.mp4」并交给系统保存；保存开始后会从 gitbb 移除，还没开始则仍留在库里。导出的是未加密原视频，不再受播放器密码或面容保护。"
    );
    assert.equal(
      many,
      "将在本机逐个解密这 2 个文件并交给系统保存；每保存开始一个，就从 gitbb 移除这一个。导出的是未加密原视频，不再受播放器密码或面容保护。"
    );
    assert.equal(one.split("。").filter(Boolean).length, 2);
    assert.equal(many.split("。").filter(Boolean).length, 2);
    assert.doesNotMatch(one, /删除图标|留在 gitbb|百度网盘|手动/);
    assert.doesNotMatch(many, /删除图标|留在 gitbb|百度网盘/);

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
    assert.match(warningFn, /exportConfirmText\(list\)/);
    assert.doesNotMatch(warningFn, /删除图标|百度网盘|留在 gitbb|将直接保存/);
    assert.match(deleteFn, /删除后无法恢复/);
    assert.doesNotMatch(deleteFn, /exportSavePanelNote|删除图标|PLAIN_EXPORT_WARNING/);
    assert.match(sheetFn, /保存开始后会从 gitbb 移除|保存开始后只移除这一个/);
    assert.doesNotMatch(sheetFn, /exportSavePanelNote|PLAIN_EXPORT_WARNING|因苹果系统限制/);
  });


  it("大文件改为按需解密直出：窗口函数、状态机、速率与源码守卫", () => {
    assert.equal(EXPORT_WINDOW_BYTES % (1024 * 1024), 0);
    assert.equal(EXPORT_QUEUE_WINDOWS, 2);
    assert.ok(EXPORT_START_TIMEOUT_MS >= 10000);

    assert.deepEqual(exportWindows(0, EXPORT_WINDOW_BYTES), []);
    assert.deepEqual(exportWindows(1, EXPORT_WINDOW_BYTES), [{ start: 0, endExclusive: 1 }]);
    assert.equal(nextExportWindow(0, 10, 4).endExclusive, 4);
    assert.equal(nextExportWindow(8, 10, 4).endExclusive, 10);
    assert.equal(nextExportWindow(10, 10, 4), null);

    const whole = exportByteRange(100, "");
    assert.equal(whole.start, 0);
    assert.equal(whole.end, 99);
    const suffix = exportByteRange(100, "bytes=-20");
    assert.equal(suffix.start, 80);
    assert.equal(suffix.end, 99);
    const open = exportByteRange(100, "bytes=10-");
    assert.equal(open.start, 10);
    assert.equal(open.end, 99);
    assert.equal(exportByteRange(100, "bytes=").unsatisfiable, true);

    let sess = {
      state: "preflight",
      plainSize: 1024,
      sentBytes: 0,
      attempt: 1,
      fileName: "a.mp4",
    };
    sess = reduceExportStream(sess, { type: "start", at: 1 });
    assert.equal(sess.state, "starting");
    sess = reduceExportStream(sess, { type: "started", at: 2 });
    assert.equal(sess.state, "streaming");
    sess = reduceExportStream(sess, { type: "progress", sent: 100, at: 3 });
    assert.equal(sess.sentBytes, 100);
    sess = reduceExportStream(sess, { type: "end", outcome: "complete", sent: 1024, at: 4 });
    assert.equal(sess.state, "transferred");
    sess = reduceExportStream(sess, { type: "progress", sent: 1, at: 5 });
    assert.equal(sess.state, "transferred");

    const meter = createRateMeter({ minSampleMs: 1000, alpha: 0.5 });
    assert.equal(meter.update(0, 0).rateBps, null);
    assert.equal(meter.update(1_000_000, 500).rateBps, null);
    const after = meter.update(5_000_000, 2000);
    assert.ok(after.rateBps == null || after.rateBps > 0);
    // after enough sample time
    const ready = meter.update(9_000_000, 2500);
    assert.ok(ready.rateBps > 0);
    assert.ok(meter.etaSec(1_000_000) > 0);

    const lines = exportStreamStatusLines({
      state: "streaming",
      fileName: "a.mp4",
      plainSize: 1024,
      sentBytes: 512,
      etaSec: 120,
    });
    assert.match(lines.title, /交给系统|保存/);
    assert.ok(lines.lines.some((l) => l.includes("正在解密") || l.includes("已交给系统")));

    const pattern = syntheticPlainBytes(0, 16, 1024 * 1024);
    assert.equal(pattern.length, 16);
    assert.equal(pattern[0], (0 * 131 + 0 + 17) & 0xff);

    const seven = 7 * 1024 * 1024 * 1024;
    const header = encodePvidHeader(seven);
    assert.equal(parsePvidHeader(header).originalSize, seven);
    const over32 = encodePvidHeader(2 ** 32 + 1);
    assert.equal(parsePvidHeader(over32).originalSize, 2 ** 32 + 1);

    const app = readRoot("js/app.js");
    const sw = readRoot("sw.js");
    assert.match(sw, /gitbb-v41/);
    assert.match(sw, /gitbb-export-open/);
    assert.match(sw, /gitbb-export-range/);
    assert.match(app, /startLargeExportStream/);
    assert.match(app, /beginLargeExportBatch/);
    assert.match(app, /开始保存/);
    assert.match(app, /function confirmLargeExportShare/);
    assert.equal(/function finishLargeDownloadKeepCopy/.test(app), false);
    assert.match(app, /MSG_EXPORT_OPEN|gitbb-export-open/);
    // 256MB 以内整段解密后本机保存；再大、不到 4GiB 先写 OPFS 再用 blob 链接；超过 4GiB 才走服务线程。
    const startLarge = app.slice(
      app.indexOf("async function startLargeExportStream"),
      app.indexOf("async function handoffPlainExport")
    );
    assert.match(startLarge, /largeExportDelivery\(header\.originalSize\)/);
    assert.match(startLarge, /decryptPvidBlob/);
    assert.match(startLarge, /writeExportPlain/);
    assert.match(startLarge, /streamDownload\s*=\s*true/);
    assert.equal(/createObjectURL/.test(startLarge), false);
    assert.equal(EXPORT_WINDOW_BYTES, 4 * 1024 * 1024);
  });


  it("start-timeout 保留会话供重新保存；混选大文件不走 writeExportPlain", () => {
    const app = readRoot("js/app.js");
    const startFn = app.slice(
      app.indexOf("async function startLargeExportStream"),
      app.indexOf("async function handoffPlainExport")
    );
    assert.match(startFn, /releaseExportStreamTransport/);
    assert.equal(/endExportStreamSession\(\s*"start-timeout"/.test(startFn), false);
    assert.match(app, /function releaseExportStreamTransport/);
    assert.match(app, /async function continueLargeExportBatch/);

    const startPlain = app.slice(
      app.indexOf("function startPlainExport"),
      app.indexOf("function probeShareFiles")
    );
    assert.match(startPlain, /resolved\.some\(isLargeExportItem\)/);
    assert.match(startPlain, /pendingSmallIds/);
    assert.match(startPlain, /beginLargeExportBatch/);

    const decryptFn = app.slice(
      app.indexOf("async function decryptExportEntry"),
      app.indexOf("function showReadyToSaveSheet")
    );
    assert.match(decryptFn, /isLargeExportItem\(entry\.item\)/);
    assert.match(decryptFn, /startLargeExportStream\(entry\.item\)/);
    const guardAt = decryptFn.indexOf("isLargeExportItem(entry.item)");
    const blobAt = decryptFn.indexOf("decryptPvidBlob");
    assert.ok(guardAt >= 0 && blobAt > guardAt);
    assert.equal(decryptFn.includes("writeExportPlain"), false);

    const beginFn = app.slice(
      app.indexOf("async function beginLargeExportBatch"),
      app.indexOf("async function decryptExportBatch")
    );
    assert.match(beginFn, /batch\.index/);
    assert.match(beginFn, /continueLargeExportBatch/);
    assert.match(app, /wasTransferred/);
  });

  it("SW waitUntil 等待流结束，abort 发送 end cancelled", () => {
    const sw = readRoot("sw.js");
    assert.match(sw, /gitbb-v41/);
    const exportFn = sw.slice(
      sw.indexOf("async function handleExportDownload"),
      sw.indexOf('self.addEventListener("message"')
    );
    assert.match(exportFn, /event\.waitUntil\(\s*donePromise\s*\)/);
    assert.equal(/event\.waitUntil\(\s*\(\s*async\s*\(\)\s*=>\s*\{/.test(exportFn), false);
    assert.match(exportFn, /resolveDone/);
    const abortFn = sw.slice(
      sw.indexOf('self.addEventListener("message"'),
      sw.indexOf('self.addEventListener("fetch"')
    );
    assert.match(abortFn, /gitbb-export-abort/);
    assert.match(abortFn, /outcome:\s*"cancelled"/);
    assert.match(abortFn, /gitbb-export-end/);
    assert.match(abortFn, /resolveDone/);
  });

  it("问题 12：大文件直出进行中接入 canAutoLock，避免闲置锁回密码页", () => {
    const app = readRoot("js/app.js");
    const armFn = extractTopLevelFunction(app, "armIdleTimer");
    assert.match(armFn, /canAutoLock\s*\(/);
    assert.match(armFn, /if\s*\(\s*!canAutoLock\s*\(\s*\)\s*\)/);
    // 定时器回调里也要再看一次，避免导出开始前已排队的 10 分钟计时误锁。
    assert.match(armFn, /setTimeout\s*\(\s*\(\s*\)\s*=>\s*\{[\s\S]*canAutoLock\s*\(/);

    const canFn = extractTopLevelFunction(app, "canAutoLock");
    assert.match(canFn, /exportStreamActive/);
    assert.match(canFn, /shouldSuppressAutoLock/);
    assert.match(canFn, /starting/);
    assert.match(canFn, /streaming/);
    assert.match(canFn, /stalled/);
    // transferred / failed 等终态不应继续抑制（完成后恢复正常闲置锁定）。
    assert.equal(/transferred/.test(canFn), false);

    const startFn = app.slice(
      app.indexOf("async function startLargeExportStream"),
      app.indexOf("async function filesForHandoff")
    );
    const startEvt = startFn.indexOf('type: "start"');
    const armAfterStart = startFn.indexOf("armIdleTimer()", startEvt);
    assert.ok(startEvt >= 0 && armAfterStart > startEvt);

    const progFn = extractTopLevelFunction(app, "onExportProgressMessage");
    assert.match(progFn, /armIdleTimer\s*\(/);

    const endFn = extractTopLevelFunction(app, "onExportEndMessage");
    assert.match(endFn, /isExportStreamTerminal/);
    assert.match(endFn, /bumpActivity\s*\(/);

    // 策略层：流式导出进行中抑制；后台过久才放开；完成后不抑制。
    assert.equal(shouldSuppressAutoLock({ exportStreamActive: true, busy: 0 }), true);
    assert.equal(
      shouldSuppressAutoLock({ exportStreamActive: true, exportHiddenMs: 5 * 60 * 1000, busy: 0 }),
      true
    );
    assert.equal(
      shouldSuppressAutoLock({ exportStreamActive: true, exportHiddenMs: 11 * 60 * 1000, busy: 0 }),
      false
    );
    assert.equal(shouldSuppressAutoLock({ exportStreamActive: false, busy: 0 }), false);
  });

  it("问题 14：大文件仅 share-resolved/saveConfirmed 后自动整笔删除；取消不删；半删可自愈", () => {
    const app = readRoot("js/app.js");
    const endFn = extractTopLevelFunction(app, "onExportEndMessage");
    assert.equal(/removeTransferredLargeExport\(state\.exportStream\)/.test(endFn), false);

    const startFn = app.slice(
      app.indexOf("async function startLargeExportStream"),
      app.indexOf("async function filesForHandoff")
    );
    assert.equal(/finishLargeExportShareSuccess/.test(startFn), false);
    assert.equal(/navigator\.share/.test(startFn), false);
    assert.match(startFn, /type:\s*"ready"/);
    assert.match(startFn, /streamDownload\s*=\s*true/);
    assert.match(startFn, /plainFile/);
    const saveFn = extractTopLevelFunction(app, "confirmLargeExportShare");
    const clickAt = saveFn.indexOf("link.click()");
    const removeAt = saveFn.indexOf("removeTransferredLargeExport");
    assert.ok(clickAt >= 0 && removeAt > clickAt);
    assert.match(saveFn, /userSave:\s*true/);
    assert.match(saveFn, /keepPlain:\s*true/);
    assert.equal(/navigator\.share/.test(saveFn), false);
    const cancelFn = extractTopLevelFunction(app, "cancelExportStream");
    assert.equal(/removeTransferredLargeExport|performDelete/.test(cancelFn), false);

    const renderFn = extractTopLevelFunction(app, "renderExportStreamSheet");
    assert.equal(/removeTransferredLargeExport\(sess\)/.test(renderFn), false);
    assert.match(renderFn, /endExportStreamSession\("done"\)/);

    const removeFn = extractTopLevelFunction(app, "removeTransferredLargeExport");
    assert.match(removeFn, /saveConfirmed/);
    assert.match(removeFn, /share-resolved/);
    assert.match(removeFn, /shouldDeleteEncryptedCopyAfterHandoff\(\{\s*largeDownload:\s*true/);
    assert.match(removeFn, /performDelete\(item,\s*"export-large"\)/);
    assert.match(removeFn, /libraryRemoveStarted/);

    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: true, outcome: "share-resolved" }),
      true
    );
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: true, outcome: "transferred" }),
      false
    );
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: true, outcome: "share-aborted" }),
      false
    );

    const loadFn = extractTopLevelFunction(app, "loadCurrentVideo");
    assert.match(loadFn, /offerRemoveMissingEncrypted\(item\)/);
    const missingFn = extractTopLevelFunction(app, "offerRemoveMissingEncrypted");
    assert.match(missingFn, /无法查看/);
    assert.match(missingFn, /只剩这条记录/);
    assert.match(missingFn, /从资料库移除/);
    assert.match(missingFn, /performDelete\(item,\s*"library"\)/);
    const startMissing = extractTopLevelFunction(app, "startLargeExportStream");
    assert.match(startMissing, /pre === "enc-missing"/);
    assert.match(startMissing, /offerRemoveMissingEncrypted\(item,\s*"无法开始保存"\)/);
    const decryptMissing = extractTopLevelFunction(app, "decryptExportEntry");
    assert.match(decryptMissing, /offerRemoveMissingEncrypted\(missing,\s*"无法开始保存"\)/);
    assert.equal(decryptMissing.includes("加密文件丢失"), false);

    const beginFn = extractTopLevelFunction(app, "beginLargeExportBatch");
    assert.equal(/batch\.ids\s*=\s*items\.map/.test(beginFn), false);
    assert.match(beginFn, /while\s*\(\s*index\s*<\s*ids\.length\s*\)/);

    const pending = exportStreamStatusLines({
      state: "transferred",
      plainSize: 10,
      sentBytes: 10,
      saveConfirmed: true,
    });
    assert.ok(pending.lines.some((line) => line.includes("移除") || line.includes("存储到文件")));
    const done = exportStreamStatusLines({ state: "transferred", plainSize: 10, sentBytes: 10, libraryRemoved: true });
    assert.ok(done.lines.some((line) => line.includes("已从 gitbb 移除")));
    assert.equal(done.lines.some((line) => line.includes("仍保留")), false);
    const failed = exportStreamStatusLines({
      state: "transferred",
      plainSize: 10,
      sentBytes: 10,
      libraryRemoveFailed: true,
    });
    assert.ok(failed.lines.some((line) => line.includes("仍在库里")));
  });

  it("保存交给系统后再回到页面，要能确定离开，不能停在没有确定的面板", () => {
    assert.equal(shouldOfferHandoffEscape({ shareActive: true }), true);
    assert.equal(
      shouldOfferHandoffEscape({ downloadStarted: true, streamState: "ready" }),
      true
    );
    assert.equal(
      shouldOfferHandoffEscape({ userSaveRequested: true, streamState: "starting" }),
      true
    );
    assert.equal(
      shouldOfferHandoffEscape({ userSaveRequested: true, streamState: "streaming" }),
      true
    );
    assert.equal(
      shouldOfferHandoffEscape({ userSaveRequested: true, streamState: "transferred" }),
      false
    );
    assert.equal(shouldOfferHandoffEscape({ streamState: "ready" }), false);
    assert.equal(shouldOfferHandoffEscape({}), false);

    const app = readRoot("js/app.js");
    const renderFn = extractTopLevelFunction(app, "renderExportStreamSheet");
    assert.match(renderFn, /shouldOfferHandoffEscape/);
    assert.match(renderFn, /确定/);
    const restoreFn = extractTopLevelFunction(app, "restoreExportStreamSheetIfNeeded");
    assert.match(restoreFn, /openHandoffEscapeSheet/);
    const leaveFn = extractTopLevelFunction(app, "leaveHandoffScreen");
    assert.match(leaveFn, /view-library/);
    assert.match(leaveFn, /sheetHidden/);
    assert.match(leaveFn, /largePlainKeepMs/);
    assert.equal(/deleteEncryptedVideo|performDelete/.test(leaveFn), false);
    assert.equal(/endExportStreamSession|releaseExportStreamTransport|closeLargePlainDownload|continueLargeExportBatch/.test(leaveFn), false);
    assert.equal(/streamDownload/.test(leaveFn), true);
    const streamBranch = leaveFn.slice(leaveFn.indexOf("if (sess.downloadStarted && !sess.streamDownload)"));
    assert.equal(/releaseDownloadUrls|deleteExportPlain/.test(streamBranch.slice(0, streamBranch.indexOf("setTimeout"))), false);
  });

  it("问题 13：大文件解密后点「保存到文件」下载，不走会杀页的 Web Share", () => {
    const app = readRoot("js/app.js");
    const startFn = app.slice(
      app.indexOf("async function startLargeExportStream"),
      app.indexOf("async function filesForHandoff")
    );
    assert.match(startFn, /writeExportPlain/);
    assert.match(startFn, /decryptPvidToWritable/);
    assert.match(startFn, /readExportPlain/);
    assert.match(startFn, /streamDownload\s*=\s*false/);
    assert.match(startFn, /streamDownload\s*=\s*true/);
    assert.match(startFn, /type:\s*"ready"/);
    assert.equal(/navigator\.share/.test(startFn), false);
    assert.equal(/openExportStreamHandoff/.test(startFn), false);
    assert.equal(/export-download-frame|createElement\(["']iframe["']\)/.test(startFn), false);
    assert.equal(/target\s*=\s*["']_blank["']/.test(startFn), false);
    const readyIdx = startFn.indexOf('type: "ready"');
    assert.ok(readyIdx >= 0);
    assert.equal(startFn.slice(Math.max(0, readyIdx - 400), readyIdx).includes("sw-gone"), false);
    assert.match(app, /function confirmLargeExportShare/);
    const saveFn = extractTopLevelFunction(app, "confirmLargeExportShare");
    assert.match(saveFn, /createObjectURL/);
    assert.match(saveFn, /link\.download/);
    assert.match(saveFn, /exportLargeDownloadMime/);
    assert.equal(/navigator\.share/.test(saveFn), false);
    assert.equal(/target\s*=\s*["']_blank["']/.test(saveFn), false);
    const blobOnly = saveFn.slice(saveFn.indexOf("if (!sess.plainFile)"));
    assert.equal(/createElement\(\s*["']iframe["']\s*\)/.test(blobOnly), false);
    assert.match(saveFn, /streamDownload/);
    assert.match(saveFn, /exportDownloadPath/);
    const streamBranch = saveFn.slice(saveFn.indexOf("streamDownload"), saveFn.indexOf("plainFile"));
    assert.match(streamBranch, /exportDownloadPath/);
    assert.equal(/createObjectURL|removeTransferredLargeExport|navigator\.share/.test(streamBranch), false);

    assert.match(app, /function restoreExportStreamSheetIfNeeded/);
    const restoreFn = extractTopLevelFunction(app, "restoreExportStreamSheetIfNeeded");
    assert.match(restoreFn, /isExportStreamTerminal/);
    assert.match(restoreFn, /sheetHidden\s*=\s*false/);
    assert.match(restoreFn, /renderExportStreamSheet\s*\(/);

    assert.match(app, /pageshow/);
    assert.match(app, /restoreExportStreamSheetIfNeeded\s*\(/);

    const renderFn = extractTopLevelFunction(app, "renderExportStreamSheet");
    assert.match(renderFn, /onDismiss/);
    assert.match(renderFn, /保存到文件/);
    assert.match(renderFn, /confirmLargeExportShare/);
    assert.equal(/打开系统保存/.test(renderFn), false);
    const starting = exportStreamStatusLines({ state: "starting", plainSize: 10, sentBytes: 0 });
    assert.ok(starting.lines.some((line) => line.includes("存储到文件") || line.includes("解密")));
    const ready = exportStreamStatusLines({ state: "ready", plainSize: 10, sentBytes: 10 });
    assert.equal(ready.title, "请保存到文件");
    assert.ok(ready.lines.some((line) => line.includes("保存到文件")));
    assert.ok(!ready.lines.some((line) => line.includes("传输被中断")));
    let sess = {
      state: "streaming",
      plainSize: 10,
      sentBytes: 4,
      failReason: null,
      lastProgressAt: 1,
    };
    sess = reduceExportStream(sess, { type: "ready", sent: 10, at: 2 });
    assert.equal(sess.state, "ready");
    assert.equal(sess.sentBytes, 10);
    assert.equal(sess.failReason, null);
    const done = exportStreamStatusLines({
      state: "transferred",
      plainSize: 10,
      sentBytes: 10,
      libraryRemoved: true,
    });
    assert.ok(done.lines.some((line) => line.includes("确定") && line.includes("资料库")));

    // canAutoLock 在 ready 等待点按时仍抑制闲置锁
    const canFn = extractTopLevelFunction(app, "canAutoLock");
    assert.match(canFn, /ready/);
  });
  it("问题 15：大文件交接文案指向系统分享「存储到文件」（本轮顺带弱化预览/网盘依赖）", () => {
    assert.equal(exportLargeDownloadMime(), "application/octet-stream");
    assert.match(EXPORT_LARGE_SAVE_TO_FILES_HINT, /存储到文件/);
    assert.match(EXPORT_LARGE_SAVE_TO_FILES_HINT, /保存开始后会从 gitbb 移除/);
    assert.doesNotMatch(EXPORT_LARGE_SAVE_TO_FILES_HINT, /删除图标|留在 gitbb/);
    assert.match(EXPORT_LARGE_KEEP_NOTE, /保存开始后会从 gitbb 移除/);
    assert.doesNotMatch(EXPORT_LARGE_KEEP_NOTE, /百度网盘/);

    const app = readRoot("js/app.js");
    const startFn = app.slice(
      app.indexOf("async function startLargeExportStream"),
      app.indexOf("async function filesForHandoff")
    );
    assert.match(startFn, /nameMime/);
    assert.match(startFn, /writeExportPlain/);
    assert.match(startFn, /readExportPlain/);
    const swOnly = startFn.slice(startFn.indexOf('delivery === "service-worker"'));
    assert.match(swOnly, /streamDownload\s*=\s*true/);
    assert.doesNotMatch(swOnly, /writeExportPlain/);
    assert.equal(/navigator\.share/.test(startFn), false);

    const starting = exportStreamStatusLines({ state: "starting", plainSize: 10, sentBytes: 0 }, { wakeLockOk: true });
    assert.ok(starting.lines.some((line) => line.includes("存储到文件")));
    const streaming = exportStreamStatusLines(
      { state: "streaming", plainSize: 10, sentBytes: 4, etaSec: 12 },
      { wakeLockOk: true }
    );
    assert.ok(streaming.lines.some((line) => line.includes("存储到文件") || line.includes("解密")));
  });

  it("5GB 与 6GB 不先整段解密，点「保存到文件」后才按读取的字节下载", async () => {
    assert.equal(EXPORT_FULL_PLAIN_MAX_BYTES, 2 ** 32 - 1);
    assert.equal(exportSkipsFullPlaintext(5 * 1024 * 1024 * 1024), true);
    assert.equal(exportSkipsFullPlaintext(6 * 1024 * 1024 * 1024), true);
    assert.equal(exportSkipsFullPlaintext(EXPORT_FULL_PLAIN_MAX_BYTES), false);
    assert.equal(exportSkipsFullPlaintext(EXPORT_SHARE_MAX_BYTES + 1), false);

    const five = 5 * 1024 * 1024 * 1024;
    const six = 6 * 1024 * 1024 * 1024;
    const windowed = byteWindow(five, five + 1024, six);
    assert.equal(windowed.start, five);
    assert.equal(windowed.end, five + 1024);
    assert.notEqual(five | 0, five);

    const app = readRoot("js/app.js");
    const startFn = app.slice(
      app.indexOf("async function startLargeExportStream"),
      app.indexOf("async function filesForHandoff")
    );
    const swOnly = startFn.slice(startFn.indexOf('delivery === "service-worker"'));
    assert.doesNotMatch(swOnly, /writeExportPlain|decryptPvidToWritable|readExportPlain/);
    assert.match(swOnly, /streamDownload\s*=\s*true/);
    assert.match(startFn, /delivery === "opfs-blob"/);
    assert.match(startFn, /type:\s*"ready"/);
    const synth = extractTopLevelFunction(app, "createSyntheticVideo");
    assert.match(synth, /byteWindow\(/);
    assert.equal(/\|\s*0/.test(synth), false);

    const ready = exportStreamStatusLines({
      state: "ready",
      plainSize: five,
      sentBytes: 0,
      streamDownload: true,
    });
    assert.equal(ready.title, "请保存到文件");
    assert.ok(ready.lines.some((line) => line.includes("保存到文件")));
    assert.equal(ready.lines.some((line) => line.includes("解密已完成")), false);

    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({
        largeDownload: true,
        streamDownload: true,
        userSave: true,
        outcome: "download-triggered",
      }),
      false
    );
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({
        largeDownload: true,
        streamDownload: true,
        userSave: true,
        outcome: "complete",
      }),
      true
    );
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({
        largeDownload: true,
        streamDownload: true,
        userSave: false,
        outcome: "complete",
      }),
      false
    );

    const saveFn = extractTopLevelFunction(app, "confirmLargeExportShare");
    const streamBranch = saveFn.slice(saveFn.indexOf("if (sess.streamDownload)"), saveFn.indexOf("if (!sess.plainFile)"));
    assert.match(streamBranch, /exportDownloadPath/);
    assert.match(streamBranch, /ensureExportDownloadFrame/);
    assert.match(streamBranch, /link\.download/);
    assert.match(streamBranch, /link\.target\s*=\s*frame\.name/);
    assert.match(streamBranch, /link\.click\(\)/);
    assert.equal(/frame\.src\s*=/.test(streamBranch), false);
    assert.equal(/location\.(href|assign|replace)/.test(streamBranch), false);
    assert.equal(/target\s*=\s*["']_blank["']/.test(streamBranch), false);
    assert.equal(exportNavigationStoresPlaintext("iframe"), true);
    assert.equal(exportNavigationStoresPlaintext("document"), true);
    assert.equal(exportNavigationStoresPlaintext(""), false);
    const exportFn = readRoot("sw.js").slice(
      readRoot("sw.js").indexOf("async function handleExportDownload"),
      readRoot("sw.js").indexOf("self.addEventListener(\"message\"")
    );
    assert.equal(/status:\s*204/.test(exportFn), false);
    assert.match(exportFn, /status:\s*416/);
    assert.match(exportFn, /parseExportRange/);
    assert.match(exportFn, /honorRange \? 206 : 200/);
    assert.doesNotMatch(exportFn, /rangeStart = 0;/);
    assert.match(exportFn, /Content-Disposition/);
    assert.match(exportFn, /contentDispositionAttachment/);
    assert.match(exportFn, /askAnyWindowClient/);
    const frameFn = extractTopLevelFunction(app, "ensureExportDownloadFrame");
    assert.match(frameFn, /gitbb-export-frame/);
    assert.match(frameFn, /createElement\(\s*["']iframe["']\s*\)/);

    for (const gb of [5, 6]) {
      const plainSize = gb * 1024 * 1024 * 1024;
      const chunkSize = 1024 * 1024;
      const index = Math.floor((plainSize - 100) / chunkSize);
      const layout = pvidChunkLayout(plainSize, chunkSize, index);
      assert.ok(layout.encOffset > 2 ** 32);
      assert.ok(layout.plainOffset > 2 ** 32);
      const plain = syntheticPlainBytes(layout.plainOffset, layout.plainLength, chunkSize);
      const { dekBytes } = await createVaultRecord(`synthetic-${gb}`, { iterations: 1_000 });
      const dek = await importDEK(dekBytes);
      const enc = await encryptChunk(dek, plain);
      const headerBytes = encodePvidHeader(plainSize, chunkSize);
      const parts = [
        { offset: 0, bytes: headerBytes },
        { offset: layout.encOffset, bytes: enc },
      ];
      const size = layout.encOffset + enc.length;
      const seen = [];
      const blob = {
        size,
        slice(start, end) {
          const a = Number(start) || 0;
          const b = end == null ? size : Number(end);
          seen.push(a);
          const out = new Uint8Array(Math.max(0, b - a));
          for (const part of parts) {
            const from = Math.max(a, part.offset);
            const to = Math.min(b, part.offset + part.bytes.length);
            if (to > from) out.set(part.bytes.subarray(from - part.offset, to - part.offset), from - a);
          }
          return new Blob([out]);
        },
      };
      const result = await decryptPvidRange(
        dek,
        blob,
        layout.plainOffset,
        layout.plainOffset + layout.plainLength,
        { header: { version: 1, chunkSize, originalSize: plainSize } }
      );
      assert.equal(bytesEqual(result.bytes, plain), true, `${gb}GB`);
      assert.ok(seen.some((offset) => offset > 2 ** 32), `${gb}GB slice`);
    }
  });

  it("decryptPvidBlob 在读数据前拒绝过大文件", async () => {
    const header = encodePvidHeader(DECRYPT_BLOB_MAX_BYTES + 1);
    const blob = new Blob([header]);
    await assert.rejects(
      () => decryptPvidBlob({}, blob),
      (err) => err?.code === "TOO_LARGE"
    );
  });

  it("超过 256MB、不到 4GiB 的保存写 OPFS 暂存，再用顶层 blob 链接，不用隐藏下载页", () => {
    const app = readRoot("js/app.js");
    const exportSrc = readRoot("js/export.js");
    assert.match(exportSrc, /export function largeExportDelivery/);
    const startFn = app.slice(
      app.indexOf("async function startLargeExportStream"),
      app.indexOf("async function filesForHandoff")
    );
    assert.match(startFn, /largeExportDelivery\(header\.originalSize\)/);
    assert.doesNotMatch(startFn, /item\.size/);
    const memoryAt = startFn.indexOf('delivery === "memory-blob"');
    const opfsAt = startFn.indexOf('delivery === "opfs-blob"');
    const swAt = startFn.indexOf('delivery === "service-worker"');
    assert.ok(memoryAt > 0 && opfsAt > memoryAt && swAt > opfsAt);
    const memory = startFn.slice(memoryAt, opfsAt);
    assert.match(memory, /decryptPvidBlob/);
    assert.match(memory, /new File\(/);
    assert.match(memory, /streamDownload\s*=\s*false/);
    assert.doesNotMatch(memory, /writeExportPlain|decryptPvidToWritable|readExportPlain/);
    const opfs = startFn.slice(opfsAt, swAt);
    assert.match(opfs, /writeExportPlain/);
    assert.match(opfs, /decryptPvidToWritable/);
    assert.match(opfs, /readExportPlain/);
    assert.match(opfs, /expectedBytes:\s*header\.originalSize/);
    assert.match(opfs, /streamDownload\s*=\s*false/);
    assert.match(opfs, /plainFile\.size !== header\.originalSize/);
    assert.doesNotMatch(opfs, /decryptPvidBlob/);
    assert.doesNotMatch(opfs, /new File\(/);
    assert.doesNotMatch(opfs, /gitbb-export-frame|createElement\(\s*["']iframe["']\s*\)|link\.target/);
    assert.doesNotMatch(opfs, /removeTransferredLargeExport|performDelete|deleteEncryptedVideo/);
    const swBranch = startFn.slice(swAt);
    assert.match(swBranch, /streamDownload\s*=\s*true/);
    assert.doesNotMatch(swBranch, /writeExportPlain|decryptPvidToWritable|decryptPvidBlob|createObjectURL/);
    assert.doesNotMatch(swBranch, /gitbb-export-frame|createElement\(\s*["']iframe["']\s*\)/);
    const saveFn = extractTopLevelFunction(app, "confirmLargeExportShare");
    const blobBranch = saveFn.slice(saveFn.indexOf("if (!sess.plainFile)"));
    assert.match(blobBranch, /createObjectURL/);
    assert.match(blobBranch, /link\.download/);
    assert.doesNotMatch(blobBranch, /link\.target/);
    assert.doesNotMatch(blobBranch, /gitbb-export-frame|createElement\(\s*["']iframe["']\s*\)/);
    const clickAt = blobBranch.indexOf("link.click()");
    const removeAt = blobBranch.indexOf("removeTransferredLargeExport");
    assert.ok(clickAt >= 0 && removeAt > clickAt);
    const frameBranch = saveFn.slice(saveFn.indexOf("if (sess.streamDownload)"), saveFn.indexOf("if (!sess.plainFile)"));
    assert.match(frameBranch, /ensureExportDownloadFrame/);
    assert.match(frameBranch, /gitbb-export-frame|frame\.name/);
  });

  it("超过 256MB、不到 4GiB 点保存成功后从库里移除，保存没能开始则留下", async () => {
    const plainSize = DECRYPT_BLOB_MAX_BYTES + 1024 * 1024;
    assert.equal(largeExportDelivery(plainSize), "opfs-blob");
    const saved = await runAppBlobSave(plainSize);
    assert.deepEqual(saved.clicks, [
      { href: "blob:synthetic-save", download: "synthetic.mp4", target: "" },
    ]);
    assert.deepEqual(saved.created, ["a"]);
    assert.equal(saved.libraryRemoved, true);
    assert.deepEqual(saved.videos, []);
    const afterClick = exportStreamStatusLines({
      state: "ready",
      plainSize,
      sentBytes: plainSize,
      downloadStarted: true,
      libraryRemoved: true,
      streamDownload: false,
    });
    assert.ok(afterClick.lines.some((line) => line.includes("已从 gitbb 移除")));
    assert.equal(afterClick.lines.some((line) => line.includes("删除图标")), false);
    assert.equal(afterClick.lines.some((line) => line.includes("仍留在 gitbb")), false);
    const note = exportSavePanelNote({ name: "synthetic.mp4", size: plainSize });
    assert.match(note, /保存开始后会从 gitbb 移除/);
    assert.doesNotMatch(note, /删除图标|留在 gitbb/);

    const failed = await runAppBlobSave(plainSize, { clickThrows: true });
    assert.deepEqual(failed.clicks, []);
    assert.equal(failed.libraryRemoved, false);
    assert.deepEqual(failed.videos, ["vid-save"]);

    const mid = 64 * 1024 * 1024;
    assert.equal(largeExportDelivery(mid), "memory-blob");
    assert.equal(exportSavePanelNote({ name: "mid.mp4", size: mid }), EXPORT_LARGE_KEEP_NOTE);
    const midSave = await runAppBlobSave(mid);
    assert.equal(midSave.clicks.length, 1);
    assert.equal(midSave.clicks[0].target, "");
    assert.equal(midSave.libraryRemoved, true);
    assert.deepEqual(midSave.videos, []);
  });

  it("多文件导出继续下一项时，超过 256MB、不到 4GiB 的临时明文按保留时间延后删除", async () => {
    const plainSize = DECRYPT_BLOB_MAX_BYTES + 1024 * 1024;
    assert.equal(largeExportDelivery(plainSize), "opfs-blob");
    const saved = await runAppBlobSave(plainSize, { hasMore: true });
    assert.equal(saved.continued, true);
    assert.deepEqual(saved.deletedTemps, []);
    assert.deepEqual(saved.videos, ["vid-next"]);
    const keepMs = largePlainKeepMs(plainSize);
    const timer = saved.scheduled.find((item) => item.ms === keepMs);
    assert.ok(timer);
    await timer.fn();
    assert.deepEqual(saved.deletedTemps, ["temp-save"]);
    assert.deepEqual(saved.videos, ["vid-next"]);

    const mid = 64 * 1024 * 1024;
    assert.equal(largeExportDelivery(mid), "memory-blob");
    const midSave = await runAppBlobSave(mid, { hasMore: true });
    assert.equal(midSave.continued, true);
    assert.deepEqual(midSave.videos, ["vid-next"]);
    const midTimer = midSave.scheduled.find((item) => item.ms === largePlainKeepMs(mid));
    assert.ok(midTimer);
    await midTimer.fn();
    assert.deepEqual(midSave.deletedTemps, []);
  });

  it("删除确认框不写这一档的「再到资料库点删除」，保存说明仍保留", () => {
    const app = readRoot("js/app.js");
    const sandbox = {
      document: {
        createElement() {
          return {
            textContent: "",
            className: "",
            children: [],
            append(...nodes) {
              this.children.push(...nodes);
            },
          };
        },
      },
      PLAIN_EXPORT_WARNING,
      exportSavePanelNote,
      largeExportDelivery,
      openSheet(opts) {
        sandbox.sheet = opts;
      },
      startPlainExport() {},
      performDelete() {},
      sheet: null,
    };
    sandbox.globalThis = sandbox;
    const context = createContext(sandbox);
    runInContext(extractTopLevelFunction(app, "confirmDelete"), context);
    const plainSize = DECRYPT_BLOB_MAX_BYTES + 1024 * 1024;
    sandbox.item = { id: "vid-save", name: "synthetic.mp4", size: plainSize };
    runInContext("confirmDelete(item);", context);
    const lead = sandbox.sheet.body.children[0];
    assert.equal(lead.textContent, "将从本机删除「synthetic.mp4」。删除后无法恢复，除非你有备份。");
    assert.equal(sandbox.sheet.body.children.some((node) => String(node.textContent).includes("删除图标")), false);
    assert.doesNotMatch(exportSavePanelNote(sandbox.item), /删除图标/);
    assert.match(
      app.slice(app.indexOf("function showReadyToSaveSheet"), app.indexOf("function triggerPlainDownload")),
      /保存开始后只移除这一个/
    );

    sandbox.item = { id: "vid-mid", name: "mid.mp4", size: 64 * 1024 * 1024 };
    runInContext("confirmDelete(item);", context);
    const midLead = sandbox.sheet.body.children[0];
    assert.equal(midLead.textContent, "将从本机删除「mid.mp4」。删除后无法恢复，除非你有备份。");
  });

  it("按原始大小选择交给系统的方式，32MB 分享和 32MB 到 256MB 保存仍走原来的档", () => {
    assert.equal(largeExportDelivery(0), "memory-blob");
    assert.equal(largeExportDelivery(EXPORT_SHARE_MAX_BYTES), "memory-blob");
    assert.equal(largeExportDelivery(EXPORT_SHARE_MAX_BYTES + 1), "memory-blob");
    assert.equal(largeExportDelivery(DECRYPT_BLOB_MAX_BYTES), "memory-blob");
    assert.equal(largeExportDelivery(DECRYPT_BLOB_MAX_BYTES + 1), "opfs-blob");
    assert.equal(largeExportDelivery(700 * 1024 * 1024), "opfs-blob");
    assert.equal(largeExportDelivery(EXPORT_FULL_PLAIN_MAX_BYTES), "opfs-blob");
    assert.equal(largeExportDelivery(EXPORT_FULL_PLAIN_MAX_BYTES + 1), "service-worker");
    assert.equal(largeExportDelivery(5 * 1024 * 1024 * 1024), "service-worker");

    const small = new File([new Uint8Array(16)], "a.mp4", { type: "video/mp4" });
    assert.equal(shouldShareExportFiles([small]), true);
    const mid = {
      name: "mid.mp4",
      size: 64 * 1024 * 1024,
      type: "video/mp4",
    };
    Object.setPrototypeOf(mid, File.prototype);
    assert.equal(shouldShareExportFiles([mid]), false);
    assert.equal(largeExportDelivery(mid.size), "memory-blob");

    const app = readRoot("js/app.js");
    const decryptFn = app.slice(
      app.indexOf("async function decryptExportEntry"),
      app.indexOf("function showReadyToSaveSheet")
    );
    assert.match(decryptFn, /decryptPvidBlob/);
    assert.equal(decryptFn.includes("writeExportPlain"), false);
    assert.equal(decryptFn.includes("decryptPvidToWritable"), false);
    const saveFn = extractTopLevelFunction(app, "confirmLargeExportShare");
    const blobBranch = saveFn.slice(saveFn.indexOf("if (!sess.plainFile)"));
    assert.match(blobBranch, /link\.download/);
    assert.doesNotMatch(blobBranch, /link\.target|gitbb-export-frame/);
  });

  function opfsHandoffDeletes({ stagedBytes, plainSize, userSave, outcome, streamDownload = false }) {
    if (Number(stagedBytes) !== Number(plainSize)) return false;
    return shouldDeleteEncryptedCopyAfterHandoff({
      largeDownload: true,
      streamDownload,
      userSave,
      outcome,
    });
  }

  it("取消或没写完时不删库；流式下载刚开始也不删", async () => {
    const chunkSize = 1024;
    const plainSize = chunkSize * 3 + 20;
    const source = {
      size: plainSize,
      slice(start, end) {
        const from = Number(start) || 0;
        const to = end == null ? plainSize : Number(end);
        return new Blob([syntheticPlainBytes(from, to - from, chunkSize)]);
      },
    };
    const { dekBytes } = await createVaultRecord("synthetic-abort", { iterations: 1_000 });
    const dek = await importDEK(dekBytes);
    const parts = [];
    await encryptBlobChunked(dek, source, (chunk) => parts.push(chunk), { chunkSize });
    const pvid = new Blob(parts);
    const ac = new AbortController();
    let written = 0;
    await assert.rejects(
      () =>
        decryptPvidToWritable(
          dek,
          pvid,
          {
            write: async (chunk) => {
              written += chunk.length;
              ac.abort();
            },
          },
          { signal: ac.signal }
        ),
      (err) => err?.code === "ABORTED"
    );
    assert.ok(written > 0 && written < plainSize);
    assert.equal(
      opfsHandoffDeletes({
        stagedBytes: written,
        plainSize,
        userSave: true,
        outcome: "download-triggered",
      }),
      false
    );
    assert.equal(
      opfsHandoffDeletes({
        stagedBytes: plainSize,
        plainSize,
        userSave: true,
        outcome: "cancelled",
      }),
      false
    );
    assert.equal(
      shouldDeleteEncryptedCopyAfterHandoff({
        largeDownload: true,
        streamDownload: true,
        userSave: true,
        outcome: "download-triggered",
      }),
      false
    );
  });

  it("约 257MB 合成文件按块解密后，交给系统的字节与原文件一致，交出前不删库", { timeout: 300_000 }, async () => {
    const plainSize = 257 * 1024 * 1024;
    const chunkSize = 1024 * 1024;
    assert.equal(largeExportDelivery(plainSize), "opfs-blob");
    assert.equal(exportSkipsFullPlaintext(plainSize), false);
    const source = {
      size: plainSize,
      slice(start, end) {
        const from = Number(start) || 0;
        const to = end == null ? plainSize : Number(end);
        return new Blob([syntheticPlainBytes(from, to - from, chunkSize)]);
      },
    };
    const { dekBytes } = await createVaultRecord("synthetic-257", { iterations: 1_000 });
    const dek = await importDEK(dekBytes);
    const parts = [];
    await encryptBlobChunked(dek, source, (chunk) => parts.push(chunk), { chunkSize });
    const pvid = new Blob(parts);
    await assert.rejects(() => decryptPvidBlob(dek, pvid), (err) => err?.code === "TOO_LARGE");

    const library = { present: true };
    const filePath = join(tmpdir(), `gitbb-synthetic-${Date.now()}.bin`);
    const fh = await open(filePath, "w");
    let written = 0;
    try {
      await decryptPvidToWritable(dek, pvid, {
        write: async (chunk) => {
          assert.equal(library.present, true);
          assert.equal(
            opfsHandoffDeletes({
              stagedBytes: written,
              plainSize,
              userSave: true,
              outcome: "download-triggered",
            }),
            false
          );
          const expected = syntheticPlainBytes(written, chunk.length, chunkSize);
          assert.equal(bytesEqual(chunk, expected), true);
          await fh.write(Buffer.from(chunk));
          written += chunk.length;
        },
      });
      assert.equal(written, plainSize);
      assert.equal(library.present, true);
      assert.equal(
        opfsHandoffDeletes({
          stagedBytes: written,
          plainSize,
          userSave: false,
          outcome: "download-triggered",
        }),
        false
      );
      assert.equal(
        opfsHandoffDeletes({
          stagedBytes: written,
          plainSize,
          userSave: true,
          outcome: "cancelled",
        }),
        false
      );

      const staged = await openAsBlob(filePath);
      const handed = staged.slice(0, staged.size, "application/octet-stream");
      assert.equal(handed.size, plainSize);
      assert.equal(handed.type, "application/octet-stream");
      const reader = handed.stream().getReader();
      let offset = 0;
      while (offset < plainSize) {
        const step = await reader.read();
        if (step.done) break;
        const expected = syntheticPlainBytes(offset, step.value.length, chunkSize);
        assert.equal(bytesEqual(step.value, expected), true);
        offset += step.value.length;
        assert.equal(library.present, true);
      }
      assert.equal(offset, plainSize);
      // 字节对上只说明暂存写全了。点击 blob 链接不算系统已经收完，删库由应用保存函数另行断言。
    } finally {
      await fh.close();
      await unlink(filePath).catch(() => {});
    }
  });

  it("约 700MB 的短 Range 仍不算传完；这个大小本身改走 OPFS blob", () => {
    const plainSize = 700 * 1024 * 1024;
    assert.ok(plainSize > EXPORT_SHARE_MAX_BYTES);
    assert.ok(plainSize > DECRYPT_BLOB_MAX_BYTES);
    const header = encodePvidHeader(plainSize);
    assert.equal(parsePvidHeader(header).originalSize, plainSize);

    const probe = planExportByteResponse(plainSize, "bytes=0-1");
    assert.equal(probe.status, 206);
    assert.equal(probe.contentLength, 2);
    assert.equal(probe.partial, true);
    assert.equal(probe.coversAll, false);
    assert.equal(exportDownloadCoversFile(plainSize, probe.contentLength), false);

    const whole = planExportByteResponse(plainSize, "");
    assert.equal(whole.status, 200);
    assert.equal(whole.contentLength, plainSize);
    assert.equal(whole.coversAll, true);
    assert.equal(whole.partial, false);
    assert.equal(exportDownloadCoversFile(plainSize, whole.contentLength), true);

    const open = planExportByteResponse(plainSize, "bytes=0-");
    assert.equal(open.status, 206);
    assert.equal(open.coversAll, true);
    assert.equal(open.partial, false);

    const tail = planExportByteResponse(plainSize, "bytes=2-");
    assert.equal(tail.status, 206);
    assert.equal(tail.start, 2);
    assert.equal(tail.coversAll, false);
    assert.equal(planExportByteResponse(plainSize, "bytes=").status, 416);

    const first = takeExportRequest(null, 1);
    assert.equal(first.accept, true);
    const newer = takeExportRequest(first.id, 2);
    assert.equal(newer.accept, true);
    const stale = takeExportRequest(newer.id, 1);
    assert.equal(stale.accept, false);
    assert.equal(stale.id, 2);
    assert.equal(takeExportRequest(2, null).accept, true);

    const app = readRoot("js/app.js");
    const sw = readRoot("sw.js");
    assert.equal(app.includes("127.0.0.1:7328"), false);
    assert.equal(app.includes("#region agent log"), false);
    const startFn = app.slice(
      app.indexOf("async function startLargeExportStream"),
      app.indexOf("async function filesForHandoff")
    );
    assert.equal(largeExportDelivery(plainSize), "opfs-blob");
    assert.match(startFn, /largeExportDelivery\(header\.originalSize\)/);
    assert.doesNotMatch(startFn, /item\.size <= DECRYPT_BLOB_MAX_BYTES/);
    const opfs = startFn.slice(
      startFn.indexOf('delivery === "opfs-blob"'),
      startFn.indexOf('delivery === "service-worker"')
    );
    assert.match(opfs, /streamDownload\s*=\s*false/);
    assert.doesNotMatch(opfs, /gitbb-export-frame|createElement\(\s*["']iframe["']\s*\)/);
    const endFn = extractTopLevelFunction(app, "onExportEndMessage");
    assert.match(endFn, /outcome === "partial"/);
    assert.match(endFn, /exportDownloadCoversFile/);
    assert.match(endFn, /noteExportRequest/);
    const swExport = sw.slice(
      sw.indexOf("async function handleExportDownload"),
      sw.indexOf('self.addEventListener("message"')
    );
    assert.match(swExport, /noteExportCoverage/);
    assert.match(swExport, /"partial"/);
    assert.match(swExport, /activeExportStreams\.get\(sid\) === record/);
    assert.match(swExport, /requestId/);
    assert.match(sw, /gitbb-v41/);
  });


});

describe("导出暂存不要留下明文副本", () => {
  it("取消或失败时不把同一份明文再写进内存库", () => {
    assert.equal(exportPlainFallback({ name: "AbortError" }, 32), "throw");
    assert.equal(exportPlainFallback({ name: "QuotaExceededError", message: "" }, 32), "throw");
    assert.equal(exportPlainFallback({ name: "Error", message: "quota" }, 32), "throw");
    assert.equal(exportPlainFallback({ name: "Error", message: "disk" }, MEMORY_FALLBACK_MAX_BYTES + 1), "throw");
    assert.equal(exportPlainFallback({ name: "Error", message: "disk" }, 32), "memory");
    const storage = readRoot("js/storage.js");
    const writeFn = storage.slice(storage.indexOf("async function opfsWriteExport"), storage.indexOf("async function opfsReadExport"));
    assert.match(writeFn, /abort/);
    assert.equal(writeFn.includes("createWritable"), false);
    const plainFn = storage.slice(storage.indexOf("export async function writeExportPlain"), storage.indexOf("export async function readExportPlain"));
    assert.match(plainFn, /exportPlainFallback/);
    const sweep = storage.slice(storage.indexOf("export async function sweepLegacyExports"), storage.indexOf("export async function loadDiag"));
    assert.match(sweep, /staleAppCacheNames/);
    assert.equal(/deleteEncryptedVideo|videos/.test(sweep), false);
  });

  it("旧的程序缓存可以删，最新一份和无关缓存留下", () => {
    assert.deepEqual(staleAppCacheNames(["gitbb-v21", "gitbb-v24", "videos", "other"]), ["gitbb-v21"]);
    assert.deepEqual(staleAppCacheNames(["gitbb-v24"]), []);
    assert.deepEqual(staleAppCacheNames(["gitbb-v9", "gitbb-v10"]), ["gitbb-v9"]);
    assert.deepEqual(staleAppCacheNames([]), []);
  });

  it("会话被换掉、重试或结束时删掉明文暂存，不删库里的加密视频", () => {
    const app = readRoot("js/app.js");
    const startFn = app.slice(
      app.indexOf("async function startLargeExportStream"),
      app.indexOf("async function filesForHandoff")
    );
    assert.match(startFn, /writeExportPlain/);
    assert.match(startFn, /deleteExportPlain/);
    const endFn = extractTopLevelFunction(app, "endExportStreamSession");
    assert.match(endFn, /deleteExportPlain/);
    assert.equal(/deleteEncryptedVideo/.test(endFn), false);
    const retryFn = extractTopLevelFunction(app, "retryExportStream");
    assert.match(retryFn, /\.abort\?\.\(/);
    assert.match(retryFn, /deleteExportPlain/);
    assert.equal(/deleteEncryptedVideo|performDelete/.test(retryFn), false);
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

  it("两个不超过 32MB 的合成文件可以逐个保存，保存开始后只移除当前这一个", async () => {
    const steps = await runAppSmallHandoff({ times: 2 });
    assert.deepEqual(steps[0].shared, [["a.mp4"]]);
    assert.deepEqual(steps[0].videos, ["v2"]);
    assert.deepEqual(steps[0].nextDecrypt, [1]);
    assert.equal(steps[0].index, 1);
    assert.deepEqual(steps[1].shared, [["a.mp4"], ["b.mp4"]]);
    assert.deepEqual(steps[1].videos, []);

    const failed = await runAppSmallHandoff({
      times: 1,
      shareImpl: async () => {
        throw Object.assign(new Error("share did not open"), { name: "NotAllowedError" });
      },
    });
    assert.deepEqual(failed[0].shared, []);
    assert.deepEqual(failed[0].videos, ["v1", "v2"]);
    assert.deepEqual(failed[0].nextDecrypt, []);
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
    assert.match(app, /chooseExportBundle\(\s*items\.length\s*,\s*false\s*\)/);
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
    // 小文件 handoff + 备份分享。大文件不再 share。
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
    assert.equal(shouldSuppressAutoLock({ exportStreamActive: true, busy: 0 }), true);
    assert.equal(shouldSuppressAutoLock({ exportStreamActive: true, exportHiddenMs: 11 * 60 * 1000, busy: 0 }), false);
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
    assert.ok(EXPORT_HELP_PARAGRAPHS.some((line) => line.includes("保存开始后会从 gitbb 移除")));
    assert.ok(EXPORT_HELP_PARAGRAPHS.every((line) => !line.includes("已经保存成功")));
    assert.ok(EXPORT_HELP_PARAGRAPHS.every((line) => !line.includes("删除图标")));
    const app = readRoot("js/app.js");
    const html = readRoot("index.html");
    const readme = readRoot("README.md");
    assert.ok(app.includes("exportConfirmText"));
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
      ["item.id", "job.videoId", "id", "id"]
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
    assert.match(sw, /gitbb-v41/);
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
