/**
 * 本地存储：优先 OPFS 存放加密视频，IndexedDB 存密钥库记录与加密目录。
 * 不向网络发送任何数据。
 */

import { PVID_HEADER_SIZE, parsePvidHeader, pvidEncodedSize } from "./crypto.js";
import {
  byteSizeOfValue,
} from "./storage-report.js";
import {
  cleanupRatio,
  isProtectedOpfsPath,
  isTempPlaintextIdbKey,
  opfsReleaseAllowed,
  selectOrphanMedia,
  selectRedundantIdbKeys,
  selectTempPlaintext,
} from "./storage-cleanup.js";

const DB_NAME = "private-player";
const DB_VERSION = 1;
const KV_STORE = "kv";
const BLOB_STORE = "blobs";

export const KEY_VAULT = "vault";
export const KEY_CATALOG = "catalog";
export const KEY_SETTINGS = "settings";
export const KEY_WEBAUTHN = "webauthn";
export const KEY_RECOVERY = "recovery";
export const KEY_PIN_FAILS = "pinFails";
export const KEY_RECOVERY_GUARD = "recoveryGuard";
/** 导入任务日志（加密存放）；不改任何既有键。 */
export const KEY_JOBS = "jobs";
/** 诊断环形缓冲（明文数字与状态，不含文件名）。 */
export const KEY_DIAG = "diag";
/**
 * 2026-12-08 起曾把数据密钥留在本机，打开时不再询问路径。
 * 只在「没有找回问题、但这把密钥能解开目录」时用来改设六层路径，成功后删除。
 */
export const KEY_DEVICE_DEK = "device-dek";
export const MEMORY_FALLBACK_MAX_BYTES = 64 * 1024 * 1024;
export const DIAG_MAX_EVENTS = 200;

export class StorageError extends Error {
  constructor(message, code = "IO") {
    super(message);
    this.name = "StorageError";
    this.code = code;
  }
}

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(KV_STORE)) db.createObjectStore(KV_STORE);
      if (!db.objectStoreNames.contains(BLOB_STORE)) db.createObjectStore(BLOB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("无法打开本地数据库"));
  });
  return dbPromise;
}

function idbReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function kvGet(key) {
  const db = await openDb();
  return idbReq(db.transaction(KV_STORE, "readonly").objectStore(KV_STORE).get(key));
}

export async function kvSet(key, value) {
  const db = await openDb();
  const tx = db.transaction(KV_STORE, "readwrite");
  tx.objectStore(KV_STORE).put(value, key);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function kvDelete(key) {
  const db = await openDb();
  const tx = db.transaction(KV_STORE, "readwrite");
  tx.objectStore(KV_STORE).delete(key);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbPutBlob(key, blob) {
  const db = await openDb();
  const tx = db.transaction(BLOB_STORE, "readwrite");
  tx.objectStore(BLOB_STORE).put(blob, key);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGetBlob(key) {
  const db = await openDb();
  return idbReq(db.transaction(BLOB_STORE, "readonly").objectStore(BLOB_STORE).get(key));
}

async function idbDeleteBlob(key) {
  const db = await openDb();
  const tx = db.transaction(BLOB_STORE, "readwrite");
  tx.objectStore(BLOB_STORE).delete(key);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

let opfsSupported = null;

export async function hasOPFS() {
  if (opfsSupported != null) return opfsSupported;
  try {
    opfsSupported = Boolean(navigator.storage?.getDirectory);
    if (opfsSupported) await navigator.storage.getDirectory();
  } catch {
    opfsSupported = false;
  }
  return opfsSupported;
}

async function getDir(name, create = true) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(name, { create });
}

let writeWorker = null;
let writeSeq = 0;
let writeQueue = Promise.resolve();

function getWriteWorker() {
  if (typeof Worker !== "function") return null;
  if (!writeWorker) {
    try {
      writeWorker = new Worker(new URL("./opfs-write-worker.js", import.meta.url));
    } catch {
      return null;
    }
  }
  return writeWorker;
}

function askWriteWorker(fields, transfer) {
  const worker = getWriteWorker();
  if (!worker) return Promise.resolve({ ok: false, message: "no-worker" });
  const id = ++writeSeq;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      worker.removeEventListener("message", onMessage);
      resolve({ ok: false, message: "timeout" });
    }, 600000);
    const onMessage = (event) => {
      if (event.data?.id !== id) return;
      clearTimeout(timer);
      worker.removeEventListener("message", onMessage);
      resolve(event.data || { ok: false });
    };
    worker.addEventListener("message", onMessage);
    try {
      worker.postMessage({ id, ...fields }, transfer || []);
    } catch (err) {
      clearTimeout(timer);
      worker.removeEventListener("message", onMessage);
      resolve({ ok: false, message: String(err?.message || err) });
    }
  });
}

function withWriteLock(task) {
  const run = writeQueue.then(task, task);
  writeQueue = run.then(
    () => {},
    () => {}
  );
  return run;
}

