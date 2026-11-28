/**
 * 解锁后的自动锁定。
 * 正在播放算作操作，不在播放中途锁定。
 * 暂停或停止后，连续 10 分钟没有操作才锁定。
 * 切到后台不立刻锁定，10 分钟从上次操作按墙钟接着算。
 * 系统分享打开或正在忙时不锁定。
 */

export const IDLE_LOCK_MS = 10 * 60 * 1000;

export function normalizeIdleLockMs(savedMs) {
  void savedMs;
  return IDLE_LOCK_MS;
}

export function playbackInProgress(flags) {
  return Boolean(flags && flags.view === "player" && flags.paused === false);
}

export function idleElapsedMs(lastActivityAt, now) {
  const last = Number(lastActivityAt);
  const current = Number(now);
  if (!Number.isFinite(last) || !Number.isFinite(current)) return 0;
  return Math.max(0, current - last);
}

export function shouldArmIdleLock(flags) {
  if (!flags?.unlocked) return false;
  if (flags.shareActive) return false;
  if (Number(flags.busy) > 0) return false;
  if (playbackInProgress(flags)) return false;
  return true;
}

/**
 * 回到前台或计时器触发时用墙钟判断。
 * 不因为进入后台本身而锁定。以前保存的「切到后台立刻锁定」不再生效。
 */
export function shouldLockForIdle(flags) {
  if (!shouldArmIdleLock(flags)) return false;
  return idleElapsedMs(flags.lastActivityAt, flags.now) >= IDLE_LOCK_MS;
}

export function remainingIdleMs(lastActivityAt, now, idleMs = IDLE_LOCK_MS) {
  return Math.max(0, idleMs - idleElapsedMs(lastActivityAt, now));
}
