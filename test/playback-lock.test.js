import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { PBKDF2_ITERATIONS, PVID_MAGIC } from "../js/crypto.js";
import {
  IDLE_LOCK_MS,
  idleElapsedMs,
  normalizeIdleLockMs,
  playbackInProgress,
  remainingIdleMs,
  shouldArmIdleLock,
  shouldLockForIdle,
} from "../js/lock-policy.js";
import {
  MAX_RATE,
  MIN_RATE,
  RATE_PRESETS,
  SKIP_SECONDS,
  clampRate,
  frameFit,
  fullscreenAction,
  skipTime,
} from "../js/playback.js";
import { KEY_CATALOG, KEY_RECOVERY, KEY_VAULT, defaultSettings } from "../js/storage.js";

const root = new URL("..", import.meta.url);

describe("10 分钟锁定", () => {
  it("旧的短超时都会变成 10 分钟，播放中不启动闲置计时", () => {
    assert.equal(IDLE_LOCK_MS, 10 * 60 * 1000);
    assert.equal(normalizeIdleLockMs(60_000), IDLE_LOCK_MS);
    assert.equal(normalizeIdleLockMs(120_000), IDLE_LOCK_MS);
    assert.equal(normalizeIdleLockMs(0), IDLE_LOCK_MS);
    assert.equal(defaultSettings().autoLockMs, IDLE_LOCK_MS);
    const now = 1_700_000_000_000;
    const playing = {
      unlocked: true,
      shareActive: false,
      busy: 0,
      view: "player",
      paused: false,
      lastActivityAt: now - 30 * 60 * 1000,
      now,
    };
    assert.equal(playbackInProgress(playing), true);
    assert.equal(shouldArmIdleLock(playing), false);
    assert.equal(shouldLockForIdle(playing), false);
    const paused = { ...playing, paused: true, view: "other" };
    assert.equal(shouldArmIdleLock(paused), true);
    assert.equal(shouldLockForIdle({ ...paused, lastActivityAt: now - 9 * 60 * 1000 }), false);
    assert.equal(shouldLockForIdle({ ...paused, lastActivityAt: now - IDLE_LOCK_MS }), true);
    assert.equal(shouldLockForIdle({ ...paused, lastActivityAt: now - IDLE_LOCK_MS - 1 }), true);
    assert.equal(shouldLockForIdle({ ...paused, shareActive: true, lastActivityAt: now - 30 * 60 * 1000 }), false);
    assert.equal(shouldArmIdleLock({ ...paused, shareActive: true }), false);
    assert.equal(shouldArmIdleLock({ ...paused, busy: 1 }), false);
    assert.equal(shouldLockForIdle({ ...paused, busy: 1, lastActivityAt: now - 30 * 60 * 1000 }), false);
    assert.equal(idleElapsedMs(now - 5 * 60 * 1000, now), 5 * 60 * 1000);
    assert.equal(remainingIdleMs(now - 2 * 60 * 1000, now), IDLE_LOCK_MS - 2 * 60 * 1000);
    const app = readFileSync(new URL("js/app.js", root), "utf8");
    assert.match(app, /resumeIdleClock/);
    assert.match(app, /shouldLockForIdle/);
    assert.equal(app.includes("pagehide"), false);
    assert.equal(app.includes("进入后台"), false);
    assert.equal(app.includes("shouldLockOnBackground"), false);
  });
});