async function chunkBuffer(chunk) {
  if (chunk == null) return new ArrayBuffer(0);
  if (chunk instanceof ArrayBuffer) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    const copy = new Uint8Array(chunk.byteLength);
    copy.set(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    return copy.buffer;
  }
  if (typeof chunk.arrayBuffer === "function") return chunk.arrayBuffer();
  throw new Error("无法写入");
}

async function syncWriteSource(parts, name, source) {
  const opened = await askWriteWorker({ op: "open", parts, name });
  if (!opened?.ok) throw new Error(opened?.message || "无法写入本机文件");
  try {
    const writeChunk = async (chunk) => {
      const buffer = await chunkBuffer(chunk);
      const result = await askWriteWorker({ op: "write", buffer }, [buffer]);
      if (!result?.ok) throw new Error(result?.message || "写入失败");
    };
    if (typeof source === "function") {
      await source({
        write: writeChunk,
        close: async () => {},
      });
    } else {
      await writeChunk(source);
    }
    const closed = await askWriteWorker({ op: "close" });
    if (!closed?.ok) throw new Error(closed?.message || "写入失败");
  } catch (err) {
    try {
      await askWriteWorker({ op: "abort" });
    } catch {
      /* 半截文件清不掉也要把原来的错误抛回去 */
    }
    throw err;
  }
}

async function opfsWrite(dirName, fileName, source) {
  await withWriteLock(() => syncWriteSource([dirName], fileName, source));
}

async function opfsRead(dirName, fileName) {
  try {
    const dir = await getDir(dirName, false);
    const fh = await dir.getFileHandle(fileName, { create: false });
    return fh.getFile();
  } catch (err) {
    if (err && (err.name === "NotFoundError" || err.name === "TypeError")) return null;
    throw err;
  }
}

async function opfsRemove(dirName, fileName) {
  const intent = dirName === "exports" ? "temp" : "owned";
  if (opfsReleaseAllowed([dirName], fileName, intent)) {
    await releaseOpfsFile([dirName], fileName, intent);
    return;
  }
  try {
    const dir = await getDir(dirName, false);
    await dir.removeEntry(fileName);
  } catch (err) {
    if (err && (err.name === "NotFoundError" || err.name === "TypeError")) return;
    throw err;
  }
}

function videoKey(id) {
  return `video:${id}`;
}
function thumbKey(id) {
  return `thumb:${id}`;
}

function isQuotaError(err) {
  if (!err) return false;
  if (err.name === "QuotaExceededError") return true;
  const msg = String(err.message || err);
  return /quota|空间不足|QuotaExceeded/i.test(msg);
}

function sourceByteHint(source, options = {}) {
  if (Number.isFinite(options.expectedBytes) && options.expectedBytes >= 0) {
    return Number(options.expectedBytes);
  }
  if (source && typeof source === "object" && Number.isFinite(source.size)) {
    return Number(source.size);
  }
  return null;
}

async function writeToIdb(id, source, options = {}) {
  const hint = sourceByteHint(source, options);
  if (hint != null && hint > MEMORY_FALLBACK_MAX_BYTES) {
    throw new StorageError("文件过大，无法退回内存存储。", "TOO_LARGE_FOR_MEMORY");
  }
  if (typeof source === "function") {
    const parts = [];
    let total = 0;
    const collector = {
      write: async (chunk) => {
        const size = chunk?.byteLength ?? chunk?.size ?? 0;
        total += size;
        if (total > MEMORY_FALLBACK_MAX_BYTES) {
          throw new StorageError("文件过大，无法退回内存存储。", "TOO_LARGE_FOR_MEMORY");
        }
        parts.push(chunk);
      },
      close: async () => {},
    };
    await source(collector);
    try {
      await idbPutBlob(videoKey(id), new Blob(parts, { type: "application/octet-stream" }));
    } catch (err) {
      if (isQuotaError(err)) throw new StorageError("存储空间不足。", "QUOTA");
      throw err;
    }
    return "idb";
  }
  const size = Number(source?.size);
  if (Number.isFinite(size) && size > MEMORY_FALLBACK_MAX_BYTES) {
    throw new StorageError("文件过大，无法退回内存存储。", "TOO_LARGE_FOR_MEMORY");
  }
  try {
    await idbPutBlob(videoKey(id), source);
  } catch (err) {
    if (isQuotaError(err)) throw new StorageError("存储空间不足。", "QUOTA");
    throw err;
  }
  return "idb";
}

export async function writeEncryptedVideo(id, source, options = {}) {
  const hint = sourceByteHint(source, options);
  if (await hasOPFS()) {
    try {
      await opfsWrite("videos", `${id}.pvid`, source);
      return "opfs";
    } catch (err) {
      try {
        await opfsRemove("videos", `${id}.pvid`);
      } catch {
        /* 忽略不完整文件 */
      }
      if (isQuotaError(err)) throw new StorageError("存储空间不足。", "QUOTA");
      if (hint != null && hint > MEMORY_FALLBACK_MAX_BYTES) {
        throw new StorageError(err?.message || "无法写入本机文件存储。", "NO_OPFS");
      }
    }
  } else if (hint != null && hint > MEMORY_FALLBACK_MAX_BYTES) {
    throw new StorageError("这台设备的存储不支持大文件。", "NO_OPFS");
  }
  return writeToIdb(id, source, options);
}

