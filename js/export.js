/**
 * 解密导出的纯决策与文件名。
 *
 * 不变量：
 * - 导出前必须先看到未加密警告，用户确认后才解密。
 * - 系统分享面板打开，或下载被触发，才表示导出流程已经摆出来。
 * - 流程摆出来之后立刻移除资料库里的加密副本，不再询问是否保存成功。
 * - 在分享面板打开之前取消、解密失败、分享面板没能打开、或锁定，都不移除。
 * 多个文件能一次分享就一次分享。系统不能一次接收时，改为逐个确认导出，不打包。
 * 本模块不访问网络，也不读取任何真实视频。
 */

import { DECRYPT_BLOB_MAX_BYTES } from "./crypto.js";

export const PLAIN_EXPORT_WARNING =
  "导出的是未加密原视频，不再受播放器密码或面容保护。";

export const EXPORT_REMOVE_NOTE =
  "系统分享面板一旦打开，这次导出的文件会立刻从 gitbb 里移除，即使你在面板里取消也一样。";

export const EXPORT_APPLE_LIMIT_NOTE =
  "因苹果系统限制，无法一次性导出完毕，请逐个确认导出。";

export const EXPORT_HELP_PARAGRAPHS = [
  "点右上角「选择」，勾选一个或多个文件，再点「解密导出」。也可以在单个文件的删除框里点「解密导出」。",
  "确认导出之前会先说明这是未加密原视频，并且分享面板打开后会从 gitbb 里移除。",
  "如果系统能一次接收选中的视频，点一次「保存到系统…」就会全部交出去。",
  EXPORT_APPLE_LIMIT_NOTE,
  "请在系统分享里把文件存到「文件」、相册，或你自己的网盘。gitbb 不会把视频上传到开发者的服务器。网页应用不能直接写回原来的相册或文件夹。",
  `${PLAIN_EXPORT_WARNING}拿到该文件的人无需路径或面容即可播放。`,
  EXPORT_REMOVE_NOTE,
  "点「保存到系统…」之前如果取消，加密副本不会移除。解密失败、密钥不对，或分享面板没能打开，也不会移除。",
];

const MIME_EXT = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "video/x-matroska": ".mkv",
  "video/avi": ".avi",
  "video/x-msvideo": ".avi",
  "video/hevc": ".hevc",
};

const TERMINAL = new Set(["aborted", "presented"]);
const PRESENTED = new Set(["share-resolved", "share-aborted", "download-triggered"]);

/**
 * 一个视频直接分享原文件。
 * 多个视频在系统接受时一次分享全部文件。
 * 系统不接受时改为逐个导出，不打包。
 */
/**
 * 只把文件交给系统分享。
 * iPhone 存到「文件」时，会把 share 的 title 或 text 另存成一个「文本」。
 */
/** 超过此大小不用 Web Share，以免 iOS 把整段明文拷进内存杀页。 */
export const EXPORT_SHARE_MAX_BYTES = 32 * 1024 * 1024;

/**
 * WebKit 对单文件 ≥ 4GiB 的整文件读取会失败（file.stream / FileReaderLoader）。
 * 再先写出一份同样大的明文，5GB、6GB 会在「保存到文件」出现之前失败。
 * 不超过这个大小的大文件仍可先落到 OPFS 再下载。
 */
export const EXPORT_FULL_PLAIN_MAX_BYTES = 2 ** 32 - 1;

export function exportSkipsFullPlaintext(size) {
  return (Number(size) || 0) > EXPORT_FULL_PLAIN_MAX_BYTES;
}

/**
 * 大文件交给系统的方式。按明文原始大小判断，不用资料库里的 size。
 * memory-blob：不超过 256MB。整段解密后用顶层 a[download] 的 blob 链接，不带 target。
 * opfs-blob：超过 256MB、不超过 4GiB-1。明文按块写入 OPFS 暂存，再用同样的 blob 链接，不用隐藏下载页。
 * service-worker：超过 4GiB-1。仍走服务线程和隐藏框架，避免主屏幕里打开应用内地址换掉当前页。
 */
export function largeExportDelivery(size) {
  const n = Number(size) || 0;
  if (exportSkipsFullPlaintext(n)) return "service-worker";
  if (n > DECRYPT_BLOB_MAX_BYTES) return "opfs-blob";
  return "memory-blob";
}

/**
 * iPhone 的「保存到文件」经常是文档或框架导航，不是空 destination 的下载。
 * 这些请求也必须带回视频附件。返回空内容时，系统会把当前网页存成 HTML。
 */
