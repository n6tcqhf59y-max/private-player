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
  const local = Number(snapshot?.localStorage?.bytes) || 0;
  const session = Number(snapshot?.sessionStorage?.bytes) || 0;
  const cookie = Number(snapshot?.cookie?.bytes) || 0;
  return opfs + idb + caches + local + session + cookie;
}

function human(bytes, format) {
  return formatMeasured(bytes, format);
}

const USAGE_DETAIL_LABELS = {
  indexedDB: "IndexedDB",
  caches: "Cache Storage",
  serviceWorkerRegistrations: "服务线程注册",
  fileSystem: "文件系统",
};

/** 锁屏上不用往下翻就能读到的几行。Safari 设置里的网站数据没有页面接口。 */
export function storageReportSummary(snapshot, format) {
  const listed = listedStorageBytes(snapshot);
  const videos = (snapshot?.opfs || []).filter((file) => file?.parts?.[0] === "videos");
  const lines = [
    `视频约 ${human(sumBytes(videos), format)}`,
    `本页能看到的合计约 ${human(listed, format)}`,
  ];
  if (snapshot?.usage == null || !Number.isFinite(Number(snapshot.usage))) {
    lines.push("浏览器 storage.estimate：读不到");
  } else {
    const usage = Number(snapshot.usage);
    const gap = Math.trunc(usage - listed);
    const relation =
      gap === 0
        ? "和本页能列出的一样"
        : gap > 0
          ? `比本页能列出的多 ${human(gap, format)}`
          : `比本页能列出的少 ${human(-gap, format)}`;
    lines.push(`浏览器 storage.estimate 约 ${human(usage, format)}，${relation}`);
    if (gap > 1024 * 1024) {
      lines.push(
        "多出的占用已经没有对应文件。先导出加密备份，再到系统设置里清掉本站网站数据，然后从备份恢复。"
      );
    }
  }
  if (snapshot?.webkitTemporary?.usage != null && Number.isFinite(Number(snapshot.webkitTemporary.usage))) {
    lines.push(`WebKit 临时存储约 ${human(snapshot.webkitTemporary.usage, format)}`);
  }
  if (snapshot?.webkitPersistent?.usage != null && Number.isFinite(Number(snapshot.webkitPersistent.usage))) {
    lines.push(`WebKit 持久存储约 ${human(snapshot.webkitPersistent.usage, format)}`);
  }
  lines.push("本页看不到 Safari 设置里的网站数据，只能看到下面这些");
  lines.push(
    "设置里 Safari 如果远大于上面的数字，多出来的是系统临时文件，重新打开删不掉。先导出加密备份，再在「iPhone 储存空间」里点 Safari浏览器，清掉文稿与数据，然后从备份恢复。"
  );
  return lines;
}

function boxLine(label, box, format) {
  if (box == null || !Number.isFinite(Number(box.bytes))) return `${label}：读不到`;
  const keys = Number.isFinite(Number(box.keys)) ? `，${box.keys} 个键` : "";
  return `${label}：${formatMeasured(box.bytes, format)}${keys}`;
}

function webkitLine(label, box, format) {
  if (box == null) return `${label}接口：没有`;
  if (!Number.isFinite(Number(box.usage))) return `${label}：读不到`;
  const quota =
    box.quota != null && Number.isFinite(Number(box.quota)) ? `，配额 ${formatMeasured(box.quota, format)}` : "";
  return `${label}约 ${formatMeasured(box.usage, format)}${quota}`;
}

export function formatStorageReport(snapshot, format) {
  const summary = storageReportSummary(snapshot, format);
  const detail = storageReportDetail(snapshot, format);
  return `${summary.join("\n")}\n\n${detail}`;
}

function detailLabel(key) {
  return USAGE_DETAIL_LABELS[key] || `其他（${key}）`;
}

function comparedDetail(label, reported, ours, format) {
  const gap = Math.trunc(Number(reported) - Number(ours));
  const relation =
    gap === 0
      ? "和本页逐项加出的一样"
      : gap > 0
        ? `比本页逐项加出的多 ${formatMeasured(gap, format)}`
        : `比本页逐项加出的少 ${formatMeasured(-gap, format)}`;
  return `${label}：浏览器分项 ${formatMeasured(reported, format)}，${relation}`;
}

