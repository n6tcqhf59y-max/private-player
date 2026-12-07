/* 只缓存程序文件，绝不缓存用户文件。 */

const CACHE = "gitbb-v18";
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
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)));
      await self.clients.claim();
    })()
  );
});

const PLAY_RANGE_MAX = 8 * 1024 * 1024;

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

function askPage(client, payload) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.onmessage = null;
      reject(new Error("timeout"));
    }, 20000);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(event.data || {});
    };
    client.postMessage(payload, [channel.port2]);
  });
}

/** 向所有 window clients 核对；有一个回复 ok 即可。不要只问 event.clientId（隐藏 iframe 没有处理函数）。 */
async function askAnyWindowClient(payload) {
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  if (!all.length) return null;
  return new Promise((resolve, reject) => {
    let pending = all.length;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("timeout"));
    }, 20000);
    const finish = (value, isError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (isError) reject(value);
      else resolve(value);
    };
    for (const client of all) {
      const channel = new MessageChannel();
      channel.port1.onmessage = (event) => {
        const data = event.data || {};
        if (data.ok) {
          finish(data, false);
          return;
        }
        pending -= 1;
        if (pending <= 0) finish(data, false);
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


async function handlePlayRequest(event, url) {
  const id = playMediaId(url);
  const token = url.searchParams.get("s") || "";
  if (!id || !token) return new Response("找不到视频", { status: 404 });
  let client = null;
  if (event.clientId) client = await self.clients.get(event.clientId);
  if (!client) {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    client = all[0] || null;
  }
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

function exportDownloadId(url) {
  const marker = "/export-download/";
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

function contentDispositionAttachment(fileName) {
  const raw = String(fileName || "export.bin");
  const fallback = raw.replace(/[^\x20-\x7E]+/g, "_").replace(/["\\]/g, "_") || "export.bin";
  const starred = encodeURIComponent(raw).replace(/['()]/g, escape);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${starred}`;
}

function sanitizeExportFileName(name) {
  const raw = String(name || "export.bin").trim() || "export.bin";
  return raw.replace(/[\\/\u0000-\u001f]/g, "_");
}

async function openExportPlainFile(tempId, fileName) {
  const root = await navigator.storage.getDirectory();
  const exportsDir = await root.getDirectoryHandle("exports", { create: false });
  const dir = await exportsDir.getDirectoryHandle(tempId, { create: false });
  const fh = await dir.getFileHandle(sanitizeExportFileName(fileName), { create: false });
  return fh.getFile();
}

async function handleExportDownload(event, url) {
  const tempId = exportDownloadId(url);
  const token = url.searchParams.get("s") || "";
  if (!tempId || !token) return new Response("找不到导出文件", { status: 404 });
  let reply;
  try {
    reply = await askAnyWindowClient({
      type: "gitbb-export-download",
      tempId,
      token,
    });
  } catch {
    return new Response("无法核对下载", { status: 500 });
  }
  if (!reply) return new Response("页面不在", { status: 503 });
  if (!reply || reply.error || !reply.ok) {
    return new Response("下载已失效", { status: reply?.status === 403 ? 403 : 404 });
  }
  const fileName = reply.fileName || "export.bin";
  let file;
  try {
    file = await openExportPlainFile(tempId, fileName);
  } catch {
    return new Response("加密暂存不在", { status: 404 });
  }
  if (!file) return new Response("加密暂存不在", { status: 404 });
  const headers = {
    "Content-Type": reply.mime || file.type || "application/octet-stream",
    "Content-Length": String(file.size),
    "Content-Disposition": contentDispositionAttachment(fileName),
    "Cache-Control": "no-store",
  };
  if (event.request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  // 响应即将发出：通知页面把持续说明改成「可以去选保存位置」。
  // 这是页面能拿到的最早可靠信号；系统窗口是否立刻弹出仍由浏览器决定。
  try {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of all) {
      try {
        client.postMessage({
          type: "gitbb-export-download-started",
          tempId,
          token,
        });
      } catch {
        /* 单个页面通知失败不影响下载 */
      }
    }
  } catch {
    /* 通知失败不阻断流式输出 */
  }
  // 用 File/Blob 本体或 stream，避免把整段读进 SW 内存。
  const body = typeof file.stream === "function" ? file.stream() : file;
  return new Response(body, { status: 200, headers });
}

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