/**
 * complete：头和长度对得上，可以解密。
 * short：有文件但装不下头里声明的明文（空壳或写到一半）。
 * corrupt：够长但不是这份 PVID，交给解密报错。
 * absent：没有，或短于文件头。
 */
export async function inspectEncryptedVideo(file) {
  if (!file || Number(file.size) < PVID_HEADER_SIZE) return "absent";
  try {
    const header = new Uint8Array(await file.slice(0, PVID_HEADER_SIZE).arrayBuffer());
    const parsed = parsePvidHeader(header);
    const need = pvidEncodedSize(parsed.originalSize, parsed.chunkSize);
    const size = Number(file.size);
    if (!Number.isFinite(need)) return "corrupt";
    if (size < need) return "short";
    if (size > need) return "corrupt";
    return "complete";
  } catch {
    return "corrupt";
  }
}

/** 完整的 OPFS 优先。OPFS 只是空壳时用 IndexedDB 里的完整副本。两边都没有完整正文则当没有文件。 */
export function preferEncryptedVideo(opfs, idb, opfsState, idbState) {
  if (opfsState === "complete" && opfs) return opfs;
  if (idbState === "complete" && idb) return idb;
  if (opfsState === "corrupt" && opfs) return opfs;
  if (idbState === "corrupt" && idb) return idb;
  return null;
}

export async function readEncryptedVideo(id) {
  let opfs = null;
  if (await hasOPFS()) opfs = await opfsRead("videos", `${id}.pvid`);
  const opfsState = await inspectEncryptedVideo(opfs);
  if (opfsState === "complete") return opfs;
  const idb = await idbGetBlob(videoKey(id));
  const idbState = await inspectEncryptedVideo(idb);
  return preferEncryptedVideo(opfs, idb, opfsState, idbState);
}

export async function deleteEncryptedVideo(id) {
  const safe = String(id || "");
  if (safe && !/[\\/\u0000]/.test(safe) && (await hasOPFS())) {
    await releaseOpfsFile(["videos"], `${safe}.pvid`, "owned");
  }
  await idbDeleteBlob(videoKey(safe));
}

export async function writeEncryptedThumb(id, blob) {
  if (await hasOPFS()) {
    await opfsWrite("thumbs", `${id}.pth`, blob);
    return;
  }
  await idbPutBlob(thumbKey(id), blob);
}

export async function readEncryptedThumb(id) {
  if (await hasOPFS()) {
    const file = await opfsRead("thumbs", `${id}.pth`);
    if (file) return file;
  }
  return (await idbGetBlob(thumbKey(id))) || null;
}

export async function deleteEncryptedThumb(id) {
  const safe = String(id || "");
  if (safe && !/[\\/\u0000]/.test(safe) && (await hasOPFS())) {
    await releaseOpfsFile(["thumbs"], `${safe}.pth`, "owned");
  }
  await idbDeleteBlob(thumbKey(safe));
}

function exportPlainKey(tempId) {
  return `export-plain:${tempId}`;
}

/** 去掉路径分隔，避免写到 OPFS 子目录之外。 */
export function sanitizeExportFileName(name) {
  const raw = String(name || "export.bin").trim() || "export.bin";
  return raw.replace(/[\\/\u0000-\u001f]/g, "_");
}

async function opfsExportDir(tempId, create = true) {
  const root = await getDir("exports", create);
  return root.getDirectoryHandle(tempId, { create });
}

async function opfsWriteExport(tempId, fileName, source) {
  try {
    await withWriteLock(() => syncWriteSource(["exports", tempId], fileName, source));
  } catch (err) {
    try {
      await askWriteWorker({ op: "abort" });
    } catch {
      /* 失败时丢掉半截明文 */
    }
    throw err;
  }
}

/** 导出暂存写失败后：throw 表示不要再复制一份到内存库。 */
export function exportPlainFallback(err, hintBytes) {
  if (!err || err.name === "AbortError") return "throw";
  if (isQuotaError(err)) return "throw";
  if (hintBytes != null && Number(hintBytes) > MEMORY_FALLBACK_MAX_BYTES) return "throw";
  return "memory";
}

async function opfsReadExport(tempId, fileName) {
  try {
    const dir = await opfsExportDir(tempId, false);
    const fh = await dir.getFileHandle(fileName, { create: false });
    return fh.getFile();
  } catch (err) {
    if (err && (err.name === "NotFoundError" || err.name === "TypeError")) return null;
    throw err;
  }
}

/**
 * 导出解密暂存：优先 OPFS，按最终文件名写入，避免大文件明文整段进内存。
 * options.fileName 为分享/下载用的最终名字。source 可为 Blob/File，或 async (writable) => {}。
 */
