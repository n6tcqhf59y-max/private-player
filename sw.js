/* 只缓存程序文件，绝不缓存用户文件。 */

const CACHE = "gitbb-v34";
const ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./css/app.css",
  "./js/app.js",
  "./js/util.js",
  "./js/crypto.js",
  "./js/backup.js",
  "./js/queue.js",
  "./js/storage.js",
  "./js/webauthn.js",
  "./js/export.js",
  "./js/pinflow.js",
  "./js/recovery.js",
  "./js/lock-policy.js",
  "./js/playback.js",
  "./js/selection.js",
  "./js/import-tip.js",
  "./js/stream-play.js",
  "./js/app-update.js",
  "./js/storage-cleanup.js",
  "./js/storage-report.js",
  "./js/opfs-release-worker.js",
  "./js/opfs-write-worker.js",
];

const ASSET_PATHS = new Set(ASSETS.map((path) => new URL(path, self.location).pathname));

function isAppShell(url) {
  return ASSET_PATHS.has(url.pathname);
}

async function precache() {
  const cache = await caches.open(CACHE);
  await Promise.all(
    ASSETS.map(async (path) => {
      const request = new Request(new URL(path, self.location), { cache: "reload" });
      const response = await fetch(request);
      if (!response.ok) throw new Error(`无法缓存 ${path}`);
      await cache.put(path, response);
    })
  );
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const fresh = await fetch(request);
    if (fresh && fresh.ok) {
      await cache.put(request, fresh.clone());
    }
    if (fresh) return fresh;
  } catch {
    /* 离线时使用已缓存的程序文件 */
  }
  const cached = await caches.match(request, { ignoreSearch: true });
  if (cached) return cached;
  if (request.mode === "navigate") {
    const fallback = await caches.match("./index.html");
    if (fallback) return fallback;
  }
  return new Response("离线且没有可用的程序缓存", { status: 503 });
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      await precache();
      try {
        const response = await fetch(new URL("./sw.js", self.location), { cache: "reload" });
        const publishedAt = response.headers.get("Last-Modified") || "";
        if (publishedAt) {
          const cache = await caches.open(CACHE);
          await cache.put(
            "./app-update.json",
            new Response(JSON.stringify({ version: CACHE, publishedAt }), {
              headers: { "Content-Type": "application/json" },
            })
          );
        }
      } catch {
        /* 没有发布时间就不编一条打开时刻 */
      }
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      const versions = names.filter((name) => /^gitbb-v\d+$/.test(name));
      let bestN = -1;
      for (const name of versions) {
        const n = Number(name.slice("gitbb-v".length));
        if (n > bestN) bestN = n;
      }
      await Promise.all(
        versions
          .filter((name) => Number(name.slice("gitbb-v".length)) !== bestN)
          .map((name) => caches.delete(name))
      );
      await self.clients.claim();
    })()
  );
});

const PLAY_RANGE_MAX = 8 * 1024 * 1024;
const PLAY_PULL_TIMEOUT_MS = 30_000;
const PLAY_PULL_RETRY = 1;
const EXPORT_WINDOW_BYTES = 4 * 1024 * 1024;
const EXPORT_QUEUE_WINDOWS = 2;
const EXPORT_PULL_TIMEOUT_MS = 600_000;
const EXPORT_PULL_RETRY = 2;
const EXPORT_PROGRESS_INTERVAL_MS = 500;

/** sid -> { controller, sent, total, token, clientId, aborting, requestId } */
const activeExportStreams = new Map();
/** sid+token -> 已经连续覆盖到的明文字节（不含）。短探针和后续分段拼在一起。 */
const exportCoveredThrough = new Map();
let exportRequestSerial = 0;

function noteExportCoverage(sid, token, start, endExclusive, plainSize) {
  const key = `${sid}\n${token}`;
  const prev = exportCoveredThrough.get(key) || 0;
  const from = Number(start) || 0;
  const to = Number(endExclusive) || 0;
  if (from > prev) return prev;
  const next = Math.max(prev, to);
  if (next >= plainSize) exportCoveredThrough.delete(key);
  else exportCoveredThrough.set(key, next);
  return next;
}

function playMediaId(url) {
  const marker = "/play-media/";
  const at = url.pathname.indexOf(marker);
  if (at < 0) return null;
  const rest = url.pathname.slice(at + marker.length);
  if (!rest || rest.includes("/")) return null;
  try {
    return decodeURIComponent(rest);
  } catch {
    return null;
  }
}