export function exportNavigationStoresPlaintext(destination) {
  return (
    destination === "document" ||
    destination === "iframe" ||
    destination === "frame" ||
    destination === "embed" ||
    destination === "object"
  );
}

/** 半开区间 [start, end)，不用 ToInt32（`| 0` 会把 5GB、6GB 的偏移折回 2GB 以内）。 */
export function byteWindow(start, end, size) {
  const total = Math.max(0, Number(size) || 0);
  let from = Number(start);
  if (!Number.isFinite(from) || from < 0) from = 0;
  if (from > total) from = total;
  let to = end == null ? total : Number(end);
  if (!Number.isFinite(to) || to < from) to = from;
  if (to > total) to = total;
  return { start: from, end: to };
}

/** 大文件同源流式下载路径。id 现为会话 sid（按需解密直出），旧版曾用 tempPlainId。
 * 第三段必须带真实扩展名（如 .mp4）：iOS 对无扩展名导航常把保存名改成「原名.mp4.html」并打开不可关闭的 HTML 预览。 */
export function exportDownloadPath(tempId, token, fileName) {
  const id = encodeURIComponent(String(tempId || ""));
  const s = encodeURIComponent(String(token || ""));
  const raw = String(fileName || "export.bin").replace(/[/\\?#]/g, "_").trim() || "export.bin";
  // 路径末段禁止落成 .html / .htm，否则系统仍会按网页预览。
  const safe = /\.(html?|HTML?)$/.test(raw) ? `${raw}.bin` : raw;
  const name = encodeURIComponent(safe);
  return `./export-download/${id}/${name}?s=${s}`;
}

export const EXPORT_STREAM_TEMP_KEEP_MS = 30 * 60 * 1000;

/**
 * 大文件交给系统下载后，明文还要在磁盘上留一段时间，等系统拷完。
 * 大约每 32MB 留 15 秒，至少 1 分钟，最多 30 分钟。
 */
export function largePlainKeepMs(size) {
  const bytes = Math.max(0, Number(size) || 0);
  const steps = Math.max(1, Math.ceil(bytes / EXPORT_SHARE_MAX_BYTES));
  return Math.min(EXPORT_STREAM_TEMP_KEEP_MS, Math.max(60_000, steps * 15_000));
}

export const EXPORT_LARGE_DOWNLOAD_NOTE =
  "文件较大，已开始本机下载。请等待系统下载完成；软件里的原文件仍会保留。";

/** @deprecated 大文件已改为按需解密直出，不再用固定速度估算等待。保留导出名供旧测试兼容。 */
export const EXPORT_LARGE_SAVE_WAIT_BYTES_PER_MIN = 256 * 1024 * 1024;

/** @deprecated 见 createRateMeter / exportStreamStatusLines */
export const EXPORT_LARGE_SAVE_PREPARING_STATUS = "仍在准备";

/** @deprecated */
export const EXPORT_LARGE_SAVE_READY_NOTE =
  "系统保存窗口应该已经出现，可以去选保存位置。软件里的原文件仍会保留。";

/** @deprecated */
export function estimateLargeSaveWaitMinutes(size) {
  const bytes = Number(size) || 0;
  if (!(bytes > 0)) return 0;
  return Math.max(1, Math.round(bytes / EXPORT_LARGE_SAVE_WAIT_BYTES_PER_MIN));
}

/** @deprecated */
export function largeSaveWaitText(size) {
  const minutes = estimateLargeSaveWaitMinutes(size);
  if (!minutes) return "大约需要几分钟";
  return `大约需要 ${minutes} 分钟`;
}

/** @deprecated */
export function largeSavePreparingLines(size) {
  return [
    "正在准备保存。",
    `大文件${largeSaveWaitText(size)}。`,
    "请不要锁屏或关掉应用。",
    "系统窗口弹出后再选存放位置。",
    "软件里的原文件仍会保留。",
  ];
}

/** 大文件：解密完成后由用户点「保存到文件」，交给系统下载，不走会杀页的 Web Share。 */
export const EXPORT_LARGE_SAVE_TO_FILES_HINT =
  "解密完成后点「保存到文件」。系统会下载，或打开分享让你选「存储到文件」。文件一旦交给系统，加密副本会立刻从 gitbb 移除，即使你关掉面板也一样。点保存之前取消则不会移除。";

/** 超过 256MB、不到 4GiB：点击 blob 链接无法确认系统已收完整份，加密副本留在库里。 */
export const EXPORT_OPFS_BLOB_KEEP_NOTE =
  "这个大小的文件点「保存到文件」后，网页无法确认系统是否收完整份，加密副本会留在 gitbb。" +
  "请到「文件」里确认已经保存成功，再回到资料库，点该视频右上角的删除图标，然后点「删除」。" +
  "点保存之前停止、解密失败或保存没能开始，也不会移除。";

/** 点「保存到系统」之前的说明：大文件先本机解密，再交给系统；交给系统后立刻删库。 */
export const EXPORT_LARGE_KEEP_NOTE =
  "文件较大，点保存后将先在本机解密，再点「保存到文件」交给系统「存储到文件」。" +
  "文件一旦交给系统就会从 gitbb 移除，即使取消面板也一样。点保存之前停止、解密失败或没能开始保存，则不会移除。";

/**
 * 大文件直出响应使用的 Content-Type。
 * 用 octet-stream 降低 iOS 按 video/* 打开 Quick Look /「在某应用中打开」的概率，仍用原文件名保存。
 */
export function exportLargeDownloadMime() {
  return "application/octet-stream";
}

/**
 * 「请点保存」及同类导出说明：大文件先解密再分享，保存成功后移除；小文件仍用分享后移除说明。
 * 混选时两句都给出，以免小文件仍走 Web Share 时丢掉原移除说明。
 */
export function exportSavePanelNote(items) {
  const list = Array.isArray(items) ? items : items ? [items] : [];
  const hasOpfs = list.some((item) => largeExportDelivery(Number(item?.size) || 0) === "opfs-blob");
  const hasOtherLarge = list.some((item) => {
    const n = Number(item?.size) || 0;
    return n > EXPORT_SHARE_MAX_BYTES && largeExportDelivery(n) !== "opfs-blob";
  });
  const hasSmall = list.some((item) => (Number(item?.size) || 0) <= EXPORT_SHARE_MAX_BYTES);
  if (!hasOpfs && hasOtherLarge && hasSmall) return `${EXPORT_LARGE_KEEP_NOTE}${EXPORT_REMOVE_NOTE}`;
  if (!hasOpfs && hasOtherLarge) return EXPORT_LARGE_KEEP_NOTE;
  if (!hasOpfs) return EXPORT_REMOVE_NOTE;
  let text = EXPORT_OPFS_BLOB_KEEP_NOTE;
  if (hasOtherLarge) text += EXPORT_LARGE_KEEP_NOTE;
  if (hasSmall) text += EXPORT_REMOVE_NOTE;
  return text;
}

/**
 * 大文件或非 File 对象时不要走 Web Share（会整包进堆）。
 * files[].size 只读元数据，不会读内容。
 */
export function shouldShareExportFiles(files) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return false;
  for (const file of list) {
    if (!file) return false;
    if (typeof File !== "undefined" && !(file instanceof File)) return false;
    if ((Number(file.size) || 0) > EXPORT_SHARE_MAX_BYTES) return false;
  }
  return true;
}

/**
 * 大文件：不能仅因传输进度、transferred，或未经用户点保存的 download-triggered 就删。
 * 系统分享已经成功返回（share-resolved），或用户点了「保存到文件」且下载已经触发
 * （userSave + download-triggered，面板随后取消也不再留在库里）才删。
 * 点保存之前的取消、解密失败、锁定、分享没能打开，都不删。
 * 小文件 Web Share（含取消）以及小文件 download-triggered 仍按原规则删除。
 */
/** 已写出的明文字节盖住整份原文件时，才算这次流式导出完成。短 Range 探针不算。 */
export function exportDownloadCoversFile(plainSize, sent) {
  const total = Number(plainSize);
  const got = Number(sent);
  if (!Number.isFinite(total) || total < 0) return false;
  if (!Number.isFinite(got) || got < 0) return false;
  return got >= total;
}

/**
 * 服务线程可能同时有「框架里被取消的那次」和「下载管理器重拉的那次」。
 * 序号更小的取消或进度不能盖住更新的那次。没有序号的旧消息仍然接受。
 */
export function takeExportRequest(currentId, requestId) {
  if (requestId == null || requestId === "") return { accept: true, id: currentId ?? null };
  const id = Number(requestId);
  if (!Number.isFinite(id)) return { accept: true, id: currentId ?? null };
  const cur = Number(currentId);
  if (Number.isFinite(cur) && id < cur) return { accept: false, id: cur };
  return { accept: true, id };
}

export function shouldDeleteEncryptedCopyAfterHandoff({
  largeDownload = false,
  outcome,
  userSave = false,
  streamDownload = false,
} = {}) {
  if (largeDownload) {
    if (streamDownload) return Boolean(userSave) && outcome === "complete";
    if (outcome === "share-resolved") return true;
    if (userSave && outcome === "download-triggered") return true;
    return false;
  }
  return PRESENTED.has(outcome);
}

export function shareFilesPayload(files) {
  return { files };
}

export function chooseExportBundle(count, canShareMany) {
  const n = Number(count) || 0;
  if (n <= 1) return "file";
  if (canShareMany === true) return "files";
  return "sequential";
}

export function idsRemovedOnPresentation(ids, outcome, onlyId) {
  if (!PRESENTED.has(outcome)) return [];
  const list = uniqueExportIds(ids);
  if (typeof onlyId !== "string") return list;
  return list.includes(onlyId) ? [onlyId] : [];
}

export function remainingAfterStop(ids, doneCount) {
  const list = uniqueExportIds(ids);
  const done = Math.max(0, Number(doneCount) || 0);
  return list.slice(Math.min(done, list.length));
}

export const EXPORT_DONE_LABEL = "导出完毕";

/** 逐个导出还没到最后一个时，不要显示完成。一次分享或单个文件在面板打开后即完成。 */
export function exportFlowFinished(mode, index, total) {
  const count = Number(total) || 0;
  if (count < 1) return false;
  if (mode === "sequential") return Number(index) + 1 >= count;
  return mode === "file" || mode === "files";
}

export function uniqueExportIds(ids) {
  const out = [];
  const seen = new Set();
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function createExportSession(videoId) {
  if (typeof videoId !== "string" || !videoId) {
    throw new TypeError("需要视频 id");
  }
  return {
    videoId,
    phase: "idle",
    deleteArmed: false,
    deleted: false,
    handoff: null,
    cancelReason: null,
    rejected: false,
  };
}

function abort(session, reason) {
  return {
    ...session,
    phase: "aborted",
    cancelReason: reason,
    deleteArmed: false,
    deleted: false,
    rejected: false,
  };
}

function reduceExport(session, type) {
  switch (type) {
    case "accept-warning":
      if (session.phase !== "idle") return null;
      return { ...session, phase: "decrypting", rejected: false };
    case "decrypt-ok":
      if (session.phase !== "decrypting") return null;
      return { ...session, phase: "ready", rejected: false };
    case "decrypt-fail":
      if (session.phase !== "decrypting") return null;
      return abort(session, "decrypt-fail");
    case "wrong-key":
      if (session.phase !== "decrypting") return null;
      return abort(session, "wrong-key");
    case "share-resolved":
    case "share-aborted":
    case "download-triggered":
      if (session.phase !== "ready") return null;
      return {
        ...session,
        phase: "presented",
        handoff: type,
        deleteArmed: true,
        deleted: true,
        rejected: false,
      };
    case "share-failed":
      if (session.phase !== "ready") return null;
      return abort(session, "share-failed");
    case "cancel":
      return abort(session, "cancel");
    case "lock":
      return abort(session, "lock");
    default:
      return null;
  }
}

/**
 * 推进一次导出。分享面板已经打开，或下载已经触发时，deleteEncryptedCopy 为 true。
 */
export function applyExportAction(session, action) {
  if (!session || typeof session.videoId !== "string" || !session.videoId) {
    return { session, deleteEncryptedCopy: false, rejected: true };
  }
  if (TERMINAL.has(session.phase)) {
    return {
      session: { ...session, rejected: true },
      deleteEncryptedCopy: false,
      rejected: true,
    };
  }
  const type = action?.type;
  const next = reduceExport(session, type);
  if (!next || (next.deleted && !PRESENTED.has(type))) {
    return {
      session: { ...session, rejected: true },
      deleteEncryptedCopy: false,
      rejected: true,
    };
  }
  return {
    session: next,
    deleteEncryptedCopy: next.phase === "presented" && next.deleted === true,
    rejected: false,
  };
}

export function deletionAllowed(session) {
  return Boolean(session && session.phase === "presented" && session.deleted === true);
}

export function replayExport(videoId, steps) {
  let session = createExportSession(videoId);
  let deleteCalls = 0;
  const trace = [];
  for (const type of steps) {
    const result = applyExportAction(session, { type });
    session = result.session;
    if (result.deleteEncryptedCopy) deleteCalls += 1;
    trace.push({
      type,
      phase: session.phase,
      deleted: session.deleted,
      deleteArmed: Boolean(session.deleteArmed),
      rejected: result.rejected,
      deleteEncryptedCopy: result.deleteEncryptedCopy,
    });
  }
  return { session, deleteCalls, trace };
}

/** 分享面板打开期间不能自动锁定，否则可能打断系统分享。锁定本身也不删除。 */
export function shouldSuppressAutoLock(flags) {
  if (!flags) return false;
  if (flags.exportShareActive) return true;
  if (flags.exportDownloadActive) return true;
  if (flags.exportStreamActive) {
    const hiddenMs = Number(flags.exportHiddenMs);
    if (Number.isFinite(hiddenMs) && hiddenMs >= EXPORT_HIDDEN_SUPPRESS_MAX_MS) return false;
    return true;
  }
  return Number(flags.busy) > 0;
}

/**
 * 分享进行中不要撤销 Blob URL。
 * 下载刚触发时给浏览器一点时间读取；锁定、取消、失败应立即撤销。
 * 返回 null 表示先不要撤销。
 */
export function plainUrlRevokeDelayMs({ shareActive = false, downloadTriggered = false, immediate = false } = {}) {
  if (shareActive) return null;
  if (immediate) return 0;
  if (downloadTriggered) return 15000;
  return 0;
}

export function exportContentType(name, mime) {
  const raw = String(mime || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (raw && raw !== "application/octet-stream") return raw;
  const lower = String(name || "").toLowerCase();
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".m4v") || lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".mkv")) return "video/x-matroska";
  if (lower.endsWith(".avi")) return "video/x-msvideo";
  return "video/mp4";
}

