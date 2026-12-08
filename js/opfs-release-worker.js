/** 在 worker 里把明文截成 0 再删。WebKit 只 unlink 时不会把网站数据的数字降下来。 */
self.onmessage = async (event) => {
  const data = event.data || {};
  const id = data.id;
  const parts = Array.isArray(data.parts) ? data.parts.map((part) => String(part)) : [];
  const name = String(data.name || "");
  try {
    const segments = [...parts, name];
    if (
      !name ||
      parts[0] !== "exports" ||
      segments.some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          part.includes("/") ||
          part.includes("\\") ||
          part === "videos" ||
          part === "thumbs"
      )
    ) {
      throw new Error("protected");
    }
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
