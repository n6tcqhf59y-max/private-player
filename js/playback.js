/**
 * 播放控制：快进快退、倍速范围、画面适应和全屏策略。
 * 不读取真实视频。iPhone 上进入全屏用视频元素的 webkitEnterFullscreen。
 */

export const MIN_RATE = 0.1;
export const MAX_RATE = 4;
export const SKIP_SECONDS = 10;
export const RATE_PRESETS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

export function clampRate(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  const clamped = Math.min(MAX_RATE, Math.max(MIN_RATE, n));
  return Math.round(clamped * 100) / 100;
}

export function formatRate(value) {
  const n = clampRate(value);
  const text = n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return `${text}×`;
}

export function skipTime(current, delta, duration) {
  const cur = Number(current);
  const start = Number.isFinite(cur) && cur > 0 ? cur : 0;
  let next = start + Number(delta || 0);
  if (next < 0) next = 0;
  const total = Number(duration);
  if (Number.isFinite(total) && total > 0 && next > total) next = total;
  return next;
}

/**
 * 宽视频上下留边，高视频左右留边。始终完整显示，不裁切。
 */
export function frameFit(videoWidth, videoHeight, viewWidth, viewHeight) {
  const vw = Number(videoWidth);
  const vh = Number(videoHeight);
  const sw = Number(viewWidth);
  const sh = Number(viewHeight);
  if (!(vw > 0) || !(vh > 0) || !(sw > 0) || !(sh > 0)) {
    return { fit: "contain", bars: "unknown" };
  }
  const videoRatio = vw / vh;
  const viewRatio = sw / sh;
  if (Math.abs(videoRatio - viewRatio) < 0.02) {
    return { fit: "contain", bars: "none" };
  }
  return { fit: "contain", bars: videoRatio > viewRatio ? "letterbox" : "pillarbox" };
}

/**
 * iPhone 主屏幕应用里，页面元素的 requestFullscreen 常常存在但没有效果。
 * 视频自己的 webkitEnterFullscreen 才会进入系统全屏。
 * 没有这套接口时，再全屏整个播放器，最后才用样式铺满。
 */
export function fullscreenAction(capabilities) {
  if (capabilities?.displayingWebkit) return "exit-video-webkit";
  if (capabilities?.fullscreenElement) return "exit-document";
  if (capabilities?.cssFill) return "exit-css";
  if (capabilities?.videoWebkit) return "video-webkit";
  if (capabilities?.standard) return "element";
  if (capabilities?.webkit) return "element-webkit";
  return "css";
}