/** 第一段是锁屏摘要，接着逐项列出本页能读到的占用。 */
export function storageReportDetail(snapshot, format) {
  const opfs = Array.isArray(snapshot?.opfs) ? snapshot.opfs : [];
  const videos = opfs.filter((file) => file?.parts?.[0] === "videos");
  const thumbs = opfs.filter((file) => file?.parts?.[0] === "thumbs");
  const otherFiles = opfs.filter((file) => file?.parts?.[0] !== "videos");
  const videoBytes = sumBytes(videos);
  const thumbBytes = sumBytes(thumbs);
  const idbRows = Array.isArray(snapshot?.idb) ? snapshot.idb : [];
  const cacheRows = Array.isArray(snapshot?.caches) ? snapshot.caches : [];
  const idbBytes = sumBytes(idbRows);
  const cacheBytes = sumBytes(cacheRows);
  const opfsBytes = sumBytes(opfs);
  const listed = listedStorageBytes(snapshot);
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
    `本页逐项加出（OPFS + IndexedDB + Cache Storage + localStorage + sessionStorage + Cookie）：${formatMeasured(listed, format)}`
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
  lines.push("Cache Storage（含服务线程缓存和旧缓存）：");
  if (!cacheRows.length) lines.push("没有，0 字节");
  const byCache = new Map();
  for (const row of cacheRows) {
    const name = row.cache || "（未命名缓存）";
    if (!byCache.has(name)) byCache.set(name, []);
    byCache.get(name).push(row);
  }
  for (const [name, rows] of byCache) {
    const sized = rows.filter((row) => row?.url);
    lines.push(`${name}：${formatMeasured(sumBytes(sized), format)}，${sized.length} 条`);
    for (const row of rows) {
      if (!row?.url) {
        lines.push("  没有条目，0 字节");
        continue;
      }
      const note = row.note ? `，${row.note}` : "";
      const size = row.bytes == null ? "读不到" : formatMeasured(row.bytes, format);
      lines.push(`  ${row.url}：${size}${note}`);
    }
  }
  lines.push("");
  lines.push("localStorage、sessionStorage、Cookie（只含本页能读到的）：");
  lines.push(boxLine("localStorage", snapshot?.localStorage, format));
  lines.push(boxLine("sessionStorage", snapshot?.sessionStorage, format));
  lines.push(boxLine("Cookie", snapshot?.cookie, format));
  lines.push("");
  lines.push("服务线程注册（没有单独的字节数，缓存字节在上面的 Cache Storage）：");
  const workers = Array.isArray(snapshot?.serviceWorkers) ? snapshot.serviceWorkers : [];
  if (!workers.length) lines.push("没有，0 字节");
  for (const worker of workers) {
    lines.push(`  ${worker.scope || "（无 scope）"} ${worker.script || ""}`.trim());
  }
  lines.push("");
  lines.push("storage.estimate 的分项 usageDetails：");
  const details = snapshot?.usageDetails;
  if (!details || typeof details !== "object") {
    lines.push("没有。浏览器没有把占用拆开。");
  } else {
    const ours = {
      indexedDB: idbBytes,
      caches: cacheBytes,
      fileSystem: opfsBytes,
    };
    const keys = Object.keys(details);
    if (!keys.length) lines.push("没有。浏览器没有把占用拆开。");
    for (const key of keys) {
      const reported = Number(details[key]);
      if (!Number.isFinite(reported)) continue;
      if (Object.prototype.hasOwnProperty.call(ours, key)) {
        lines.push(comparedDetail(detailLabel(key), reported, ours[key], format));
      } else {
        lines.push(`${detailLabel(key)}：${formatMeasured(reported, format)}`);
      }
    }
  }
  lines.push("");
  lines.push(webkitLine("WebKit 临时存储", snapshot?.webkitTemporary, format));
  lines.push(webkitLine("WebKit 持久存储", snapshot?.webkitPersistent, format));
  lines.push("");
  lines.push(
    "这一页只核对。解锁后会清掉明文暂存、不在目录里的残留，以及更旧的程序缓存。目录里的加密视频会留下。"
  );
  const errors = Array.isArray(snapshot?.errors) ? snapshot.errors.filter(Boolean) : [];
  if (errors.length) {
    lines.push("");
    lines.push("没读到的：");
    for (const error of errors) lines.push(`- ${error}`);
  }
  return lines.join("\n");
}