function extensionForMime(mime) {
  return MIME_EXT[mime] || "";
}

function splitExtension(filename) {
  const i = filename.lastIndexOf(".");
  if (i <= 0 || i === filename.length - 1 || filename.length - i > 8) {
    return { stem: filename, ext: "" };
  }
  return { stem: filename.slice(0, i), ext: filename.slice(i) };
}

export function exportFileName(name, mime) {
  const type = exportContentType(name, mime);
  let cleaned = String(name ?? "")
    .replace(/[\u0000-\u001f]/g, "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .trim();
  cleaned = cleaned.replace(/^\.+$/, "");
  const fallbackExt = extensionForMime(type) || ".mp4";
  if (!cleaned) return `视频${fallbackExt}`;
  let { stem, ext } = splitExtension(cleaned);
  if (!ext) ext = fallbackExt;
  if (!stem) stem = "视频";
  const max = 180;
  if (stem.length + ext.length > max) {
    stem = stem.slice(0, Math.max(1, max - ext.length));
  }
  return stem + ext;
}

export function bytesEqual(a, b) {
  const x = a instanceof Uint8Array ? a : new Uint8Array(a);
  const y = b instanceof Uint8Array ? b : new Uint8Array(b);
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i += 1) {
    if (x[i] !== y[i]) return false;
  }
  return true;
}

