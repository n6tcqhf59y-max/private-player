/** 明文暂存清理。不碰 videos/ 和 thumbs/ 里的加密原件。 */

export function isProtectedOpfsPath(parts) {
  return (Array.isArray(parts) ? parts : []).some((part) => part === "videos" || part === "thumbs");
}

export function isTempPlaintextIdbKey(key) {
  return String(key).startsWith("export-plain:");
}

function badOpfsSegment(part) {
  return (
    !part ||
    part === "." ||
    part === ".." ||
    part.includes("/") ||
    part.includes("\\") ||
    part.includes("\0")
  );
}

/**
 * temp 只允许 exports/ 里的明文。
 * owned 还允许 videos/*.pvid 和 thumbs/*.pth，供用户删除和清残留时把空间还回去。
 */
export function opfsReleaseAllowed(parts, name, intent) {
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

/** 目录里没有的 videos/*.pvid 和 thumbs/*.pth。 */
export function selectOrphanMedia(files, catalogIds) {
  const known = new Set((catalogIds || []).map((id) => String(id)));
  const items = [];
  for (const file of files || []) {
    const parts = Array.isArray(file?.parts) ? file.parts.map((part) => String(part)) : [];
    const name = String(file?.name || "");
    if (parts.length !== 1) continue;
    let kind = "";
    let id = "";
    if (parts[0] === "videos" && name.endsWith(".pvid")) {
      kind = "video";
      id = name.slice(0, -".pvid".length);
    } else if (parts[0] === "thumbs" && name.endsWith(".pth")) {
      kind = "thumb";
      id = name.slice(0, -".pth".length);
    } else {
      continue;
    }
    if (!id || known.has(id)) continue;
    items.push({ kind, id, parts, name });
  }
  return items;
}

/** OPFS 已有同名加密文件时，IndexedDB 里的 video: / thumb: 是重复副本。 */
export function selectRedundantIdbKeys(keys, present) {
  const videos = new Set((present?.videos || []).map((id) => String(id)));
  const thumbs = new Set((present?.thumbs || []).map((id) => String(id)));
  const out = [];
  for (const key of keys || []) {
    const text = String(key);
    if (text.startsWith("video:")) {
      const id = text.slice("video:".length);
      if (id && videos.has(id)) out.push(text);
    } else if (text.startsWith("thumb:")) {
      const id = text.slice("thumb:".length);
      if (id && thumbs.has(id)) out.push(text);
    }
  }
  return out;
}

/** 只留下 exports/ 里的明文（含没下完的）和 export-plain:。 */
export function selectTempPlaintext(found) {
  const items = [];
  for (const file of found?.opfsFiles || []) {
    const parts = Array.isArray(file?.parts) ? file.parts.map((part) => String(part)) : [];
    const name = String(file?.name || "");
    if (!name || isProtectedOpfsPath([...parts, name])) continue;
    if (parts[0] !== "exports") continue;
    items.push({
      kind: "opfs",
      parts,
      name,
      bytes: Math.max(0, Number(file?.bytes) || 0),
    });
  }
  for (const blob of found?.idbBlobs || []) {
    const key = String(blob?.key || "");
    if (!isTempPlaintextIdbKey(key)) continue;
    items.push({
      kind: "idb",
      key,
      bytes: Math.max(0, Number(blob?.bytes) || 0),
    });
  }
  return items;
}

/** 有字节数就按字节，否则按文件个数。 */
export function cleanupRatio({ doneBytes = 0, totalBytes = 0, doneCount = 0, totalCount = 0 } = {}) {
  if (totalBytes > 0) return Math.max(0, Math.min(1, doneBytes / totalBytes));
  if (totalCount > 0) return Math.max(0, Math.min(1, doneCount / totalCount));
  return 1;
}

export const CLEANUP_PROGRESS_TITLE = "清掉明文暂存";
export const CLEANUP_DONE_TITLE = "明文已经删掉";

export function cleanupStatusText({ doneBytes = 0, totalBytes = 0, doneCount = 0, totalCount = 0, format }) {
  const amount =
    totalBytes > 0
      ? `已删除 ${format(doneBytes)} / ${format(totalBytes)}`
      : `已删除 ${doneCount} / ${totalCount} 个文件`;
  return `${amount}。Safari 要等这些明文文件真正删掉，网站数据的数字才会下降。加密视频不会动。`;
}

export function cleanupDoneText({
  freedBytes = 0,
  failedCount = 0,
  usageBefore = null,
  usageAfter = null,
  format,
}) {
  let text = `已经删掉 ${format(freedBytes)}。`;
  if (usageBefore != null && usageAfter != null && usageAfter < usageBefore) {
    text += `本站占用从 ${format(usageBefore)} 降到 ${format(usageAfter)}。`;
  }
  text += "Safari 的网站数据要等这些明文文件真正删掉才会下降。加密视频还在库里。";
  if (failedCount > 0) text += `还有 ${failedCount} 个没删掉。`;
  return text;
}