export async function writeExportPlain(tempId, source, options = {}) {
  const fileName = sanitizeExportFileName(options.fileName || `${tempId}.bin`);
  const hint = sourceByteHint(source, options);
  if (await hasOPFS()) {
    try {
      await opfsWriteExport(tempId, fileName, source);
      return "opfs";
    } catch (err) {
      try {
        await releaseExportTree(tempId);
      } catch {
        /* 忽略不完整文件 */
      }
      if (exportPlainFallback(err, hint) === "throw") {
        if (isQuotaError(err)) throw new StorageError("存储空间不足。", "QUOTA");
        if (hint != null && hint > MEMORY_FALLBACK_MAX_BYTES) {
          throw new StorageError("无法写入导出暂存。", "NO_OPFS");
        }
        throw err;
      }
    }
  } else if (hint != null && hint > MEMORY_FALLBACK_MAX_BYTES) {
    throw new StorageError("这台设备的存储不支持大文件导出暂存。", "NO_OPFS");
  }
  if (typeof source === "function") {
    const parts = [];
    let total = 0;
    const collector = {
      write: async (chunk) => {
        const size = chunk?.byteLength ?? chunk?.size ?? 0;
        total += size;
        if (total > MEMORY_FALLBACK_MAX_BYTES) {
          throw new StorageError("文件过大，无法退回内存存储。", "TOO_LARGE_FOR_MEMORY");
        }
        // 流式解密会在 write 返回后清零原块，这里必须拷贝。
        parts.push(chunk instanceof Uint8Array ? chunk.slice() : chunk);
      },
      close: async () => {},
    };
    await source(collector);
    try {
      await idbPutBlob(
        exportPlainKey(tempId),
        new Blob(parts, { type: options.mime || "application/octet-stream" })
      );
    } catch (err) {
      if (isQuotaError(err)) throw new StorageError("存储空间不足。", "QUOTA");
      throw err;
    }
    return "idb";
  }
  const size = Number(source?.size);
  if (Number.isFinite(size) && size > MEMORY_FALLBACK_MAX_BYTES) {
    throw new StorageError("文件过大，无法退回内存存储。", "TOO_LARGE_FOR_MEMORY");
  }
  try {
    await idbPutBlob(exportPlainKey(tempId), source);
  } catch (err) {
    if (isQuotaError(err)) throw new StorageError("存储空间不足。", "QUOTA");
    throw err;
  }
  return "idb";
}

/**
 * 读取导出暂存。OPFS 下返回 getFile() 的磁盘 File（已是最终文件名），不要再 new File 包一层。
 */
export async function readExportPlain(tempId, options = {}) {
  const fileName = sanitizeExportFileName(options.fileName || `${tempId}.bin`);
  if (await hasOPFS()) {
    const file = await opfsReadExport(tempId, fileName);
    if (file) return file;
  }
  return (await idbGetBlob(exportPlainKey(tempId))) || null;
}

export async function deleteExportPlain(tempId) {
  const id = String(tempId || "");
  if (id && !/[\\/\u0000]/.test(id) && (await hasOPFS())) {
    await releaseExportTree(id);
  }
  await idbDeleteBlob(exportPlainKey(id));
}

/** 先把这份导出明文截成 0，再删目录。直接删目录不会让 Safari 的占用下降。 */
async function releaseExportTree(tempId) {
  let exportsDir;
  try {
    const root = await navigator.storage.getDirectory();
    exportsDir = await root.getDirectoryHandle("exports", { create: false });
  } catch {
    return;
  }
  await releaseOpfsFile(["exports"], `${tempId}.bin`, "temp");
  let dir;
  try {
    dir = await exportsDir.getDirectoryHandle(tempId, { create: false });
  } catch {
    return;
  }
  const files = [];
  const directories = [];
  await walkExports(dir, ["exports", tempId], files, directories);
  for (const file of files) {
    await releaseOpfsFile(file.parts, file.name, "temp");
  }
  await removeExportDirectories(directories);
  try {
    await exportsDir.removeEntry(tempId);
  } catch {
    /* 目录已经空了，或已经不在 */
  }
}

export async function requestPersist() {
  if (!navigator.storage?.persist) {
    return { supported: false, persisted: false };
  }
  try {
    const already = await navigator.storage.persisted?.();
    if (already) return { supported: true, persisted: true, already: true };
    const persisted = await navigator.storage.persist();
    return { supported: true, persisted };
  } catch (err) {
    return { supported: true, persisted: false, error: String(err?.message || err) };
  }
}

export async function storageEstimate() {
  try {
    const est = await navigator.storage?.estimate?.();
    if (!est) return null;
    return { usage: est.usage || 0, quota: est.quota || 0 };
  } catch {
    return null;
  }
}

export function defaultSettings() {
  return {
    autoLockMs: 10 * 60 * 1000,
    lockOnBackground: true,
  };
}

export async function loadSettings() {
  const saved = await kvGet(KEY_SETTINGS);
  return { ...defaultSettings(), ...(saved || {}) };
}

export async function saveSettings(settings) {
  await kvSet(KEY_SETTINGS, { ...defaultSettings(), ...settings });
}

export async function quotaFree() {
  const est = await storageEstimate();
  if (!est || !est.quota) return null;
  return {
    usage: est.usage || 0,
    quota: est.quota || 0,
    free: Math.max(0, (est.quota || 0) - (est.usage || 0)),
  };
}