/* ===== appended helpers for on-demand export stream (Phase 0–2) ===== */

export const EXPORT_STREAM_MIN_BYTES = EXPORT_SHARE_MAX_BYTES;
export const EXPORT_WINDOW_BYTES = 4 * 1024 * 1024;
export const EXPORT_QUEUE_WINDOWS = 2;
export const EXPORT_START_TIMEOUT_MS = 30_000;
/** iPhone 常会先取消框架里的那次请求，再由下载管理器重拉。这段时间里不要当成保存失败。 */
export const EXPORT_HANDOFF_GRACE_MS = 4_000;
export const EXPORT_PULL_TIMEOUT_MS = 600_000;
export const EXPORT_PULL_RETRY = 2;
export const EXPORT_STALL_MS = 45_000;
export const EXPORT_PROGRESS_INTERVAL_MS = 500;
export const EXPORT_RATE_ALPHA = 0.2;
export const EXPORT_RATE_MIN_SAMPLE_MS = 8000;
export const EXPORT_SESSION_HARD_CAP_MS = 6 * 3600 * 1000;
export const EXPORT_HIDDEN_SUPPRESS_MAX_MS = 10 * 60 * 1000;

export const MSG_EXPORT_OPEN = "gitbb-export-open";
export const MSG_EXPORT_RANGE = "gitbb-export-range";
export const MSG_EXPORT_STARTED = "gitbb-export-download-started";
export const MSG_EXPORT_PROGRESS = "gitbb-export-progress";
export const MSG_EXPORT_END = "gitbb-export-end";
export const MSG_EXPORT_ABORT = "gitbb-export-abort";