function exportDownloadId(url) {
  const marker = "/export-download/";
  const at = url.pathname.indexOf(marker);
  if (at < 0) return null;
  const rest = url.pathname.slice(at + marker.length);
  if (!rest) return null;
  // 兼容旧路径 /export-download/SID 与新路径 /export-download/SID/视频.mp4（末段扩展名供 iOS 认类型）。
  const sidPart = rest.split("/")[0];
  if (!sidPart) return null;
  try {
    return decodeURIComponent(sidPart);
  } catch {
    return null;
  }
}

function contentDispositionAttachment(fileName) {
  const raw = String(fileName || "export.bin");
  const fallback = raw.replace(/[^\x20-\x7E]+/g, "_").replace(/["\\]/g, "_") || "export.bin";
  const starred = encodeURIComponent(raw).replace(/['()]/g, escape);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${starred}`;
}

function askClientWithTimeout(client, payload, timeoutMs, retries) {
  const attempt = (left) =>
    new Promise((resolve, reject) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => {
        channel.port1.onmessage = null;
        if (left > 0) {
          attempt(left - 1).then(resolve, reject);
        } else {
          reject(new Error("timeout"));
        }
      }, timeoutMs);
      channel.port1.onmessage = (event) => {
        clearTimeout(timer);
        resolve(event.data || {});
      };
      try {
        client.postMessage(payload, [channel.port2]);
      } catch (err) {
        clearTimeout(timer);
        if (left > 0) attempt(left - 1).then(resolve, reject);
        else reject(err);
      }
    });
  return attempt(retries);
}

function askPage(client, payload) {
  return askClientWithTimeout(client, payload, PLAY_PULL_TIMEOUT_MS, PLAY_PULL_RETRY);
}

/** 向所有 window clients 核对；返回 { reply, client }。优先可见聚焦页，不要只取隐藏 iframe。 */
async function askAnyWindowClient(payload, timeoutMs = PLAY_PULL_TIMEOUT_MS) {
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  if (!all.length) return null;
  const ranked = [...all].sort((a, b) => {
    const score = (c) => (c.focused ? 2 : 0) + (c.visibilityState === "visible" ? 1 : 0);
    return score(b) - score(a);
  });
  return new Promise((resolve, reject) => {
    let pending = ranked.length;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("timeout"));
    }, timeoutMs);
    const finish = (value, isError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (isError) reject(value);
      else resolve(value);
    };
    for (const client of ranked) {
      const channel = new MessageChannel();
      channel.port1.onmessage = (event) => {
        const data = event.data || {};
        if (data.ok) {
          finish({ reply: data, client }, false);
          return;
        }
        pending -= 1;
        if (pending <= 0) finish({ reply: data, client: null }, false);
      };
      try {
        client.postMessage(payload, [channel.port2]);
      } catch {
        pending -= 1;
        if (pending <= 0) finish(new Error("timeout"), true);
      }
    }
  });
}

async function pickPlayClient(event) {
  if (event.clientId) {
    const direct = await self.clients.get(event.clientId);
    if (direct) return direct;
  }
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  if (!all.length) return null;
  const visible = all.filter((c) => c.visibilityState === "visible");
  const focused = visible.find((c) => c.focused) || visible[0];
  return focused || all[0] || null;
}

async function handlePlayRequest(event, url) {
  const id = playMediaId(url);
  const token = url.searchParams.get("s") || "";
  if (!id || !token) return new Response("找不到视频", { status: 404 });
  const client = await pickPlayClient(event);
  if (!client) return new Response("页面不在", { status: 503 });
  let reply;
  try {
    reply = await askPage(client, {
      type: "gitbb-play-range",
      id,
      token,
      range: event.request.headers.get("range") || "",
    });
  } catch {
    return new Response("无法读取这一段", { status: 500 });
  }
  if (!reply || reply.error) {
    if (reply?.status === 416) {
      return new Response(null, {
        status: 416,
        headers: {
          "Content-Range": `bytes */${reply.total ?? "*"}`,
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
        },
      });
    }
    return new Response("无法读取这一段", { status: reply?.status === 404 ? 404 : 500 });
  }
  const bytes = reply.bytes instanceof Uint8Array ? reply.bytes : new Uint8Array(reply.bytes || []);
  if (bytes.byteLength > PLAY_RANGE_MAX) return new Response("范围过大", { status: 500 });
  const total = Number(reply.total);
  const start = Number(reply.start);
  const end = Number(reply.end);
  const headers = {
    "Content-Type": reply.mime || "video/mp4",
    "Content-Length": String(bytes.byteLength),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  };
  const whole = bytes.byteLength === total && start === 0 && end === total - 1;
  if (!event.request.headers.get("range") && whole) {
    return new Response(bytes, { status: 200, headers });
  }
  headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
  return new Response(event.request.method === "HEAD" ? null : bytes, { status: 206, headers });
}

