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

/** 大文件同源流式下载路径（由 Service Worker 从 OPFS 输出，页面不要 createObjectURL）。 */
export function exportDownloadPath(tempId, token) {
  const id = encodeURIComponent(String(tempId || ""));
  const s = encodeURIComponent(String(token || ""));
  return `./export-download/${id}?s=${s}`;
}

export const EXPORT_STREAM_TEMP_KEEP_MS = 30 * 60 * 1000;

export const EXPORT_LARGE_DOWNLOAD_NOTE =
  "文件较大，已开始本机下载。请等待系统下载完成；软件里的原文件仍会保留。";

/** 估算等到系统保存窗口的保守速度，只用于整分钟提示，不是实测。 */
export const EXPORT_LARGE_SAVE_WAIT_BYTES_PER_MIN = 256 * 1024 * 1024;

export const EXPORT_LARGE_SAVE_PREPARING_STATUS = "仍在准备";

export const EXPORT_LARGE_SAVE_READY_NOTE =
  "系统保存窗口应该已经出现，可以去选保存位置。软件里的原文件仍会保留。";

export function estimateLargeSaveWaitMinutes(size) {
  const bytes = Number(size) || 0;
  if (!(bytes > 0)) return 0;
  return Math.max(1, Math.round(bytes / EXPORT_LARGE_SAVE_WAIT_BYTES_PER_MIN));
}

export function largeSaveWaitText(size) {
  const minutes = estimateLargeSaveWaitMinutes(size);
  if (!minutes) return "大约需要几分钟";
  return `大约需要 ${minutes} 分钟`;
}

export function largeSavePreparingLines(size) {
  return [
    "正在准备保存。",
    `大文件${largeSaveWaitText(size)}。`,
    "请不要锁屏或关掉应用。",
    "系统窗口弹出后再选存放位置。",
    "软件里的原文件仍会保留。",
  ];
}

/** 点「保存到系统」之前的说明：将改为下载，库里原文件仍会保留。不要写成已经下载完。 */
export const EXPORT_LARGE_KEEP_NOTE =
  "文件较大，点保存后将开始本机下载（不经过系统分享）。请等待下载完成；软件里的原文件仍会保留。";

/**
 * 「请点保存」及同类导出说明：大文件走本机下载并保留副本，小文件仍用移除说明。
 * 混选时两句都给出，以免小文件仍走 Web Share 时丢掉原移除说明。
 */
export function exportSavePanelNote(items) {
  const list = Array.isArray(items) ? items : items ? [items] : [];
  const hasLarge = list.some((item) => (Number(item?.size) || 0) > EXPORT_SHARE_MAX_BYTES);
  const hasSmall = list.some((item) => (Number(item?.size) || 0) <= EXPORT_SHARE_MAX_BYTES);
  if (hasLarge && hasSmall) return `${EXPORT_LARGE_KEEP_NOTE}${EXPORT_REMOVE_NOTE}`;
  if (hasLarge) return EXPORT_LARGE_KEEP_NOTE;
  return EXPORT_REMOVE_NOTE;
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
 * 大文件本机下载无法确认是否存成功，不得删除库里的加密副本。
 * 小文件 Web Share（含取消）以及小文件 download-triggered 仍按原规则删除。
 */
export function shouldDeleteEncryptedCopyAfterHandoff({ largeDownload = false, outcome } = {}) {
  if (largeDownload) return false;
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