export const EXPORT_FAIL_TEXT = {
  "no-controller": "请先完全关掉本应用，再从主屏幕重新打开一次，然后再保存。",
  "no-opfs": "这台设备的存储不支持大文件保存。",
  "no-share": "系统没能打开「存储到文件」分享。加密文件仍留在库里，可稍后再试。",
  "enc-missing": "这部视频的加密文件已经不在本机，资料库里只剩这条记录。",
  "bad-pvid": "文件已损坏或密钥不匹配，库内原件未改动。",
  "bad-key": "文件已损坏或密钥不匹配，库内原件未改动。",
  "start-timeout": "没能开始保存。库内原件未改动，请重试。",
  "page-gone": "传输被中断，可能因为锁屏或切换了应用。库内原件未改动，请重新保存。",
  "sw-gone": "传输被中断，可能因为锁屏或切换了应用。库内原件未改动，请重新保存。",
  "pull-timeout": "传输被中断，可能因为锁屏或切换了应用。库内原件未改动，请重新保存。",
  lock: "应用已锁定，保存已停止。库内原件未改动。",
  "user-cancel": "已取消。库内原件未改动。",
  "download-cancelled": "已取消。库内原件未改动。",
  "range-invalid": "内部错误，请重试。库内原件未改动。",
  "decrypt-fail": "文件已损坏或密钥不匹配，库内原件未改动。",
  "disk-full": "请清理 iPhone 空间后重试。库内原件未改动。",
};