describe("播放控制", () => {
  it("快进快退不超过片头片尾", () => {
    assert.equal(SKIP_SECONDS, 10);
    assert.equal(skipTime(20, 10, 100), 30);
    assert.equal(skipTime(5, -10, 100), 0);
    assert.equal(skipTime(95, 10, 100), 100);
    assert.equal(skipTime(Number.NaN, -10, 40), 0);
  });

  it("倍速限制在 0.1 到 4，预设都在范围内", () => {
    assert.equal(MIN_RATE, 0.1);
    assert.equal(MAX_RATE, 4);
    assert.equal(clampRate(0.04), 0.1);
    assert.equal(clampRate(9), 4);
    assert.equal(clampRate(1.25), 1.25);
    assert.equal(clampRate("2.04"), 2.04);
    assert.equal(clampRate("nope"), 1);
    for (const rate of RATE_PRESETS) {
      assert.equal(clampRate(rate), rate);
    }
  });

  it("横竖视频都完整显示，横的上下留边，竖的左右留边", () => {
    assert.deepEqual(frameFit(1920, 1080, 390, 844), { fit: "contain", bars: "letterbox" });
    assert.deepEqual(frameFit(1080, 1920, 844, 390), { fit: "contain", bars: "pillarbox" });
    assert.deepEqual(frameFit(1080, 1920, 390, 844), { fit: "contain", bars: "letterbox" });
    assert.equal(frameFit(0, 0, 100, 100).bars, "unknown");
  });

  it("iPhone 用视频全屏，按钮在播放控制右下角", () => {
    assert.equal(fullscreenAction({ displayingWebkit: true, videoWebkit: true }), "exit-video-webkit");
    assert.equal(fullscreenAction({ fullscreenElement: true, standard: true }), "exit-document");
    assert.equal(fullscreenAction({ cssFill: true }), "exit-css");
    assert.equal(
      fullscreenAction({ videoWebkit: true, standard: true, webkit: true }),
      "video-webkit"
    );
    assert.equal(fullscreenAction({ standard: true, webkit: true }), "element");
    assert.equal(fullscreenAction({ webkit: true }), "element-webkit");
    assert.equal(fullscreenAction({}), "css");
    const app = readFileSync(new URL("js/app.js", root), "utf8");
    const html = readFileSync(new URL("index.html", root), "utf8");
    const top = html.slice(html.indexOf('class="player-top"'), html.indexOf('class="player-bottom"'));
    const bottom = html.slice(html.indexOf('class="player-bottom"'), html.indexOf('id="overlay"'));
    const transport = bottom.slice(bottom.indexOf('class="transport"'), bottom.indexOf('id="rate-panel"'));
    const order = ["btn-back-10", "btn-prev", "btn-play", "btn-next", "btn-forward-10", "btn-rate", "btn-fullscreen"];
    let at = -1;
    for (const id of order) {
      const next = transport.indexOf(`id="${id}"`);
      assert.ok(next > at, id);
      at = next;
    }
    assert.equal(top.includes("btn-fullscreen"), false);
    assert.equal(html.includes("rate-row"), false);
    const css = readFileSync(new URL("css/app.css", root), "utf8");
    assert.match(css, /\.transport\s*\{[^}]*flex-wrap:\s*nowrap/);
    assert.equal(css.includes("flex-wrap: wrap;\n}"), false);
    assert.match(app, /webkitEnterFullscreen/);
    assert.match(app, /webkitExitFullscreen/);
    assert.match(app, /fullscreenAction/);
    assert.match(app, /btn-back-10|skipPlayback/);
  });
});

describe("已有资料不受影响", () => {
  it("密钥库、目录和找回记录的存储键以及加密参数都没有换", () => {
    assert.equal(KEY_VAULT, "vault");
    assert.equal(KEY_CATALOG, "catalog");
    assert.equal(KEY_RECOVERY, "recovery");
    assert.equal(PBKDF2_ITERATIONS, 600_000);
    assert.equal(PVID_MAGIC, "PVID");
    const storage = readFileSync(new URL("js/storage.js", root), "utf8");
    assert.match(storage, /const DB_NAME = "private-player"/);
    assert.match(storage, /const DB_VERSION = 1/);
    assert.match(storage, /KEY_PIN_FAILS = "pinFails"/);
    assert.match(storage, /KEY_RECOVERY_GUARD = "recoveryGuard"/);
  });
});