/** 只丢掉更旧的程序缓存。不删最新一份，也不把名字不像 gitbb-vN 的缓存算进去。 */
export function staleAppCacheNames(names) {
  const list = Array.isArray(names) ? names.map((name) => String(name)) : [];
  const versions = list.filter((name) => /^gitbb-v\d+$/.test(name));
  if (versions.length <= 1) return [];
  let best = versions[0];
  let bestN = Number(best.slice("gitbb-v".length));
  for (const name of versions) {
    const n = Number(name.slice("gitbb-v".length));
    if (n > bestN) {
      best = name;
      bestN = n;
    }
  }
  return versions.filter((name) => name !== best);
}

/** 只删旧的程序缓存。明文暂存改由打开时的清理来截断再删除，这里静默 unlink 不会让 Safari 的数字下降。 */
export async function sweepLegacyExports() {
  let removed = 0;
  if (typeof caches !== "undefined" && caches?.keys && caches?.delete) {
    try {
      const names = await caches.keys();
      for (const name of staleAppCacheNames(names)) {
        await caches.delete(name);
        removed += 1;
      }
    } catch {
      /* 缓存清扫失败不阻断 */
    }
  }
  return removed;
}

export async function loadDiag() {
  const saved = await kvGet(KEY_DIAG);
  if (!saved || typeof saved !== "object") {
    return { version: 1, bootId: null, bootCount: 0, events: [] };
  }
  return {
    version: 1,
    bootId: saved.bootId || null,
    bootCount: Number(saved.bootCount) || 0,
    events: Array.isArray(saved.events) ? saved.events.slice(-DIAG_MAX_EVENTS) : [],
  };
}

export async function saveDiag(diag) {
  const events = Array.isArray(diag?.events) ? diag.events.slice(-DIAG_MAX_EVENTS) : [];
  await kvSet(KEY_DIAG, {
    version: 1,
    bootId: diag?.bootId || null,
    bootCount: Number(diag?.bootCount) || 0,
    events,
  });
}

export async function appendDiagEvent(event) {
  const diag = await loadDiag();
  const entry = {
    t: Date.now(),
    ...event,
  };
  delete entry.fileName;
  delete entry.name;
  diag.events.push(entry);
  if (diag.events.length > DIAG_MAX_EVENTS) {
    diag.events = diag.events.slice(-DIAG_MAX_EVENTS);
  }
  await saveDiag(diag);
  return diag;
}

async function listMediaFiles(dirName, suffix) {
  const found = [];
  if (!(await hasOPFS())) return found;
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(dirName, { create: false });
    for await (const [name, handle] of dir.entries()) {
      if (!String(name).endsWith(suffix)) continue;
      let bytes = 0;
      try {
        if (handle?.kind === "file" || typeof handle?.getFile === "function") {
          bytes = Number((await handle.getFile()).size) || 0;
        }
      } catch {
        bytes = 0;
      }
      found.push({ parts: [dirName], name: String(name), bytes });
    }
  } catch {
    /* 没有这个目录 */
  }
  return found;
}

export async function listOrphanMedia(catalogIds) {
  const found = [...(await listMediaFiles("videos", ".pvid")), ...(await listMediaFiles("thumbs", ".pth"))];
  return selectOrphanMedia(found, catalogIds).map((item) => {
    const raw = found.find((file) => file.name === item.name && file.parts[0] === item.parts[0]);
    return { ...item, bytes: raw?.bytes || 0 };
  });
}

export async function listOrphanVideos(catalogIds) {
  const items = await listOrphanMedia(catalogIds);
  return items
    .filter((item) => item.kind === "video")
    .map((item) => ({ id: item.id, name: item.name, size: item.bytes || 0, backend: "opfs" }));
}

export async function releaseOrphanMedia(catalogIds) {
  const orphans = await listOrphanMedia(catalogIds);
  const videoIds = new Set(orphans.filter((item) => item.kind === "video").map((item) => item.id));
  for (const id of videoIds) await deleteOrphanVideo(id);
  for (const item of orphans) {
    if (item.kind === "thumb" && !videoIds.has(item.id)) await deleteEncryptedThumb(item.id);
  }
  return orphans.length;
}

export async function dropRedundantIdbBlobs() {
  if (!(await hasOPFS())) return [];
  const videos = [];
  for (const file of await listMediaFiles("videos", ".pvid")) {
    const id = file.name.slice(0, -".pvid".length);
    if (!id) continue;
    const blob = await opfsRead("videos", file.name);
    if ((await inspectEncryptedVideo(blob)) === "complete") videos.push(id);
  }
  const thumbs = (await listMediaFiles("thumbs", ".pth")).map((file) => file.name.slice(0, -".pth".length));
  let keys = [];
  try {
    const db = await openDb();
    keys = await idbReq(db.transaction(BLOB_STORE, "readonly").objectStore(BLOB_STORE).getAllKeys());
  } catch {
    return [];
  }
  const redundant = selectRedundantIdbKeys(
    (keys || []).map((key) => idbKeyText(key)),
    { videos, thumbs }
  );
  for (const key of redundant) await idbDeleteBlob(key);
  return redundant;
}