const STREAM_ACTIVE = new Set(["starting", "streaming", "stalled", "ready"]);
const STREAM_TERMINAL = new Set(["transferred", "failed", "cancelled", "interrupted"]);

export function isExportStreamActive(state) {
  return STREAM_ACTIVE.has(state);
}

export function isExportStreamTerminal(state) {
  return STREAM_TERMINAL.has(state);
}

/**
 * 文件已经交给系统分享或系统保存后，再回到本页时不能停在没有「确定」的面板上。
 * 终态仍用原来的完成面板。点确定只关面板，不在这里停下载或删明文。
 */
export function shouldOfferHandoffEscape({
  shareActive = false,
  downloadStarted = false,
  userSaveRequested = false,
  streamState = "",
} = {}) {
  if (shareActive) return true;
  if (!(downloadStarted || userSaveRequested)) return false;
  if (isExportStreamTerminal(streamState)) return false;
  return true;
}

export function exportFailText(code) {
  return EXPORT_FAIL_TEXT[code] || "保存失败。库内原件未改动，请重试。";
}

export function formatExportEta(etaSec) {
  if (etaSec == null || !Number.isFinite(etaSec) || etaSec < 0) return null;
  if (etaSec < 60) return "不到 1 分钟";
  const minutes = Math.ceil(etaSec / 60);
  return `约 ${minutes} 分钟`;
}

export function createRateMeter({
  alpha = EXPORT_RATE_ALPHA,
  minSampleMs = EXPORT_RATE_MIN_SAMPLE_MS,
} = {}) {
  let rate = null;
  let sampleMs = 0;
  let last = null;
  return {
    reset() {
      rate = null;
      sampleMs = 0;
      last = null;
    },
    noteHiddenGap() {
      last = null;
    },
    update(sent, at = Date.now()) {
      const bytes = Number(sent) || 0;
      const now = Number(at) || Date.now();
      if (!last) {
        last = { sent: bytes, at: now };
        return { rateBps: null, sampleMs };
      }
      const dt = now - last.at;
      const db = bytes - last.sent;
      last = { sent: bytes, at: now };
      if (!(dt > 0) || db < 0) return { rateBps: sampleMs >= minSampleMs ? rate : null, sampleMs };
      const instant = (db * 1000) / dt;
      rate = rate == null ? instant : alpha * instant + (1 - alpha) * rate;
      sampleMs += dt;
      return { rateBps: sampleMs >= minSampleMs ? rate : null, sampleMs };
    },
    etaSec(remainingBytes) {
      if (sampleMs < minSampleMs || rate == null || rate <= 0) return null;
      const left = Math.max(0, Number(remainingBytes) || 0);
      return left / rate;
    },
    get ready() {
      return sampleMs >= minSampleMs && rate != null && rate > 0;
    },
  };
}

/**
 * 纯状态归约。event: { type, at?, sent?, failReason?, outcome? }
 * type: start | started | progress | stall-check | visibility | end | fail | cancel | lock | retry
 */
