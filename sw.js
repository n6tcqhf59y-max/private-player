/* 只缓存程序文件，绝不缓存用户文件。 */

const CACHE = "gitbb-v15";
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

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (playMediaId(url)) {
    if (request.method !== "GET" && request.method !== "HEAD") return;
    event.respondWith(handlePlayRequest(event, url));
    return;
  }
  if (request.method !== "GET") return;
  if (url.protocol === "blob:" || url.protocol === "data:") return;
  if (url.pathname.endsWith("/sw.js")) return;

  if (!isAppShell(url)) return;

  event.respondWith(networkFirst(request));
});