function parseExportRange(total, rangeHeader) {
  const size = Number(total);
  if (!Number.isFinite(size) || size < 0) return null;
  if (size === 0) return { start: 0, end: -1, empty: true };
  const header = rangeHeader == null ? "" : String(rangeHeader).trim();
  if (!header) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (match[1] === "" && match[2] === "")) return null;
  let start = 0;
  let end = size - 1;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Number(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  }
  if (start < 0 || start >= size || end < start) return null;
  end = Math.min(end, size - 1);
  return { start, end };
}

function notifyClient(client, payload) {
  try {
    client.postMessage(payload);
  } catch {
    /* 忽略 */
  }
}

async function pullExportRange(client, sid, token, start, endExclusive) {
  let lastErr = null;
  for (let i = 0; i <= EXPORT_PULL_RETRY; i += 1) {
    try {
      const reply = await askClientWithTimeout(
        client,
        { type: "gitbb-export-range", sid, token, start, endExclusive },
        EXPORT_PULL_TIMEOUT_MS,
        0
      );
      if (reply?.ok && reply.bytes) {
        const bytes = reply.bytes instanceof Uint8Array ? reply.bytes : new Uint8Array(reply.bytes);
        return bytes;
      }
      lastErr = new Error(reply?.code || "pull-failed");
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("pull-failed");
}

async function handleExportDownload(event, url) {
  const sid = exportDownloadId(url);
  const token = url.searchParams.get("s") || "";
  if (!sid || !token) return new Response("找不到导出文件", { status: 404 });
  // iPhone 把「保存到文件」当成框架或文档导航，不会给空的 destination。
  // 这种请求若返回空内容，系统就会把当前网页存成 HTML。这里仍按附件交出视频。

  let opened;
  try {
    opened = await askAnyWindowClient(
      { type: "gitbb-export-open", sid, token },
      EXPORT_PULL_TIMEOUT_MS
    );
  } catch {
    return new Response("无法核对下载", { status: 500 });
  }
  if (!opened) return new Response("页面不在", { status: 503 });
  const reply = opened.reply;
  const client = opened.client;
  if (!reply || reply.error || !reply.ok || !client) {
    return new Response("下载已失效", { status: reply?.status === 403 ? 403 : 404 });
  }

  const plainSize = Number(reply.plainSize) || 0;
  const fileName = reply.fileName || "export.bin";
  const mime = reply.mime || "application/octet-stream";
  // iPhone 保存会先发很短的 Range（常见 bytes=0-1）。
  // 若用 200 把整份明文（七百兆以上）回给这段，系统会取消下载。
  // 只回请求的那一段，并在 Content-Range 里写上总长度。这段结束不是整份传完。
  const rangeHeader = event.request.headers.get("range");
  const range = parseExportRange(plainSize, rangeHeader);
  if (rangeHeader && !range) {
    return new Response(null, {
      status: 416,
      headers: {
        "Content-Range": `bytes */${plainSize}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
      },
    });
  }
  const rangeStart = !range || range.empty ? 0 : range.start;
  const rangeEndInclusive = !range || range.empty ? -1 : range.end;
  const rangeEndExclusive = !range || range.empty ? (range && range.empty ? 0 : plainSize) : rangeEndInclusive + 1;
  const contentLength = Math.max(0, rangeEndExclusive - rangeStart);
  const honorRange = Boolean(rangeHeader) && !(range && range.empty);

  const headers = {
    "Content-Type": mime,
    "Content-Length": String(contentLength),
    "Content-Disposition": contentDispositionAttachment(fileName),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (honorRange) {
    headers["Content-Range"] = `bytes ${rangeStart}-${rangeEndInclusive}/${plainSize}`;
  }

  if (event.request.method === "HEAD") {
    return new Response(null, { status: honorRange ? 206 : 200, headers });
  }

  let streamController = null;
  let sent = 0;
  let offset = rangeStart;
  let lastProgressAt = 0;
  let finished = false;

  let resolveDone;
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const requestId = ++exportRequestSerial;
  const record = {
    controller: null,
    sent: 0,
    total: contentLength,
    token,
    requestId,
    clientId: client.id,
    client,
    aborting: false,
    resolveDone,
  };
  activeExportStreams.set(sid, record);

  const finishOutcome = () => {
    const covered = noteExportCoverage(sid, token, rangeStart, rangeEndExclusive, plainSize);
    return covered >= plainSize ? "complete" : "partial";
  };

  const endNotify = (outcome, detail) => {
    if (finished) return;
    finished = true;
    if (activeExportStreams.get(sid) === record) activeExportStreams.delete(sid);
    const reported = outcome === "complete" ? Math.max(rangeStart + sent, plainSize) : rangeStart + sent;
    notifyClient(client, {
      type: "gitbb-export-end",
      sid,
      token,
      requestId,
      outcome,
      sent: reported,
      detail: detail || null,
    });
    try {
      resolveDone?.();
    } catch {
      /* 忽略 */
    }
  };

  const stream = new ReadableStream(
    {
      start(controller) {
        streamController = controller;
        record.controller = controller;
        notifyClient(client, {
          type: "gitbb-export-download-started",
          sid,
          token,
          requestId,
          plainSize,
          at: Date.now(),
        });
      },
      async pull(controller) {
        if (record.aborting) {
          try {
            controller.error(new DOMException("aborted", "AbortError"));
          } catch {
            /* 忽略 */
          }
          endNotify("cancelled");
          return;
        }
        if (offset >= rangeEndExclusive) {
          controller.close();
          endNotify(finishOutcome());
          return;
        }
        const endExclusive = Math.min(rangeEndExclusive, offset + EXPORT_WINDOW_BYTES);
        try {
          const bytes = await pullExportRange(client, sid, token, offset, endExclusive);
          if (record.aborting) {
            endNotify("cancelled");
            throw new DOMException("aborted", "AbortError");
          }
          controller.enqueue(bytes);
          sent += bytes.byteLength;
          record.sent = sent;
          offset = endExclusive;
          const now = Date.now();
          if (now - lastProgressAt >= EXPORT_PROGRESS_INTERVAL_MS) {
            lastProgressAt = now;
            notifyClient(client, {
              type: "gitbb-export-progress",
              sid,
              token,
              requestId,
              sent: rangeStart + sent,
              total: plainSize,
              at: now,
            });
          }
          if (offset >= rangeEndExclusive) {
            controller.close();
            endNotify(finishOutcome());
          }
        } catch (err) {
          if (record.aborting || err?.name === "AbortError") {
            endNotify("cancelled");
            return;
          }
          try {
            controller.error(err);
          } catch {
            /* 忽略 */
          }
          endNotify("error", String(err?.message || err));
        }
      },
      cancel() {
        record.aborting = true;
        endNotify("cancelled");
      },
    },
    { highWaterMark: EXPORT_QUEUE_WINDOWS }
  );

  event.waitUntil(donePromise);

  return new Response(stream, { status: honorRange ? 206 : 200, headers });
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== "gitbb-export-abort") return;
  const sid = data.sid;
  const token = data.token;
  const rec = activeExportStreams.get(sid);
  if (!rec || rec.token !== token) return;
  rec.aborting = true;
  try {
    rec.controller?.error(new DOMException("aborted", "AbortError"));
  } catch {
    /* 忽略 */
  }
  if (rec.client) {
    try {
      rec.client.postMessage({
        type: "gitbb-export-end",
        sid,
        token,
        requestId: rec.requestId,
        outcome: "cancelled",
        sent: rec.sent || 0,
        detail: null,
      });
    } catch {
      /* 忽略 */
    }
  }
  activeExportStreams.delete(sid);
  try {
    rec.resolveDone?.();
  } catch {
    /* 忽略 */
  }
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (playMediaId(url)) {
    if (request.method !== "GET" && request.method !== "HEAD") return;
    event.respondWith(handlePlayRequest(event, url));
    return;
  }
  if (exportDownloadId(url)) {
    if (request.method !== "GET" && request.method !== "HEAD") return;
    event.respondWith(handleExportDownload(event, url));
    return;
  }
  if (request.method !== "GET") return;
  if (url.protocol === "blob:" || url.protocol === "data:") return;
  if (url.pathname.endsWith("/sw.js")) return;

  if (!isAppShell(url)) return;

  event.respondWith(networkFirst(request));
});
