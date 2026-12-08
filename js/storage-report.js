/** 把一次只读测量写成中文。不删除任何文件。 */

export function byteSizeOfValue(value) {
  if (value == null) return { bytes: 0, kind: "empty" };
  if (typeof Blob !== "undefined" && value instanceof Blob) return { bytes: value.size || 0, kind: "blob" };
  if (typeof value.size === "number" && typeof value.arrayBuffer === "function") {
    return { bytes: value.size || 0, kind: "blob" };
  }
  if (value instanceof ArrayBuffer) return { bytes: value.byteLength || 0, kind: "buffer" };
  if (ArrayBuffer.isView(value)) return { bytes: value.byteLength || 0, kind: "buffer" };
  if (typeof value === "string") {
    return { bytes: new TextEncoder().encode(value).byteLength, kind: "text" };
  }
  try {
    const json = JSON.stringify(value);
    return { bytes: new TextEncoder().encode(json || "").byteLength, kind: "json" };
  } catch {
    return { bytes: 0, kind: "unreadable" };
  }
}

function sumBytes(rows) {
  let total = 0;
  for (const row of rows || []) total += Math.max(0, Number(row?.bytes) || 0);
  return total;
}

function formatMeasured(bytes, format) {
  const n = Number(bytes);
  if (!Number.isFinite(n)) return "读不到";
  const whole = Math.trunc(n);
  const shown = format(Math.abs(whole));
  return `${whole < 0 ? "-" : ""}${shown}（${whole} 字节）`;
}

function kindLabel(kind) {
  if (kind === "blob") return "文件";
  if (kind === "buffer") return "二进制";
  if (kind === "text") return "文本";
  if (kind === "json") return "按 JSON 文本计";
  if (kind === "empty") return "空";
  return "读不出大小";
}

export function listedStorageBytes(snapshot) {
  const opfs = sumBytes(snapshot?.opfs);
  const idb = sumBytes(snapshot?.idb);
  const caches = sumBytes(snapshot?.caches);
  return opfs + idb + caches;
}

/** 第一段是 videos/ 和 thumbs/，接着是 estimate 与能列出的合计，然后逐项列出 videos/ 以外的占用。 */
export function formatStorageReport(snapshot, format) {
  const opfs = Array.isArray(snapshot?.opfs) ? snapshot.opfs : [];
  const videos = opfs.filter((file) => file?.parts?.[0] === "videos");
  const thumbs = opfs.filter((file) => file?.parts?.[0] === "thumbs");
  const otherFiles = opfs.filter((file) => file?.parts?.[0] !== "videos");
  const videoBytes = sumBytes(videos);
  const thumbBytes = sumBytes(thumbs);
  const otherBytes = sumBytes(otherFiles);
  const idbRows = Array.isArray(snapshot?.idb) ? snapshot.idb : [];
  const cacheRows = Array.isArray(snapshot?.caches) ? snapshot.caches : [];
  const idbBytes = sumBytes(idbRows);
  const cacheBytes = sumBytes(cacheRows);
  const listed = videoBytes + otherBytes + idbBytes + cacheBytes;
  const lines = [];
  lines.push(`加密视频 videos/：${formatMeasured(videoBytes, format)}，${videos.length} 个文件`);
  for (const file of videos) {
    lines.push(`  ${[...file.parts, file.name].join("/")}：${formatMeasured(file.bytes, format)}`);
  }
  lines.push(`缩略图 thumbs/：${formatMeasured(thumbBytes, format)}，${thumbs.length} 个文件`);
  for (const file of thumbs) {
    lines.push(`  ${[...file.parts, file.name].join("/")}：${formatMeasured(file.bytes, format)}`);
  }
  lines.push("缩略图的字节也列在下面的 OPFS 里，合计只算一次。");
  lines.push("");
  lines.push(
    `本站占用 storage.estimate：${snapshot?.usage == null ? "读不到" : formatMeasured(snapshot.usage, format)}`
  );
  if (snapshot?.quota != null) lines.push(`配额：${formatMeasured(snapshot.quota, format)}`);
  lines.push(`能列出的合计：${formatMeasured(listed, format)}`);
  lines.push(
    snapshot?.usage == null
      ? "占用减去能列出的：无法比较"
      : `占用减去能列出的：${formatMeasured(snapshot.usage - listed, format)}`
  );
  lines.push(
    `四项相加（videos/ + videos/ 以外的 OPFS + IndexedDB + Cache Storage）：${formatMeasured(listed, format)}`
  );
  lines.push("");
  lines.push("videos/ 以外的 OPFS：");
  const groups = new Map();
  for (const dir of snapshot?.opfsDirs || []) {
    const top = String(dir).split("/")[0];
    if (!top || top === "videos") continue;
    if (!groups.has(top)) groups.set(top, []);
  }
  for (const file of otherFiles) {
    const top = file?.parts?.[0] || "（根目录文件）";
    if (!groups.has(top)) groups.set(top, []);
    groups.get(top).push(file);
  }
  if (!groups.size) lines.push("没有，0 字节");
  for (const [top, files] of groups) {
    lines.push(`${top}/：${formatMeasured(sumBytes(files), format)}，${files.length} 个文件`);
    for (const file of files) {
      const path = [...(file.parts || []), file.name].filter(Boolean).join("/");
      lines.push(`  ${path}：${formatMeasured(file.bytes, format)}`);
    }
  }
  lines.push("");
  lines.push("IndexedDB：");
  if (!idbRows.length) lines.push("没有，0 字节");
  const byDb = new Map();
  for (const row of idbRows) {
    const db = row.db || "（未命名数据库）";
    if (!byDb.has(db)) byDb.set(db, []);
    byDb.get(db).push(row);
  }
  for (const [db, rows] of byDb) {
    lines.push(`${db}：${formatMeasured(sumBytes(rows), format)}，${rows.length} 个键`);
    for (const row of rows) {
      lines.push(
        `  ${row.store} / ${row.key}：${formatMeasured(row.bytes, format)}（${kindLabel(row.kind)}）`
      );
    }
  }
  lines.push("");
  lines.push("Cache Storage：");
  if (!cacheRows.length) lines.push("没有，0 字节");
  const byCache = new Map();
  for (const row of cacheRows) {
    const name = row.cache || "（未命名缓存）";
    if (!byCache.has(name)) byCache.set(name, []);
    byCache.get(name).push(row);
  }
  for (const [name, rows] of byCache) {
    lines.push(`${name}：${formatMeasured(sumBytes(rows), format)}，${rows.length} 条`);
    for (const row of rows) {
      lines.push(`  ${row.url}：${formatMeasured(row.bytes, format)}`);
    }
  }
  lines.push("");
  lines.push("这一版只核对，不删除。");
  const errors = Array.isArray(snapshot?.errors) ? snapshot.errors.filter(Boolean) : [];
  if (errors.length) {
    lines.push("");
    lines.push("没读到的：");
    for (const error of errors) lines.push(`- ${error}`);
  }
  return lines.join("\n");
}
