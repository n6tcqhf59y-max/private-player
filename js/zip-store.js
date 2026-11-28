/**
 * 不压缩的 zip（method 0）。视频本身已经压缩，只为了一次分享多个文件。
 * 不访问网络。
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function utf8(text) {
  return new TextEncoder().encode(text);
}

export function uniqueZipNames(names) {
  const used = new Set();
  return names.map((raw, index) => {
    const cleaned = String(raw ?? "")
      .replace(/[\\/:*?"<>|\u0000]/g, "_")
      .trim() || `视频-${index + 1}.mp4`;
    if (!used.has(cleaned)) {
      used.add(cleaned);
      return cleaned;
    }
    const dot = cleaned.lastIndexOf(".");
    const stem = dot > 0 ? cleaned.slice(0, dot) : cleaned;
    const ext = dot > 0 ? cleaned.slice(dot) : "";
    let n = 2;
    let next = `${stem}-${n}${ext}`;
    while (used.has(next)) {
      n += 1;
      next = `${stem}-${n}${ext}`;
    }
    used.add(next);
    return next;
  });
}

export function buildStoredZip(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const names = uniqueZipNames(list.map((entry) => entry?.name));
  const parts = [];
  const central = [];
  let offset = 0;
  list.forEach((entry, index) => {
    const data = entry?.data instanceof Uint8Array ? entry.data : new Uint8Array(entry?.data || []);
    const nameBytes = utf8(names[index]);
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(local.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true);
    view.setUint16(8, 0, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, 0, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, data.length, true);
    view.setUint32(22, data.length, true);
    view.setUint16(26, nameBytes.length, true);
    view.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    parts.push(local, data);

    const header = new Uint8Array(46 + nameBytes.length);
    const cd = new DataView(header.buffer);
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true);
    cd.setUint16(12, 0, true);
    cd.setUint16(14, 0, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, data.length, true);
    cd.setUint32(24, data.length, true);
    cd.setUint16(28, nameBytes.length, true);
    cd.setUint16(30, 0, true);
    cd.setUint16(32, 0, true);
    cd.setUint16(34, 0, true);
    cd.setUint16(36, 0, true);
    cd.setUint32(38, 0, true);
    cd.setUint32(42, offset, true);
    header.set(nameBytes, 46);
    central.push(header);
    offset += local.length + data.length;
  });
  const cdSize = central.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const end = new DataView(eocd.buffer);
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(4, 0, true);
  end.setUint16(6, 0, true);
  end.setUint16(8, list.length, true);
  end.setUint16(10, list.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  end.setUint16(20, 0, true);
  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  for (const part of central) {
    out.set(part, cursor);
    cursor += part.length;
  }
  out.set(eocd, cursor);
  return out;
}

export function readStoredZipNames(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const names = [];
  let offset = 0;
  while (offset + 30 <= data.length) {
    const view = new DataView(data.buffer, data.byteOffset + offset, data.byteLength - offset);
    if (view.getUint32(0, true) !== 0x04034b50) break;
    const nameLen = view.getUint16(26, true);
    const size = view.getUint32(18, true);
    const name = new TextDecoder().decode(data.subarray(offset + 30, offset + 30 + nameLen));
    names.push(name);
    offset += 30 + nameLen + size;
  }
  return names;
}