export async function deleteOrphanVideo(id) {
  await deleteEncryptedVideo(id);
  await deleteEncryptedThumb(id);
}

async function readDirEntries(dir) {
  const out = [];
  if (typeof dir?.entries !== "function") return out;
  for await (const entry of dir.entries()) {
    if (Array.isArray(entry)) out.push({ name: String(entry[0]), handle: entry[1] });
    else if (entry) out.push({ name: String(entry.name || ""), handle: entry });
  }
  return out;
}

function handleIsDirectory(handle) {
  if (!handle) return false;
  if (handle.kind === "directory") return true;
  if (handle.kind === "file") return false;
  return typeof handle.entries === "function" && typeof handle.getFile !== "function";
}

async function walkExports(dir, parts, files, directories) {
  directories.push(parts);
  for (const { name, handle } of await readDirEntries(dir)) {
    if (!name || name === "." || name === "..") continue;
    if (handleIsDirectory(handle)) {
      await walkExports(handle, [...parts, name], files, directories);
      continue;
    }
    let bytes = 0;
    try {
      if (typeof handle.getFile === "function") bytes = Number((await handle.getFile()).size) || 0;
    } catch {
      bytes = 0;
    }
    files.push({ parts, name, bytes });
  }
}

export async function collectTempPlaintext() {
  const opfsFiles = [];
  const directories = [];
  if (await hasOPFS()) {
    try {
      const root = await navigator.storage.getDirectory();
      try {
        const exportsDir = await root.getDirectoryHandle("exports", { create: false });
        await walkExports(exportsDir, ["exports"], opfsFiles, directories);
      } catch {
        /* 没有 exports */
      }
    } catch {
      /* 列不出来就当没有 */
    }
  }
  const idbBlobs = [];
  try {
    const db = await openDb();
    const keys = await idbReq(db.transaction(BLOB_STORE, "readonly").objectStore(BLOB_STORE).getAllKeys());
    for (const key of keys || []) {
      if (!isTempPlaintextIdbKey(key)) continue;
      let bytes = 0;
      try {
        const blob = await idbGetBlob(key);
        bytes = Number(blob?.size) || 0;
      } catch {
        bytes = 0;
      }
      idbBlobs.push({ key: String(key), bytes });
    }
  } catch {
    /* 没有内存库就不列 */
  }
  return { items: selectTempPlaintext({ opfsFiles, idbBlobs }), directories };
}

let releaseWorker = null;
let releaseSeq = 0;

function askReleaseWorker(parts, name, intent) {
  if (typeof Worker !== "function") return Promise.resolve({ ok: false });
  if (!releaseWorker) {
    try {
      releaseWorker = new Worker(new URL("./opfs-release-worker.js", import.meta.url));
    } catch {
      return Promise.resolve({ ok: false });
    }
  }
  const worker = releaseWorker;
  const id = ++releaseSeq;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      worker.removeEventListener("message", onMessage);
      try {
        worker.terminate();
      } catch {
        /* 忽略 */
      }
      if (releaseWorker === worker) releaseWorker = null;
      resolve({ ok: false });
    }, 120000);
    const onMessage = (event) => {
      if (event.data?.id !== id) return;
      clearTimeout(timer);
      worker.removeEventListener("message", onMessage);
      resolve(event.data || { ok: false });
    };
    worker.addEventListener("message", onMessage);
    try {
      worker.postMessage({
        id,
        parts,
        name,
        intent: intent === "owned" ? "owned" : "temp",
      });
    } catch {
      clearTimeout(timer);
      worker.removeEventListener("message", onMessage);
      resolve({ ok: false });
    }
  });
}

async function releaseOpfsFile(parts, name, intent) {
  if (!opfsReleaseAllowed(parts, name, intent)) throw new Error("protected");
  const released = await askReleaseWorker(parts, name, intent);
  if (released?.ok) return;
  let dir;
  try {
    dir = await navigator.storage.getDirectory();
    for (const part of parts) {
      dir = await dir.getDirectoryHandle(part, { create: false });
    }
  } catch (err) {
    if (err && (err.name === "NotFoundError" || err.name === "TypeError")) return;
    throw err;
  }
  try {
    await dir.removeEntry(name);
  } catch (err) {
    if (err && (err.name === "NotFoundError" || err.name === "TypeError")) return;
    throw err;
  }
}

async function emptyThenRemoveOpfsFile(parts, name) {
  await releaseOpfsFile(parts, name, "temp");
}

async function removeExportDirectories(directories) {
  const sorted = [...(directories || [])].sort((a, b) => b.length - a.length);
  for (const parts of sorted) {
    if (!Array.isArray(parts) || parts[0] !== "exports" || isProtectedOpfsPath(parts)) continue;
    try {
      let parent = await navigator.storage.getDirectory();
      const entryName = parts[parts.length - 1];
      for (const part of parts.slice(0, -1)) {
        parent = await parent.getDirectoryHandle(part, { create: false });
      }
      await parent.removeEntry(entryName);
    } catch {
      /* 还没空，或已经不在 */
    }
  }
}

