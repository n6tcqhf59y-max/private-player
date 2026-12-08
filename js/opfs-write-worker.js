/** 用同步句柄原地写入。createWritable 成功关闭后，iOS 会在 Safari 临时目录留下整份副本，网页删不掉。 */

function badSegment(part) {
  return !part || part === "." || part === ".." || part.includes("/") || part.includes("\\") || part.includes("\0");
}

function writeAllowed(parts, name) {
  const list = Array.isArray(parts) ? parts.map((part) => String(part)) : [];
  const fileName = String(name || "");
  if (!fileName || badSegment(fileName) || !list.length || list.some(badSegment)) return false;
  if (list[0] === "videos" || list[0] === "thumbs") return list.length === 1;
  if (list[0] === "exports") return list.length <= 3;
  return false;
}

let access = null;
let dir = null;
let fileName = "";
let offset = 0;

function closeAccess() {
  if (!access) return;
  try {
    access.flush();
  } catch {
    /* 句柄可能已经坏了 */
  }
  try {
    access.close();
  } catch {
    /* 忽略 */
  }
  access = null;
}

self.onmessage = async (event) => {
  const data = event.data || {};
  const id = data.id;
  try {
    if (data.op === "open") {
      const parts = Array.isArray(data.parts) ? data.parts.map((part) => String(part)) : [];
      const name = String(data.name || "");
      if (!writeAllowed(parts, name)) throw new Error("protected");
      closeAccess();
      dir = await navigator.storage.getDirectory();
      for (const part of parts) {
        dir = await dir.getDirectoryHandle(part, { create: true });
      }
      fileName = name;
      const fileHandle = await dir.getFileHandle(name, { create: true });
      access = await fileHandle.createSyncAccessHandle();
      access.truncate(0);
      offset = 0;
      self.postMessage({ id, ok: true });
      return;
    }
    if (data.op === "write") {
      if (!access) throw new Error("closed");
      const bytes = new Uint8Array(data.buffer);
      let written = 0;
      while (written < bytes.byteLength) {
        const n = access.write(bytes.subarray(written), { at: offset });
        if (!Number.isFinite(n) || n <= 0) throw new Error("write");
        written += n;
        offset += n;
      }
      self.postMessage({ id, ok: true });
      return;
    }
    if (data.op === "close") {
      if (access) {
        access.flush();
        access.close();
        access = null;
      }
      self.postMessage({ id, ok: true, bytes: offset });
      return;
    }
    if (data.op === "abort") {
      if (access) {
        try {
          access.truncate(0);
          access.flush();
        } catch {
          /* 截断失败也要关掉句柄 */
        }
        try {
          access.close();
        } catch {
          /* 忽略 */
        }
        access = null;
      }
      if (dir && fileName) {
        try {
          await dir.removeEntry(fileName);
        } catch {
          /* 文件可能还没建出来 */
        }
      }
      self.postMessage({ id, ok: true });
      return;
    }
    throw new Error("bad-op");
  } catch (err) {
    closeAccess();
    self.postMessage({ id, ok: false, message: String(err?.message || err) });
  }
};