export function reduceExportStream(session, event) {
  if (!session) return null;
  const type = event?.type;
  const at = Number(event?.at) || Date.now();
  const cur = { ...session };
  if (STREAM_TERMINAL.has(cur.state) && type !== "retry") {
    return cur;
  }
  switch (type) {
    case "start":
      return {
        ...cur,
        state: "starting",
        failReason: null,
        startedAt: at,
        firstByteAt: null,
        lastProgressAt: at,
        sentBytes: 0,
        rateBps: null,
        etaSec: null,
        swStartedAt: null,
      };
    case "started":
      if (cur.state === "starting" || cur.state === "streaming" || cur.state === "stalled") {
        cur.state = "streaming";
        cur.swStartedAt = at;
        if (cur.firstByteAt == null) cur.firstByteAt = at;
        cur.lastProgressAt = at;
      }
      return cur;
    case "progress": {
      const sent = Math.max(0, Number(event.sent) || 0);
      if (cur.state === "starting" || cur.state === "streaming" || cur.state === "stalled") {
        cur.state = "streaming";
        cur.sentBytes = sent;
        cur.lastProgressAt = at;
        if (cur.firstByteAt == null && sent > 0) cur.firstByteAt = at;
        if (event.rateBps != null) cur.rateBps = event.rateBps;
        if (event.etaSec != null) cur.etaSec = event.etaSec;
      }
      return cur;
    }
    case "ready":
      if (cur.state === "starting" || cur.state === "streaming" || cur.state === "stalled" || cur.state === "ready") {
        cur.state = "ready";
        cur.failReason = null;
        if (event.sent != null) cur.sentBytes = Math.max(cur.sentBytes, Number(event.sent) || 0);
        else if (cur.plainSize) cur.sentBytes = Math.max(cur.sentBytes, Number(cur.plainSize) || 0);
        cur.lastProgressAt = at;
      }
      return cur;
    case "stall-check":
      if (
        cur.state === "streaming" &&
        cur.lastProgressAt != null &&
        at - cur.lastProgressAt > EXPORT_STALL_MS
      ) {
        cur.state = "stalled";
      }
      return cur;
    case "end": {
      const outcome = event.outcome || "complete";
      if (outcome === "complete") {
        cur.state = "transferred";
        cur.sentBytes = Math.max(cur.sentBytes, Number(event.sent) || cur.sentBytes);
        cur.failReason = null;
      } else if (outcome === "cancelled") {
        cur.state = "cancelled";
        cur.failReason = "download-cancelled";
      } else {
        cur.state = "interrupted";
        cur.failReason = event.failReason || "sw-gone";
      }
      return cur;
    }
    case "fail":
      cur.state = "failed";
      cur.failReason = event.failReason || "start-timeout";
      return cur;
    case "cancel":
      cur.state = "cancelled";
      cur.failReason = "user-cancel";
      return cur;
    case "lock":
      cur.state = "failed";
      cur.failReason = "lock";
      return cur;
    case "retry":
      if (cur.state === "interrupted" || cur.state === "failed" || cur.state === "stalled") {
        return {
          ...cur,
          state: "preflight",
          failReason: null,
          attempt: (Number(cur.attempt) || 1) + 1,
          sentBytes: 0,
          rateBps: null,
          etaSec: null,
          firstByteAt: null,
          lastProgressAt: null,
          swStartedAt: null,
          sheetHidden: false,
        };
      }
      return cur;
    default:
      return cur;
  }
}