export async function releaseTempPlaintext(found, onProgress) {
  const items = found?.items || [];
  const totalBytes = items.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0);
  const totalCount = items.length;
  let doneBytes = 0;
  let doneCount = 0;
  let failedCount = 0;
  const report = () => {
    onProgress?.({
      doneBytes,
      totalBytes,
      doneCount,
      totalCount,
      failedCount,
      ratio: cleanupRatio({ doneBytes, totalBytes, doneCount, totalCount }),
    });
  };
  report();
  for (const item of items) {
    try {
      if (item.kind === "idb") {
        if (!isTempPlaintextIdbKey(item.key)) throw new Error("protected");
        await idbDeleteBlob(item.key);
      } else {
        await emptyThenRemoveOpfsFile(item.parts, item.name);
      }
      doneBytes += Number(item.bytes) || 0;
      doneCount += 1;
    } catch {
      failedCount += 1;
    }
    report();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await removeExportDirectories(found?.directories || []);
  return { doneBytes, totalBytes, doneCount, totalCount, failedCount };
}

function idbKeyText(key) {
  if (typeof key === "string" || typeof key === "number" || typeof key === "boolean") return String(key);
  try {
    return JSON.stringify(key);
  } catch {
    return String(key);
  }
}

function openExistingDb(name) {
  if (name === DB_NAME) return openDb();
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("打不开数据库"));
  });
}

async function eachStoreEntry(db, storeName, visit) {
  const tx = db.transaction(storeName, "readonly");
  const store = tx.objectStore(storeName);
  await new Promise((resolve, reject) => {
    const req = store.openCursor();
    req.onerror = () => reject(req.error || tx.error || new Error("读不到记录"));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        resolve();
        return;
      }
      visit(cursor.key, cursor.value);
      cursor.continue();
    };
  });
}

async function responseBodyBytes(response, onProgress) {
  if (!response) return { bytes: 0, note: "" };
  if (response.type === "opaque" || response.type === "opaqueredirect") {
    return { bytes: null, note: "不透明，读不到字节" };
  }
  const header = response?.headers?.get?.("content-length");
  if (header != null && header !== "" && Number.isFinite(Number(header)) && Number(header) >= 0) {
    return { bytes: Number(header), note: "" };
  }
  if (response?.body?.getReader) {
    const reader = response.body.getReader();
    let bytes = 0;
    let reported = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value?.byteLength || 0;
        if (onProgress && bytes - reported >= 32 * 1024 * 1024) {
          reported = bytes;
          onProgress(bytes);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* 已经放开 */
      }
    }
    return { bytes, note: "数过正文" };
  }
  if (typeof response?.blob === "function") {
    const blob = await response.blob();
    return { bytes: Number(blob?.size) || 0, note: "" };
  }
  return { bytes: null, note: "读不到正文长度" };
}

function numericUsageDetails(details) {
  if (!details || typeof details !== "object") return null;
  const out = {};
  for (const [key, value] of Object.entries(details)) {
    if (Number.isFinite(Number(value))) out[key] = Number(value);
  }
  return Object.keys(out).length ? out : null;
}

function queryWebkitStorage(storage) {
  return new Promise((resolve) => {
    if (!storage || typeof storage.queryUsageAndQuota !== "function") {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      storage.queryUsageAndQuota(
        (usage, quota) =>
          finish({
            usage: Number.isFinite(Number(usage)) ? Number(usage) : null,
            quota: Number.isFinite(Number(quota)) ? Number(quota) : null,
          }),
        () => finish(null)
      );
    } catch {
      finish(null);
    }
    setTimeout(() => finish(null), 3000);
  });
}

function webStorageBytes(storage) {
  let bytes = 0;
  let keys = 0;
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    const value = storage.getItem(key);
    bytes += new TextEncoder().encode(String(key ?? "")).byteLength;
    bytes += new TextEncoder().encode(String(value ?? "")).byteLength;
    keys += 1;
  }
  return { bytes, keys };
}

