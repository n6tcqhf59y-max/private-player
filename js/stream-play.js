/**
 * 播放时只解密请求到的那一段明文。
 * 不读取视频，也不改 PVID 格式。
 */

export const PLAY_RANGE_MAX = 8 * 1024 * 1024;
export const PLAY_CONCURRENCY_MAX = 3;

const HEADER_BYTES = 18;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function pvidChunkLayout(originalSize, chunkSize, chunkIndex) {
  const size = Number(originalSize);
  const span = Number(chunkSize);
  const index = Number(chunkIndex);
  if (!Number.isFinite(size) || size < 0 || !Number.isFinite(span) || span < 1) return null;
  if (!Number.isInteger(index) || index < 0) return null;
  const count = size === 0 ? 0 : Math.ceil(size / span);
  if (index >= count) return null;
  const plainOffset = index * span;
  const plainLength = Math.min(span, size - plainOffset);
  const stride = IV_BYTES + span + TAG_BYTES;
  return {
    plainOffset,
    plainLength,
    encOffset: HEADER_BYTES + index * stride,
    encLength: IV_BYTES + plainLength + TAG_BYTES,
  };
}

export function chunksForPlainRange(originalSize, chunkSize, start, endExclusive) {
  const size = Number(originalSize);
  const span = Number(chunkSize);
  const from = Number(start);
  const to = Number(endExclusive);
  if (!Number.isFinite(size) || size <= 0 || !Number.isFinite(span) || span < 1) return [];
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || from >= size) return [];
  const first = Math.floor(Math.max(0, from) / span);
  const last = Math.floor((Math.min(size, to) - 1) / span);
  const out = [];
  for (let i = first; i <= last; i += 1) out.push(i);
  return out;
}

/**
 * HTTP Range（含 bytes=0- 这种到文件尾的请求）收成最多 maxBytes 的窗口。
 * end 含尾。未带 Range 时也只给开头一段，避免把整段明文一次读出。
 */
export function playbackByteWindow(total, rangeHeader, maxBytes = PLAY_RANGE_MAX) {
  const size = Number(total);
  const cap = Number(maxBytes);
  if (!Number.isFinite(size) || size < 0 || !Number.isFinite(cap) || cap < 1) {
    return { unsatisfiable: true };
  }
  if (size === 0) return { start: 0, end: -1, empty: true };
  let start = 0;
  let end = size - 1;
  const header = rangeHeader == null ? "" : String(rangeHeader).trim();
  if (header) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header);
    if (!match || (match[1] === "" && match[2] === "")) return { unsatisfiable: true };
    if (match[1] === "") {
      const suffix = Number(match[2]);
      if (!Number.isFinite(suffix) || suffix <= 0) return { unsatisfiable: true };
      start = Math.max(0, size - suffix);
    } else {
      start = Number(match[1]);
      end = match[2] === "" ? size - 1 : Number(match[2]);
      if (!Number.isFinite(start) || !Number.isFinite(end)) return { unsatisfiable: true };
    }
  }
  if (start < 0 || start >= size || end < start) return { unsatisfiable: true };
  end = Math.min(end, size - 1);
  if (end - start + 1 > cap) end = start + cap - 1;
  return { start, end };
}

/**
 * 导出流：解析 Range，不设播放那种窗口上限。
 * end 含尾；未带 Range 时返回整段。
 */
export function exportByteRange(total, rangeHeader) {
  const size = Number(total);
  if (!Number.isFinite(size) || size < 0) return { unsatisfiable: true };
  if (size === 0) return { start: 0, end: -1, empty: true };
  const header = rangeHeader == null ? "" : String(rangeHeader).trim();
  if (!header) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (match[1] === "" && match[2] === "")) return { unsatisfiable: true };
  let start = 0;
  let end = size - 1;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { unsatisfiable: true };
    start = Math.max(0, size - suffix);
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Number(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return { unsatisfiable: true };
  }
  if (start < 0 || start >= size || end < start) return { unsatisfiable: true };
  end = Math.min(end, size - 1);
  return { start, end };
}

/**
 * 导出下载该怎么回。
 * 没有 Range：200，整份。
 * 有 Range：206，只含请求的那段，并带上文件总长度。
 * 短探针（如 bytes=0-1）coversAll 为 false，不能当成整份传完。
 */
export function planExportByteResponse(plainSize, rangeHeader) {
  const total = Number(plainSize);
  if (!Number.isFinite(total) || total < 0) {
    return {
      status: 416,
      start: 0,
      endExclusive: 0,
      contentLength: 0,
      coversAll: false,
      partial: false,
    };
  }
  const header = rangeHeader == null ? "" : String(rangeHeader).trim();
  if (total === 0) {
    return {
      status: 200,
      start: 0,
      endExclusive: 0,
      contentLength: 0,
      coversAll: true,
      partial: false,
      endInclusive: -1,
      total: 0,
    };
  }
  const parsed = exportByteRange(total, header);
  if (parsed.unsatisfiable) {
    return {
      status: 416,
      start: 0,
      endExclusive: 0,
      contentLength: 0,
      coversAll: false,
      partial: false,
    };
  }
  const start = parsed.start;
  const endInclusive = parsed.end;
  const endExclusive = endInclusive + 1;
  const contentLength = Math.max(0, endExclusive - start);
  const coversAll = start === 0 && endExclusive >= total;
  const partial = Boolean(header) && !coversAll;
  return {
    status: header ? 206 : 200,
    start,
    endExclusive,
    endInclusive,
    contentLength,
    coversAll,
    partial,
    total,
  };
}

/** 把 [0, total) 切成 windowBytes 大小的半开区间列表。 */
export function exportWindows(total, windowBytes) {
  const size = Number(total);
  const win = Number(windowBytes);
  if (!Number.isFinite(size) || size < 0 || !Number.isFinite(win) || win < 1) return [];
  if (size === 0) return [];
  const out = [];
  for (let start = 0; start < size; start += win) {
    out.push({ start, endExclusive: Math.min(size, start + win) });
  }
  return out;
}

/** 从 offset 起取下一个窗口，不超过 endExclusive。 */
export function nextExportWindow(offset, endExclusive, windowBytes) {
  const from = Number(offset);
  const to = Number(endExclusive);
  const win = Number(windowBytes);
  if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(win) || win < 1) {
    return null;
  }
  if (to <= from) return null;
  return { start: from, endExclusive: Math.min(to, from + win) };
}