export function exportStreamStatusLines(session, { wakeLockOk = true } = {}) {
  const name = session?.fileName || "视频";
  const total = Number(session?.plainSize) || 0;
  const sent = Math.min(Number(session?.sentBytes) || 0, total || Number.MAX_SAFE_INTEGER);
  const pct = total > 0 ? Math.min(100, Math.floor((sent / total) * 100)) : 0;
  const lines = [];
  const state = session?.state || "preflight";
  if (state === "starting" && session?.streamDownload) {
    lines.push("下载已经开始。只解密正在读取的字节，不会把整段明文放进内存。");
    lines.push("若系统还没开始读，加密副本仍留在库里。请留在本应用直到下载结束。");
  } else if (state === "starting") {
    lines.push("正在本机解密。完成后请点「保存到文件」，系统会下载到「文件」。");
    lines.push(
      largeExportDelivery(total) === "opfs-blob" ? EXPORT_OPFS_BLOB_KEEP_NOTE : EXPORT_LARGE_SAVE_TO_FILES_HINT
    );
    if (!wakeLockOk) {
      lines.push("请保持屏幕常亮。若常自动锁屏，可临时把系统自动锁定设为永不。");
    } else {
      lines.push("请保持屏幕常亮并留在本应用。");
    }
  } else if (state === "streaming") {
    lines.push(`正在解密 ${formatBytesSafe(sent)} / ${formatBytesSafe(total)}（${pct}%）`);
    if (session?.etaSec == null) {
      lines.push("正在测速…");
    } else {
      const eta = formatExportEta(session.etaSec);
      lines.push(`解密中。预计还需${eta}（会随实际速度变化）。`);
    }
    if (session?.streamDownload) {
      lines.push("系统读到哪里就解密到哪里。请在系统里选「存储到文件」。");
    } else {
      lines.push("解密完成后请点「保存到文件」。");
      lines.push(
        largeExportDelivery(total) === "opfs-blob" ? EXPORT_OPFS_BLOB_KEEP_NOTE : EXPORT_LARGE_SAVE_TO_FILES_HINT
      );
    }
    if (!wakeLockOk) {
      lines.push("若常自动锁屏，可临时把系统自动锁定设为永不。");
    }
  } else if (state === "stalled") {
    lines.push(`正在解密 ${formatBytesSafe(sent)} / ${formatBytesSafe(total)}（${pct}%）`);
    lines.push("解密好像停住了。");
  } else if (state === "ready" && session?.streamDownload && !session?.downloadStarted) {
    lines.push("这个视频较大，不会先解密出整份明文，也不会用系统分享。");
    lines.push("请点「保存到文件」。下载开始后只解密正在读取的部分，再交给系统保存。");
    lines.push("下载真正开始之前取消，加密副本不会移除。");
  } else if (state === "ready") {
    lines.push(`解密已完成（${formatBytesSafe(total)}）。`);
    if (session?.libraryRemoved) {
      lines.push("已交给系统。这条加密视频已从 gitbb 移除。");
      lines.push("请到「文件」里确认。关掉系统面板也不会把这一份留在 gitbb。");
    } else if (session?.libraryRemoveFailed) {
      lines.push("没能从 gitbb 移除这条加密视频，它仍在库里。");
    } else if (session?.downloadStarted) {
      if (largeExportDelivery(total) === "opfs-blob") {
        lines.push("已开始保存。网页无法确认系统是否收完整份，这条加密视频仍留在 gitbb。");
        lines.push("请到「文件」里确认保存成功。确认后回到资料库，点该视频右上角的删除图标，再点「删除」。");
      } else {
        lines.push("已开始保存。正在从 gitbb 移除…");
        lines.push("若系统打开的是预览，请在分享里选「存储到文件」。");
      }
    } else {
      lines.push("请点「保存到文件」。原视频交给系统下载，不会整段放进内存。");
      lines.push(
        largeExportDelivery(total) === "opfs-blob" ? EXPORT_OPFS_BLOB_KEEP_NOTE : EXPORT_LARGE_SAVE_TO_FILES_HINT
      );
    }
  } else if (state === "transferred") {
    lines.push(`解密与系统保存已完成（${formatBytesSafe(total)}）。`);
    if (session?.libraryRemoved) {
      lines.push("这条加密视频已从 gitbb 移除。");
      lines.push("点「确定」关闭本面板并回到资料库。");
    } else if (session?.libraryRemoveFailed) {
      lines.push("没能从 gitbb 移除这条加密视频，它仍在库里。");
      lines.push("点「确定」关闭本面板并回到资料库。");
    } else if (session?.saveConfirmed) {
      lines.push("系统分享已完成，正在从 gitbb 移除…");
    } else {
      lines.push("请在系统分享里选「存储到文件」。若已取消，文件仍留在库里。");
      lines.push(EXPORT_LARGE_SAVE_TO_FILES_HINT);
    }
  } else if (state === "interrupted" || state === "failed" || state === "cancelled") {
    lines.push(exportFailText(session?.failReason));
  } else {
    lines.push("正在准备保存…");
  }
  return { title: exportStreamTitle(state), lines, progressRatio: total > 0 ? sent / total : 0 };
}

function exportStreamTitle(state) {
  if (state === "starting") return "正在交给系统保存";
  if (state === "streaming") return "正在交给系统保存";
  if (state === "stalled") return "传输好像停住了";
  if (state === "ready") return "请保存到文件";
  if (state === "transferred") return "已交给系统";
  if (state === "cancelled") return "已取消";
  if (state === "failed" || state === "interrupted") return "保存未完成";
  return "正在准备保存";
}

/** Web Share 因用户激活过期/被拒（长异步后常见），不是传输中断。 */
export function isShareActivationError(err) {
  const name = err?.name || "";
  return name === "NotAllowedError" || name === "InvalidStateError";
}

function formatBytesSafe(n) {
  const num = Number(n) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** 合成测试明文：块序号与块内偏移的确定模式，不读任何真实视频。 */
export function syntheticPlainBytes(offset, length, chunkSize = 1024 * 1024) {
  const out = new Uint8Array(Math.max(0, Number(length) || 0));
  const span = Number(chunkSize) || 1024 * 1024;
  const base = Math.max(0, Number(offset) || 0);
  for (let i = 0; i < out.length; i += 1) {
    const abs = base + i;
    const chunkIndex = Math.floor(abs / span);
    const within = abs % span;
    out[i] = (chunkIndex * 131 + within + 17) & 0xff;
  }
  return out;
}

export function randomToken16() {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  let s = "";
  for (let i = 0; i < b.length; i += 1) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