/** 只读测量。不删除 OPFS、IndexedDB 或 Cache Storage。 */
export async function measureSiteStorage(onStatus) {
  const errors = [];
  const say = (text) => {
    try {
      onStatus?.(text);
    } catch {
      /* 进度失败不影响测量 */
    }
  };
  const opfs = [];
  const opfsDirs = [];
  say("正在列出 OPFS");
  if (await hasOPFS()) {
    try {
      const root = await navigator.storage.getDirectory();
      const walk = async (dir, parts) => {
        if (parts.length) opfsDirs.push(parts.join("/"));
        for (const { name, handle } of await readDirEntries(dir)) {
          if (!name || name === "." || name === "..") continue;
          if (handleIsDirectory(handle)) {
            await walk(handle, [...parts, name]);
            continue;
          }
          let bytes = 0;
          try {
            if (typeof handle.getFile === "function") bytes = Number((await handle.getFile()).size) || 0;
          } catch (err) {
            errors.push(`OPFS ${[...parts, name].join("/")}：${err?.message || err}`);
          }
          opfs.push({ parts: [...parts], name, bytes });
        }
      };
      await walk(root, []);
    } catch (err) {
      errors.push(`OPFS：${err?.message || err}`);
    }
  } else {
    errors.push("OPFS：这台设备读不到原私有文件系统");
  }

  const idb = [];
  say("正在列出 IndexedDB");
  try {
    const names = [];
    if (typeof indexedDB?.databases === "function") {
      try {
        const found = await indexedDB.databases();
        for (const item of found || []) {
          if (item?.name && !names.includes(item.name)) names.push(item.name);
        }
      } catch (err) {
        errors.push(`IndexedDB 数据库列表：${err?.message || err}`);
      }
    } else {
      errors.push("IndexedDB：列不出全部数据库，只打开本应用自己的库");
    }
    if (!names.includes(DB_NAME)) names.push(DB_NAME);
    for (const name of names) {
      let db = null;
      try {
        say(`正在列出 IndexedDB ${name}`);
        db = await openExistingDb(name);
        const stores = [...db.objectStoreNames];
        for (const storeName of stores) {
          await eachStoreEntry(db, storeName, (key, value) => {
            const sized = byteSizeOfValue(value);
            idb.push({
              db: name,
              store: storeName,
              key: idbKeyText(key),
              bytes: sized.bytes,
              kind: sized.kind,
            });
          });
        }
      } catch (err) {
        errors.push(`IndexedDB ${name}：${err?.message || err}`);
      } finally {
        if (db && name !== DB_NAME) {
          try {
            db.close();
          } catch {
            /* 忽略 */
          }
        }
      }
    }
  } catch (err) {
    errors.push(`IndexedDB：${err?.message || err}`);
  }

  const caches = [];
  say("正在列出 Cache Storage");
  if (typeof globalThis.caches?.keys === "function") {
    try {
      const names = await globalThis.caches.keys();
      for (const name of names) {
        say(`正在列出缓存 ${name}`);
        const cache = await globalThis.caches.open(name);
        const requests = await cache.keys();
        if (!requests.length) {
          caches.push({ cache: name, url: "", bytes: 0, note: "没有条目" });
          continue;
        }
        for (const request of requests) {
          const url = typeof request === "string" ? request : request?.url || "";
          try {
            const response = await cache.match(request);
            const sized = response
              ? await responseBodyBytes(response, (bytes) => say(`正在数 ${name} 的正文，已读 ${bytes} 字节`))
              : { bytes: 0, note: "" };
            caches.push({ cache: name, url, bytes: sized.bytes, note: sized.note || "" });
          } catch (err) {
            errors.push(`缓存 ${name} ${url}：${err?.message || err}`);
            caches.push({ cache: name, url, bytes: null, note: "读不到" });
          }
        }
      }
    } catch (err) {
      errors.push(`Cache Storage：${err?.message || err}`);
    }
  } else {
    errors.push("Cache Storage：读不到 caches");
  }

  let usage = null;
  let quota = null;
  let usageDetails = null;
  try {
    const est = await navigator.storage?.estimate?.();
    if (est) {
      usage = Number.isFinite(Number(est.usage)) ? Number(est.usage) : null;
      quota = Number.isFinite(Number(est.quota)) ? Number(est.quota) : null;
      usageDetails = numericUsageDetails(est.usageDetails);
    }
  } catch (err) {
    errors.push(`storage.estimate：${err?.message || err}`);
  }

  let localStorageBytes = null;
  try {
    if (typeof localStorage !== "undefined") localStorageBytes = webStorageBytes(localStorage);
  } catch (err) {
    errors.push(`localStorage：${err?.message || err}`);
  }
  let sessionStorageBytes = null;
  try {
    if (typeof sessionStorage !== "undefined") sessionStorageBytes = webStorageBytes(sessionStorage);
  } catch (err) {
    errors.push(`sessionStorage：${err?.message || err}`);
  }
  let cookie = null;
  try {
    if (typeof document !== "undefined") {
      cookie = { bytes: new TextEncoder().encode(String(document.cookie || "")).byteLength };
    }
  } catch (err) {
    errors.push(`Cookie：${err?.message || err}`);
  }

  const serviceWorkers = [];
  try {
    if (navigator.serviceWorker?.getRegistrations) {
      say("正在列出服务线程");
      const regs = await navigator.serviceWorker.getRegistrations();
      for (const reg of regs || []) {
        serviceWorkers.push({
          scope: reg?.scope || "",
          script: reg?.active?.scriptURL || reg?.waiting?.scriptURL || reg?.installing?.scriptURL || "",
        });
      }
    } else {
      errors.push("服务线程：列不出注册");
    }
  } catch (err) {
    errors.push(`服务线程：${err?.message || err}`);
  }

  say("正在读 WebKit 存储占用");
  const webkitTemporary = await queryWebkitStorage(navigator.webkitTemporaryStorage);
  const webkitPersistent = await queryWebkitStorage(navigator.webkitPersistentStorage);

  return {
    usage,
    quota,
    usageDetails,
    opfs,
    opfsDirs,
    idb,
    caches,
    localStorage: localStorageBytes,
    sessionStorage: sessionStorageBytes,
    cookie,
    serviceWorkers,
    webkitTemporary,
    webkitPersistent,
    errors,
  };
}

