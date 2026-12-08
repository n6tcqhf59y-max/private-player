/** 在 worker 里把文件截成 0 再删。WebKit 只 unlink 时不会把网站数据的数字降下来。 */
/** 与 storage-cleanup.js 的 opfsReleaseAllowed 保持一致：exports 明文，以及 owned 的加密视频和缩略图。 */

function badOpfsSegment(part) {
  return !part || part === "." || part === ".." || part.includes("/") || part.includes("\\") || part.includes("\0");
}

function opfsReleaseAllowed(parts, name, intent) {
  const list = Array.isArray(parts) ? parts.map((part) => String(part)) : [];
  const fileName = String(name || "");
  const segments = [...list, fileName];
  if (!fileName || segments.some(badOpfsSegment)) return false;
  if (segments.some((part) => part === "videos" || part === "thumbs")) {
    if (intent !== "owned" || list.length !== 1) return false;
    if (list[0] === "videos") return fileName.endsWith(".pvid");
    if (list[0] === "thumbs") return fileName.endsWith(".pth");
    return false;
  }
  if (list[0] !== "exports") return false;
  return intent === "temp" || intent === "owned";
}

self.onmessage = async (event) => {
  const data = event.data || {};
  const id = data.id;
  const parts = Array.isArray(data.parts) ? data.parts.map((part) => String(part)) : [];
  const name = String(data.name || "");
  const intent = data.intent === "owned" ? "owned" : "temp";
  try {
    if (!opfsReleaseAllowed(parts, name, intent)) throw new Error("protected");
    let dir = await navigator.storage.getDirectory();
    for (const part of parts) {
      dir = await dir.getDirectoryHandle(part, { create: false });
    }
    const fileHandle = await dir.getFileHandle(name, { create: false });
    const access = await fileHandle.createSyncAccessHandle();
    let bytes = 0;
    try {
      bytes = access.getSize();
      access.truncate(0);
      access.flush();
    } finally {
      access.close();
    }
    await dir.removeEntry(name);
    self.postMessage({ id, ok: true, bytes });
  } catch (err) {
    self.postMessage({ id, ok: false, message: String(err?.message || err) });
  }
};
