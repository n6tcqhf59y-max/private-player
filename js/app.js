import {
  createVaultRecord,
  unlockVault,
  rewrapVault,
  importDEK,
  encryptJson,
  decryptJson,
  encryptBytes,
  decryptBytes,
  encryptBlobChunked,
  decryptPvidBlob,
  decryptPvidRange,
  decryptPvidToWritable,
  parsePvidHeader,
  PVID_HEADER_SIZE,
  CHUNK_SIZE,
  CryptoError,
  DEK_BYTES,
} from "./crypto.js";
import {
  APP_UPDATE_SEEN_KEY,
  formatShanghaiUpdateTime,
  pickAppUpdateRecord,
  shouldShowAppUpdate,
} from "./app-update.js";
import {
  CLEANUP_DONE_TITLE,
  CLEANUP_PROGRESS_TITLE,
  cleanupDoneText,
  cleanupStatusText,
} from "./storage-cleanup.js";
import {
  kvGet,
  kvSet,
  kvDelete,
  KEY_VAULT,
  KEY_CATALOG,
  KEY_WEBAUTHN,
  KEY_RECOVERY,
  KEY_PIN_FAILS,
  KEY_RECOVERY_GUARD,
  writeEncryptedVideo,
  readEncryptedVideo,
  deleteEncryptedVideo,
  deleteEncryptedThumb,
  readExportPlain,
  writeExportPlain,
  deleteExportPlain,
  collectTempPlaintext,
  releaseTempPlaintext,
  requestPersist,
  storageEstimate,
  loadSettings,
  saveSettings,
  hasOPFS,
  sweepLegacyExports,
  quotaFree,
  StorageError,
  KEY_JOBS,
  KEY_DEVICE_DEK,
  appendDiagEvent,
  loadDiag,
  saveDiag,
  listOrphanVideos,
  deleteOrphanVideo,
  releaseOrphanMedia,
  dropRedundantIdbBlobs,
  MEMORY_FALLBACK_MAX_BYTES,
} from "./storage.js";
import { buildBackupBlob, parseBackupBlob, openBackupWithPassword } from "./backup.js";
import { createPlayQueue, nextShuffleQueue } from "./queue.js";
import {
  PIN_DIGITS,
  PIN_FAILS_BEFORE_RECOVERY,
  advanceGate,
  retreatGate,
  countsAsPinAttempt,
  notePinFailure,
  notePinSuccess,
  decideLaunch,
} from "./pinflow.js";
import {
  normalizeAnswer,
  assertAnswer,
  assertQuestion,
  createRecoveryRecord,
  unlockRecovery,
  assessRecoveryGuard,
  registerRecoveryFailure,
  clearRecoveryGuard,
} from "./recovery.js";
import {
  detectWebAuthnPrf,
  enrollWebAuthnPrf,
  unlockWithWebAuthnPrf,
  describePrfSupport,
  isSecureAppContext,
} from "./webauthn.js";
import {
  formatBytes,
  formatDuration,
  formatDateTime,
  randomId,
} from "./util.js";
import {
  EXPORT_HELP_PARAGRAPHS,
  EXPORT_REMOVE_NOTE,
  PLAIN_EXPORT_WARNING,
  applyExportAction,
  createExportSession,
  deletionAllowed,
  exportContentType,
  exportFileName,
  plainUrlRevokeDelayMs,
  shouldSuppressAutoLock,
  EXPORT_APPLE_LIMIT_NOTE,
  EXPORT_LARGE_KEEP_NOTE,
  EXPORT_SHARE_MAX_BYTES,
  EXPORT_STREAM_TEMP_KEEP_MS,
  EXPORT_START_TIMEOUT_MS,
  EXPORT_HANDOFF_GRACE_MS,
  EXPORT_SESSION_HARD_CAP_MS,
  EXPORT_HIDDEN_SUPPRESS_MAX_MS,
  MSG_EXPORT_OPEN,
  MSG_EXPORT_RANGE,
  MSG_EXPORT_STARTED,
  MSG_EXPORT_PROGRESS,
  MSG_EXPORT_END,
  MSG_EXPORT_ABORT,
  createRateMeter,
  reduceExportStream,
  exportStreamStatusLines,
  exportFailText,
  isExportStreamTerminal,
  largePlainKeepMs,
  syntheticPlainBytes,
  randomToken16,
  shouldShareExportFiles,
  shouldDeleteEncryptedCopyAfterHandoff,
  shouldOfferHandoffEscape,
  exportDownloadCoversFile,
  takeExportRequest,
  exportSavePanelNote,
  exportDownloadPath,
  exportLargeDownloadMime,
  largeExportDelivery,
  EXPORT_PROGRESS_INTERVAL_MS,
  byteWindow,
  EXPORT_LARGE_SAVE_TO_FILES_HINT,
  EXPORT_DONE_LABEL,
  chooseExportBundle,
  exportFlowFinished,
  shareFilesPayload,
  uniqueExportIds,
} from "./export.js";
import { IMPORT_SOURCE_TIP, IMPORT_SUCCESS_TITLE, shouldShowImportSourceTip } from "./import-tip.js";
import { canDeselectAll, canSelectAll, deselectAll, selectAll, selectedVideos } from "./selection.js";
import {
  IDLE_LOCK_MS,
  remainingIdleMs,
  shouldArmIdleLock,
  shouldLockForIdle,
} from "./lock-policy.js";
import { PLAY_RANGE_MAX, PLAY_CONCURRENCY_MAX, playbackByteWindow } from "./stream-play.js";
import {
  RATE_PRESETS,
  SKIP_SECONDS,
  clampRate,
  formatRate,
  frameFit,
  fullscreenAction,
  skipTime,
} from "./playback.js";

const LARGE_FILE_BYTES = 400 * 1024 * 1024;
const PLAY_MEMORY_FALLBACK_MAX = 32 * 1024 * 1024;
const HIDE_CONTROLS_MS = 3500;

const $ = (id) => document.getElementById(id);

const state = {
  vaultRecord: null,
  dekBytes: null,
  dekKey: null,
  catalog: emptyCatalog(),
  settings: { autoLockMs: IDLE_LOCK_MS, lockOnBackground: true },
  webauthn: null,
  prfSupport: "no",
  unlocked: false,
  playQueue: null,
  shuffleMode: false,
  videoObjectUrl: null,
  playSession: null,
  playGen: 0,
  wakeLock: null,
  idleTimer: null,
  hideControlsTimer: null,
  seeking: false,
  currentView: null,
  busy: 0,
  plainExport: null,
  exportDownloadSession: null,
  exportStream: null,
  exportStreamFrame: null,
  exportStreamTimers: null,
  exportRateMeter: null,
  exportWakeLock: null,
  exportShareActive: false,
  handoffDismissed: false,
  exportGen: 0,
  sheetDismiss: null,
  sheetPersist: false,
  selecting: false,
  selected: new Set(),
  exportBatch: null,
  playbackRate: 1,
  lastActivityAt: 0,
  recoveryRecord: null,
  pinFails: 0,
  recoveryGuard: clearRecoveryGuard(),
  pendingPin: null,
  secretMode: null,
  gate: { mode: "unlock", digits: "", first: "", notice: null },
  passwordLogin: true,
};

function beginBusy() {
  state.busy += 1;
  clearIdleTimer();
}

function endBusy() {
  state.busy = Math.max(0, state.busy - 1);
  if (state.unlocked) bumpActivity();
}

function canAutoLock() {
  if (!state.passwordLogin) return false;
  const stream = state.exportStream;
  const streamActive = Boolean(
    stream &&
      (stream.state === "starting" ||
        stream.state === "streaming" ||
        stream.state === "stalled" ||
        stream.state === "ready")
  );
  if (
    shouldSuppressAutoLock({
      exportShareActive: state.exportShareActive,
      exportDownloadActive: Boolean(state.exportDownloadSession),
      exportStreamActive: streamActive,
      exportHiddenMs: exportHiddenMs(),
      busy: state.busy,
    })
  ) {
    return false;
  }
  return state.unlocked;
}

function emptyCatalog() {
  return { version: 1, videos: [] };
}

function asBytes(value) {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return new Uint8Array(value);
}

function showView(id) {
  clearToast();
  for (const el of document.querySelectorAll(".view")) el.hidden = true;
  const view = $(id);
  if (view) view.hidden = false;
  state.currentView = id;
}

function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    el.hidden = true;
  }, 2600);
}

function clearToast() {
  clearTimeout(toast._t);
  const el = $("toast");
  if (el) el.hidden = true;
}

function closeOverlay() {
  state.sheetDismiss = null;
  state.sheetPersist = false;
  $("overlay").hidden = true;
  $("sheet").replaceChildren();
}

function openSheet({ title, body, actions, center = true, onDismiss = null, persist = false }) {
  clearToast();
  state.sheetPersist = Boolean(persist);
  state.sheetDismiss = persist ? null : onDismiss;
  const overlay = $("overlay");
  const sheet = $("sheet");
  sheet.replaceChildren();
  const h = document.createElement("h3");
  h.textContent = title;
  sheet.append(h);
  if (typeof body === "string") {
    const p = document.createElement("p");
    p.textContent = body;
    sheet.append(p);
  } else if (body) {
    sheet.append(body);
  }
  const stack = document.createElement("div");
  stack.className = "stack";
  for (const action of actions || []) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `btn ${action.className || "btn-ghost"}`;
    btn.textContent = action.label;
    btn.addEventListener("click", async () => {
      if (action.keepOpen) {
        try {
          await action.onClick?.();
        } catch {
          // 弹层保持打开时出错不能静默，否则用户只会看到「点了没反应」。
          toast("这一步没有完成，请再点一次");
        }
        return;
      }
      const run = action.onClick;
      closeOverlay();
      await run?.();
    });
    stack.append(btn);
  }
  sheet.append(stack);
  overlay.classList.toggle("center", center);
  overlay.hidden = false;
}

function confirmDialog(title, body, { confirmLabel = "确定", danger = false } = {}) {
  return new Promise((resolve) => {
    openSheet({
      title,
      body,
      actions: [
        {
          label: confirmLabel,
          className: danger ? "btn-danger" : "btn-primary",
          onClick: () => resolve(true),
        },
        { label: "取消", className: "btn-ghost", onClick: () => resolve(false) },
      ],
    });
  });
}

function showProgress(title, text, ratio = 0) {
  $("progressTitle").textContent = title;
  $("progressText").textContent = text || "";
  const bar = $("progressBar");
  const step = Math.round(Math.max(0, Math.min(1, ratio)) * 20) * 5;
  for (const name of [...bar.classList]) {
    if (name.startsWith("w")) bar.classList.remove(name);
  }
  bar.classList.add(`w${step}`);
  $("progressPane").hidden = false;
}

function hideProgress() {
  $("progressPane").hidden = true;
}

function dropKeys() {
  if (state.dekBytes) state.dekBytes.fill(0);
  state.dekBytes = null;
  state.dekKey = null;
  state.unlocked = false;
  state.catalog = emptyCatalog();
}

function stopPlayback() {
  const video = $("playerVideo");
  clearPlayMedia(video);
  releaseWakeLock();
  state.playQueue = null;
}

function releaseWakeLock() {
  try {
    state.wakeLock?.release?.();
  } catch {
    /* 忽略 */
  }
  state.wakeLock = null;
}

async function tryWakeLock() {
  if (!navigator.wakeLock?.request) return;
  try {
    state.wakeLock = await navigator.wakeLock.request("screen");
    state.wakeLock.addEventListener("release", () => {
      state.wakeLock = null;
    });
  } catch {
    /* iOS 或策略不允许时忽略 */
  }
}

function clearIdleTimer() {
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
}

function playbackFlags(now = Date.now()) {
  const playing = state.currentView === "view-player" && !$("playerVideo").paused;
  return {
    unlocked: state.unlocked,
    shareActive: state.exportShareActive,
    busy: state.busy,
    view: playing ? "player" : "other",
    paused: !playing,
    lastActivityAt: state.lastActivityAt,
    now,
  };
}

function armIdleTimer() {
  clearIdleTimer();
  // 大文件直出进行中必须抑制闲置锁定；canAutoLock 已有判断，此前未接入会在约 10 分钟后 lock → 回密码页。
  if (!canAutoLock()) return;
  const now = Date.now();
  const flags = playbackFlags(now);
  if (!shouldArmIdleLock(flags)) return;
  if (shouldLockForIdle(flags)) {
    lock("闲置超时");
    return;
  }
  const remain = remainingIdleMs(state.lastActivityAt, now);
  state.idleTimer = setTimeout(() => {
    // 定时器可能在导出开始前就已排队；触发时再看一次 canAutoLock。
    if (!canAutoLock()) {
      armIdleTimer();
      return;
    }
    if (shouldLockForIdle(playbackFlags(Date.now()))) lock("闲置超时");
  }, remain);
}

function bumpActivity() {
  if (!state.unlocked) return;
  state.lastActivityAt = Date.now();
  armIdleTimer();
}

function resumeIdleClock() {
  if (!state.unlocked) return;
  armIdleTimer();
}

async function lock(_reason) {
  if (!state.passwordLogin) return;
  if (state.exportStream && !isExportStreamTerminal(state.exportStream.state)) {
    await cancelExportStream("lock");
  }
  if (state.plainExport) abortPlainExport("lock");
  if (!state.unlocked && state.currentView !== "view-player") {
    stopPlayback();
    return;
  }
  stopPlayback();
  dropKeys();
  clearIdleTimer();
  closeOverlay();
  hideProgress();
  state.pendingPin = null;
  state.gate = { mode: "unlock", digits: "", first: "", notice: null };
  if ((state.pinFails || 0) >= PIN_FAILS_BEFORE_RECOVERY && state.recoveryRecord?.question) {
    showSecret("recover");
  } else {
    showGate("unlock");
  }
  updateFaceUnlockButton();
}

async function persistCatalog() {
  const packed = await encryptJson(state.dekKey, state.catalog);
  await kvSet(KEY_CATALOG, packed);
}

async function loadCatalog() {
  const packed = asBytes(await kvGet(KEY_CATALOG));
  if (!packed) {
    state.catalog = emptyCatalog();
    return;
  }
  state.catalog = await decryptJson(state.dekKey, packed);
  if (!state.catalog || !Array.isArray(state.catalog.videos)) {
    state.catalog = emptyCatalog();
  }
}

async function forgetDeviceKey() {
  try {
    await kvDelete(KEY_DEVICE_DEK);
  } catch {
    /* 没有留下的密钥也继续 */
  }
}

/** 只有这把密钥真能解开现有目录时，才用来改设路径。对不上就不当作可以绕过的钥匙。 */
async function readDeviceKey() {
  const dekBytes = asBytes(await kvGet(KEY_DEVICE_DEK));
  if (!dekBytes || dekBytes.length !== DEK_BYTES || !state.vaultRecord) return null;
  let dekKey;
  try {
    dekKey = await importDEK(dekBytes);
  } catch {
    return null;
  }
  const packed = asBytes(await kvGet(KEY_CATALOG));
  if (!packed) return dekBytes;
  try {
    const catalog = await decryptJson(dekKey, packed);
    if (!catalog || !Array.isArray(catalog.videos)) return null;
  } catch {
    return null;
  }
  return dekBytes;
}

async function afterUnlock() {
  state.unlocked = true;
  await loadCatalog();
  await sweepIncompleteImports();
  try {
    const result = await requestPersist();
    state.persist = result;
  } catch {
    /* 忽略 */
  }
  renderLibrary();
  refreshSettingsPane();
  showView("view-library");
  bumpActivity();
  void reclaimUnusedStorage();
}

async function unlockWithPassword(password) {
  const dekBytes = await unlockVault(state.vaultRecord, password);
  state.dekBytes = dekBytes;
  state.dekKey = await importDEK(dekBytes);
  const cleared = notePinSuccess();
  state.pinFails = cleared.fails;
  state.recoveryGuard = clearRecoveryGuard();
  await kvSet(KEY_PIN_FAILS, 0);
  await kvSet(KEY_RECOVERY_GUARD, state.recoveryGuard);
  await afterUnlock();
}

function showGate(mode) {
  state.gate = { mode, digits: "", first: "", notice: null };
  showView("view-gate");
  renderGate();
}

function gateNoticeText() {
  if (state.gate.notice === "mismatch") return "两次路径不一样，请重新选择。";
  if (state.gate.notice === "denied") return "打不开这个文件夹。";
  if (state.gate.digits) return "";
  switch (state.gate.mode) {
    case "setup-choose":
      return "走进六层文件夹。这条路径以后用来打开 gitbb。";
    case "setup-confirm":
      return "再走一遍刚才的路径。";
    case "reset-choose":
    case "change-choose":
      return "选一条新的六层路径。";
    case "adopt-choose":
      return "这条路径当时没有交给你。请走进六层，设一条以后打开 gitbb 的路径。已经放进来的文件会留下。";
    case "reset-confirm":
    case "change-confirm":
      return "再走一遍新路径。";
    case "adopt-confirm":
      return "再走一遍刚才的路径。文件不会重新加密。";
    default:
      return "";
  }
}

function renderGate() {
  const digits = state.gate.digits;
  const title = $("gate-title");
  const back = $("btn-gate-back");
  const path = $("gate-path");
  const hint = $("gate-hint");
  if (!title || !path) return;
  title.textContent = digits ? digits[digits.length - 1] : "gitbb";
  const atConfirmStart =
    !digits &&
    (state.gate.mode === "setup-confirm" ||
      state.gate.mode === "reset-confirm" ||
      state.gate.mode === "change-confirm");
  back.hidden = !digits && !atConfirmStart && state.gate.mode !== "change-choose" && state.gate.mode !== "reset-choose";
  const parts = ["gitbb"];
  for (const digit of digits) parts.push(digit);
  path.textContent = parts.join("  /  ");
  hint.textContent = gateNoticeText();
  const browsingLocked = state.gate.mode === "unlock" || state.gate.mode === "setup-choose";
  $("btn-gate-restore").hidden = !browsingLocked;
  const legacy = $("btn-legacy-pass");
  if (legacy) {
    legacy.hidden = !(state.gate.mode === "unlock" && state.vaultRecord && !state.recoveryRecord);
  }
  updateFaceUnlockButton();
}

function ensureFolderGrid() {
  const grid = $("gate-grid");
  if (!grid || grid.childElementCount) return;
  for (const digit of PIN_DIGITS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "folder-item";
    btn.setAttribute("aria-label", `文件夹 ${digit}`);
    const glyph = document.createElement("span");
    glyph.className = `folder-glyph tone-${digit}`;
    glyph.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "folder-name";
    name.textContent = digit;
    btn.append(glyph, name);
    btn.addEventListener("click", () => onFolderDigit(digit));
    grid.append(btn);
  }
}

async function onFolderDigit(digit) {
  if (state.busy || state.gate.hold) return;
  const next = advanceGate(state.gate, digit);
  state.gate = {
    mode: next.mode,
    digits: next.digits,
    first: next.first,
    notice: next.notice,
    hold: false,
  };
  renderGate();
  if (next.kind === "browsing" || next.kind === "need-confirm" || next.kind === "mismatch") return;
  state.gate.hold = true;
  try {
    if (countsAsPinAttempt(next.kind)) {
      await attemptUnlock(next.pin);
      return;
    }
    if (next.kind === "submit-new-pin") {
      await acceptNewPin(next.pin);
    }
  } finally {
    if (state.gate) state.gate.hold = false;
  }
}

async function attemptUnlock(pin) {
  beginBusy();
  try {
    showProgress("正在打开", "", 0.45);
    await unlockWithPassword(pin);
    state.gate = { mode: "unlock", digits: "", first: "", notice: null };
  } catch (err) {
    hideProgress();
    state.gate.digits = "";
    state.gate.first = "";
    if (err?.code === "BAD_PASSWORD" || err?.code === "BAD_VAULT") {
      const result = notePinFailure(state.pinFails);
      state.pinFails = result.fails;
      await kvSet(KEY_PIN_FAILS, state.pinFails);
      if (result.showRecovery && state.recoveryRecord?.question) {
        showSecret("recover");
        return;
      }
      state.gate.notice = "denied";
      renderGate();
    } else {
      state.gate.notice = null;
      renderGate();
      toast(err.message || "打不开");
    }
  } finally {
    hideProgress();
    endBusy();
  }
}

async function acceptNewPin(pin) {
  const mode = state.gate.mode;
  if (mode === "setup-confirm") {
    state.pendingPin = pin;
    showSecret("setup");
    return;
  }
  if (mode === "reset-confirm") {
    await finishPinReset(pin);
    return;
  }
  if (mode === "adopt-confirm") {
    state.pendingPin = pin;
    showSecret("adopt");
    return;
  }
  if (mode === "change-confirm") {
    if (!state.recoveryRecord) {
      state.pendingPin = pin;
      showSecret("migrate");
      return;
    }
    await finishPinChange(pin);
  }
}

function gateBack() {
  if (state.busy) return;
  const next = retreatGate(state.gate);
  if (next.atRoot && state.gate.mode === "change-choose") {
    showView("view-settings");
    return;
  }
  if (next.atRoot && state.gate.mode === "reset-choose") {
    dropKeys();
    state.pendingPin = null;
    showSecret("recover");
    return;
  }
  state.gate = {
    mode: next.mode,
    digits: next.digits,
    first: next.first,
    notice: next.restarted ? null : state.gate.notice,
  };
  if (next.digits) state.gate.notice = null;
  renderGate();
}

function showSecret(mode) {
  state.secretMode = mode;
  const question = $("secret-question");
  const answer = $("secret-answer");
  const answer2 = $("secret-answer2");
  question.value = "";
  answer.value = "";
  answer2.value = "";
  const defining = mode === "setup" || mode === "edit" || mode === "migrate" || mode === "adopt";
  $("field-secret-question").hidden = !defining;
  $("field-secret-answer2").hidden = !defining;
  $("secret-lockout").hidden = true;
  $("btn-secret-submit").disabled = false;
  answer.disabled = false;
  if (mode === "adopt") {
    $("secret-title").textContent = "留一个问题";
    $("secret-lead").textContent =
      "这条路径以后用来打开 gitbb。已经放进来的文件会留下，不会重新加密。";
    $("secret-hint").textContent =
      "答案不会明文保存，长短随意。保存时会去掉首尾空格；如果去掉之后什么都不剩，就无法使用。";
    $("btn-secret-submit").textContent = "完成";
  } else if (mode === "setup" || mode === "migrate") {
    $("secret-title").textContent = "留一个问题";
    $("secret-lead").textContent = "忘记六层路径时，会用这个问题改一条新路径。答案不会明文保存。";
    $("secret-hint").textContent =
      "答案不会明文保存，长短随意。保存时会去掉首尾空格；如果去掉之后什么都不剩，就无法使用。";
    $("btn-secret-submit").textContent = "完成";
  } else if (mode === "edit") {
    $("secret-title").textContent = "更改问题";
    question.value = state.recoveryRecord?.question || "";
    $("secret-lead").textContent = "换一道只有你能回答的问题。答对才能在忘记路径后重设路径。";
    $("secret-hint").textContent =
      "答案不会明文保存，长短随意。保存时会去掉首尾空格。旧答案在保存后失效。";
    $("btn-secret-submit").textContent = "保存";
  } else {
    $("secret-title").textContent = "gitbb";
    $("secret-lead").textContent = state.recoveryRecord?.question || "";
    $("secret-hint").textContent = "回答正确后可以重设六层路径。回答错误会限制尝试次数。";
    $("btn-secret-submit").textContent = "继续";
    refreshRecoveryLockout();
  }
  showView("view-secret");
}

function refreshRecoveryLockout() {
  if (state.secretMode !== "recover") return;
  const decision = assessRecoveryGuard(state.recoveryGuard, Date.now());
  const note = $("secret-lockout");
  const submit = $("btn-secret-submit");
  const answer = $("secret-answer");
  if (!decision.allowed) {
    const mins = Math.max(1, Math.ceil((decision.retryAt - Date.now()) / 60000));
    note.hidden = false;
    note.textContent = `尝试次数过多，请约 ${mins} 分钟后再试。`;
    submit.disabled = true;
    answer.disabled = true;
  } else {
    note.hidden = true;
    submit.disabled = false;
    answer.disabled = false;
  }
}

async function finishSetup(question, answer) {
  const pin = state.pendingPin;
  if (!pin) throw new CryptoError("请先走完六层路径。", "BAD_PIN");
  showProgress("正在整理", "请稍等片刻", 0.35);
  const { record, dekBytes } = await createVaultRecord(pin, { pin: true });
  const recovery = await createRecoveryRecord(question, answer, dekBytes);
  await kvSet(KEY_VAULT, record);
  try {
    await kvSet(KEY_RECOVERY, recovery);
  } catch (err) {
    await kvDelete(KEY_VAULT);
    throw err;
  }
  await kvSet(KEY_PIN_FAILS, 0);
  await kvSet(KEY_RECOVERY_GUARD, clearRecoveryGuard());
  state.vaultRecord = record;
  state.recoveryRecord = recovery;
  state.pinFails = 0;
  state.recoveryGuard = clearRecoveryGuard();
  state.pendingPin = null;
  state.dekBytes = dekBytes;
  state.dekKey = await importDEK(dekBytes);
  state.catalog = emptyCatalog();
  await persistCatalog();
  await afterUnlock();
}

/** 用留下的数据密钥改设路径。不重写视频，也不清空目录。 */
async function finishAdopt(question, answer) {
  const pin = state.pendingPin;
  if (!pin || !state.dekBytes) throw new CryptoError("请先走完六层路径。", "BAD_PIN");
  showProgress("正在整理", "文件不会重新加密", 0.4);
  const record = await rewrapVault(state.dekBytes, pin, { pin: true });
  const recovery = await createRecoveryRecord(question, answer, state.dekBytes);
  const previous = state.vaultRecord;
  await kvSet(KEY_VAULT, record);
  try {
    await kvSet(KEY_RECOVERY, recovery);
  } catch (err) {
    if (previous) await kvSet(KEY_VAULT, previous);
    throw err;
  }
  await kvSet(KEY_PIN_FAILS, 0);
  await kvSet(KEY_RECOVERY_GUARD, clearRecoveryGuard());
  await forgetDeviceKey();
  state.vaultRecord = record;
  state.recoveryRecord = recovery;
  state.pinFails = 0;
  state.recoveryGuard = clearRecoveryGuard();
  state.pendingPin = null;
  hideProgress();
  await afterUnlock();
}

async function finishPinReset(pin) {
  if (!state.dekBytes) {
    showSecret("recover");
    return;
  }
  beginBusy();
  try {
    showProgress("正在整理", "请稍等片刻", 0.5);
    const record = await rewrapVault(state.dekBytes, pin, { pin: true });
    await kvSet(KEY_VAULT, record);
    await kvSet(KEY_PIN_FAILS, 0);
    await kvSet(KEY_RECOVERY_GUARD, clearRecoveryGuard());
    state.vaultRecord = record;
    state.pinFails = 0;
    state.recoveryGuard = clearRecoveryGuard();
    state.pendingPin = null;
    hideProgress();
    await afterUnlock();
    toast("已改用新的路径");
  } catch (err) {
    hideProgress();
    toast(err.message || "没能改路径");
  } finally {
    endBusy();
  }
}

async function finishPinChange(pin) {
  beginBusy();
  try {
    showProgress("正在整理", "文件不会重新加密", 0.5);
    const record = await rewrapVault(state.dekBytes, pin, { pin: true });
    await kvSet(KEY_VAULT, record);
    state.vaultRecord = record;
    state.pendingPin = null;
    hideProgress();
    showView("view-settings");
    toast("路径已更改，文件不必重新加密");
  } catch (err) {
    hideProgress();
    toast(err.message || "没能改路径");
  } finally {
    endBusy();
  }
}

async function finishQuestionChange(question, answer) {
  beginBusy();
  try {
    showProgress("正在整理", "请稍等片刻", 0.5);
    const recovery = await createRecoveryRecord(question, answer, state.dekBytes);
    await kvSet(KEY_RECOVERY, recovery);
    state.recoveryRecord = recovery;
    state.recoveryGuard = clearRecoveryGuard();
    await kvSet(KEY_RECOVERY_GUARD, state.recoveryGuard);
    hideProgress();
    showView("view-settings");
    await refreshSettingsPane();
    toast("问题已更新");
  } catch (err) {
    hideProgress();
    toast(err.message || "没能保存问题");
  } finally {
    endBusy();
  }
}

async function finishMigrate(question, answer) {
  const pin = state.pendingPin;
  if (!pin || !state.dekBytes) {
    toast("请先走完六层路径");
    return;
  }
  beginBusy();
  try {
    showProgress("正在整理", "请稍等片刻", 0.4);
    const record = await rewrapVault(state.dekBytes, pin, { pin: true });
    const recovery = await createRecoveryRecord(question, answer, state.dekBytes);
    await kvSet(KEY_VAULT, record);
    await kvSet(KEY_RECOVERY, recovery);
    await kvSet(KEY_PIN_FAILS, 0);
    await kvSet(KEY_RECOVERY_GUARD, clearRecoveryGuard());
    state.vaultRecord = record;
    state.recoveryRecord = recovery;
    state.pinFails = 0;
    state.recoveryGuard = clearRecoveryGuard();
    state.pendingPin = null;
    hideProgress();
    showView("view-settings");
    await refreshSettingsPane();
    toast("以后用六层路径打开");
  } catch (err) {
    hideProgress();
    toast(err.message || "没能保存");
  } finally {
    endBusy();
  }
}

async function submitSecretForm(event) {
  event.preventDefault();
  if (state.busy) return;
  const mode = state.secretMode;
  if (mode === "recover") {
    await submitRecoveryAnswer($("secret-answer").value);
    return;
  }
  let question;
  let answer;
  try {
    question = assertQuestion($("secret-question").value);
    answer = assertAnswer($("secret-answer").value);
  } catch (err) {
    toast(err.message || "请检查问题和答案");
    return;
  }
  if (answer !== normalizeAnswer($("secret-answer2").value)) {
    toast("两次答案不一致");
    return;
  }
  if (mode === "setup") {
    beginBusy();
    try {
      await finishSetup(question, answer);
    } catch (err) {
      toast(err.message || "没能完成");
    } finally {
      hideProgress();
      endBusy();
    }
    return;
  }
  if (mode === "edit") {
    await finishQuestionChange(question, answer);
    return;
  }
  if (mode === "adopt") {
    beginBusy();
    try {
      await finishAdopt(question, answer);
    } catch (err) {
      toast(err.message || "没能完成");
    } finally {
      hideProgress();
      endBusy();
    }
    return;
  }
  if (mode === "migrate") {
    await finishMigrate(question, answer);
  }
}

async function submitRecoveryAnswer(raw) {
  const decision = assessRecoveryGuard(state.recoveryGuard, Date.now());
  if (!decision.allowed) {
    refreshRecoveryLockout();
    return;
  }
  if (!normalizeAnswer(raw)) {
    toast("请填写答案");
    return;
  }
  beginBusy();
  try {
    showProgress("正在打开", "", 0.5);
    const dekBytes = await unlockRecovery(state.recoveryRecord, raw);
    state.dekBytes = dekBytes;
    state.dekKey = await importDEK(dekBytes);
    state.recoveryGuard = clearRecoveryGuard();
    await kvSet(KEY_RECOVERY_GUARD, state.recoveryGuard);
    hideProgress();
    $("secret-answer").value = "";
    if (!state.passwordLogin) {
      await afterUnlock();
      return;
    }
    showGate("reset-choose");
    toast("回答正确，请设定新的六层路径");
  } catch (err) {
    hideProgress();
    $("secret-answer").value = "";
    if (err?.code === "EMPTY_ANSWER") {
      toast("请填写答案");
      return;
    }
    state.recoveryGuard = registerRecoveryFailure(state.recoveryGuard, Date.now());
    await kvSet(KEY_RECOVERY_GUARD, state.recoveryGuard);
    refreshRecoveryLockout();
    const stillOpen = assessRecoveryGuard(state.recoveryGuard, Date.now());
    toast(stillOpen.allowed ? "回答不正确" : "尝试次数过多，请稍后再试");
  } finally {
    endBusy();
  }
}

function secretBack() {
  if (state.busy) return;
  if (state.secretMode === "setup") {
    state.pendingPin = null;
    showGate("setup-choose");
    return;
  }
  if (state.secretMode === "adopt") {
    state.pendingPin = null;
    showGate("adopt-choose");
    return;
  }
  if (state.secretMode === "edit" || state.secretMode === "migrate") {
    state.pendingPin = null;
    showView("view-settings");
    return;
  }
  state.gate = { mode: "unlock", digits: "", first: "", notice: null };
  showView("view-gate");
  renderGate();
}

function guessMime(name) {
  const lower = String(name || "").toLowerCase();
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".m4v") || lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".mkv")) return "video/x-matroska";
  return "video/mp4";
}

function isVideoFile(file) {
  if (file.type && file.type.startsWith("video/")) return true;
  return /\.(mp4|mov|m4v|mkv|webm|hevc|avi)$/i.test(file.name || "");
}

function fileGlyph() {
  const ph = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  ph.setAttribute("viewBox", "0 0 24 24");
  ph.classList.add("ph-icon");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M4 7.5A2.5 2.5 0 0 1 6.5 5H10l2 2h5.5A2.5 2.5 0 0 1 20 9.5v7A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5v-9z");
  path.setAttribute("fill", "currentColor");
  ph.append(path);
  return ph;
}

function fileRowMeta(titleText, subText) {
  const meta = document.createElement("div");
  meta.className = "card-meta";
  const title = document.createElement("div");
  title.className = "card-title";
  title.textContent = titleText;
  const sub = document.createElement("div");
  sub.className = "card-sub";
  sub.textContent = subText;
  meta.append(title, sub);
  return meta;
}

function renderLibrary() {
  const empty = $("library-empty");
  const grid = $("library-grid");
  grid.replaceChildren();
  const videos = state.catalog.videos;
  empty.hidden = videos.length > 0;
  if (videos.length && !state.selecting) {
    const shuffle = document.createElement("button");
    shuffle.type = "button";
    shuffle.className = "card shuffle-card";
    const icon = document.createElement("div");
    icon.className = "card-thumb";
    icon.append(fileGlyph());
    shuffle.append(icon, fileRowMeta("随机", `全部 ${videos.length} 个文件`));
    shuffle.addEventListener("click", () => playFromLibrary(null, true));
    grid.append(shuffle);
  }
  for (const item of videos) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "card";
    const icon = document.createElement("div");
    icon.className = "card-thumb";
    icon.append(fileGlyph());
    const sizeText = formatBytes(item.size);
    const subText = item.duration ? `${sizeText} · ${formatDuration(item.duration)}` : sizeText;
    const meta = fileRowMeta(item.name || "未命名视频", subText);
    const del = document.createElement("button");
    del.type = "button";
    del.className = "card-delete";
    del.setAttribute("aria-label", "删除或导出");
    del.innerHTML =
      '<svg viewBox="0 0 24 24"><path d="M6 7h12M10 7V5h4v2M9 7l1 12h4l1-12"/></svg>';
    del.addEventListener("click", (ev) => {
      ev.stopPropagation();
      confirmDelete(item);
    });
    if (state.selecting) {
      card.classList.toggle("is-selected", state.selected.has(item.id));
      const mark = document.createElement("span");
      mark.className = "select-mark";
      mark.textContent = state.selected.has(item.id) ? "✓" : "";
      card.append(mark, icon, meta, del);
    } else {
      card.append(icon, meta, del);
    }
    card.addEventListener("click", () => {
      if (state.selecting) {
        if (state.selected.has(item.id)) state.selected.delete(item.id);
        else state.selected.add(item.id);
        card.classList.toggle("is-selected", state.selected.has(item.id));
        const mark = card.querySelector(".select-mark");
        if (mark) mark.textContent = state.selected.has(item.id) ? "✓" : "";
        updateSelectBar();
        return;
      }
      playFromLibrary(item.id, false);
    });
    grid.append(card);
  }
}

const EXPORT_ABORT_TOAST = {
  lock: "应用已锁定，未删除加密副本",
  cancel: "已取消，未删除加密副本",
  "wrong-key": "密钥不正确，未删除加密副本",
  "decrypt-fail": "解密失败，未删除加密副本",
  "share-aborted": "已取消分享，未删除加密副本",
  "share-failed": "导出失败，未删除加密副本",
  "deny-saved": "尚未确认保存成功，未删除加密副本",
};

function exportStillCurrent(gen) {
  return Boolean(state.unlocked && state.dekKey && state.plainExport && state.plainExport.gen === gen);
}


function exportEntryPlainReady(entry) {
  return Boolean(entry && entry.plainReady && entry.exportName && (entry.file || entry.tempPlainId));
}

function exportEntryDisplayName(entry) {
  return entry?.exportName || entry?.file?.name || "未命名视频";
}

async function materializeExportFile(entry) {
  if (entry?.file) return entry.file;
  if (!entry?.tempPlainId || !entry.exportName) return null;
  const staged = await readExportPlain(entry.tempPlainId, { fileName: entry.exportName });
  if (!staged) return null;
  // OPFS getFile() 是磁盘 File；IDB 回退可能是 Blob。二者都直接用，禁止再包装拷贝整段明文。
  entry.file = staged;
  return staged;
}

function releasePlainFile(exp, { immediate }) {
  if (!exp) return;
  const url = exp.url;
  const delay = plainUrlRevokeDelayMs({
    shareActive: state.exportShareActive,
    downloadTriggered: Boolean(exp.downloadTriggered),
    immediate,
  });
  const temps = [];
  for (const entry of exp.entries || []) {
    entry.file = null;
    entry.plainReady = false;
    entry.exportName = null;
    entry.exportMime = null;
    const tempId = entry.tempPlainId;
    if (tempId) {
      entry.tempPlainId = null;
      temps.push(tempId);
    }
  }
  const dropTemps = () => {
    for (const id of temps) deleteExportPlain(id).catch(() => {});
  };
  exp.file = null;
  exp.url = null;
  if (delay == null) return;
  const later = () => {
    if (url) URL.revokeObjectURL(url);
    dropTemps();
  };
  if (delay === 0) later();
  else setTimeout(later, delay);
}

function abortPlainExport(reason, { silent = false } = {}) {
  const exp = state.plainExport;
  state.exportGen += 1;
  state.plainExport = null;
  state.exportShareActive = false;
  state.exportBatch = null;
  if (exp) {
    for (const entry of exp.entries || []) {
      const result = applyExportAction(entry.session, { type: reason });
      if (result.deleteEncryptedCopy) {
        state.plainExport = exp;
        toast("未删除加密副本");
        return;
      }
    }
    releasePlainFile(exp, { immediate: true });
  }
  closeOverlay();
  hideProgress();
  if (!silent && exp) toast(EXPORT_ABORT_TOAST[reason] || "未删除加密副本");
  void maybeShowAppUpdate();
}

function waitUntilVisible(timeoutMs) {
  if (!document.hidden) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (value) => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      resolve(value);
    };
    const onVisible = () => {
      if (!document.hidden) done(true);
    };
    const timer = setTimeout(() => done(!document.hidden), timeoutMs);
    document.addEventListener("visibilitychange", onVisible);
  });
}

function plainExportWarningBody(items) {
  const list = Array.isArray(items) ? items : [items];
  const names = list.map((item) => item.name || "未命名视频").join("、");
  const wrap = document.createElement("div");
  const lead = document.createElement("p");
  lead.textContent =
    list.length > 1
      ? `将只在这台设备上解密这 ${list.length} 个文件（${names}）。系统若能一次接收，就只打开一次分享；否则${EXPORT_APPLE_LIMIT_NOTE}不会上传，也不能直接写回原来的相册或文件夹。`
      : `将只在这台设备上把「${names}」解密成原视频，再交给系统分享。不会上传，也不能直接写回原来的相册或文件夹。`;
  const warn = document.createElement("p");
  warn.className = "alert alert-danger";
  warn.textContent = PLAIN_EXPORT_WARNING;
  const remove = document.createElement("p");
  remove.className = "alert alert-danger";
  remove.textContent = exportSavePanelNote(list);
  wrap.append(lead, warn, remove);
  if (allLargeExportItems(list)) {
    const big = document.createElement("p");
    big.textContent =
      "将直接保存，不会先在手机上生成一份明文副本。请优先选「存储到文件」；若系统弹出预览或「在某某应用中打开」（例如百度网盘），点「更多…」再选「存储到文件」。点「保存到文件」并把原视频交给系统之后，这条加密视频会立刻从 gitbb 移除，即使你关掉系统面板也一样。点保存之前停止、解密失败或没能开始保存，都不会移除。请保持屏幕常亮并留在本应用。";
    wrap.append(big);
    const needSpace = list.some((item) => (Number(item.size) || 0) >= 1024 * 1024 * 1024);
    if (needSpace) {
      const space = document.createElement("p");
      const biggest = Math.max(...list.map((item) => Number(item.size) || 0));
      space.textContent = `请确认 iPhone 可用空间大于 ${formatBytes(biggest + 1024 * 1024 * 1024)}（设置 › 通用 › iPhone 储存空间）。`;
      wrap.append(space);
    }
    if (!navigator.wakeLock?.request) {
      const wl = document.createElement("p");
      wl.textContent = "若常自动锁屏，可临时把系统自动锁定设为永不。";
      wrap.append(wl);
    }
  } else {
    const large = list.filter((item) => item.size > LARGE_FILE_BYTES);
    if (large.length) {
      const big = document.createElement("p");
      big.textContent = `${large.map((item) => item.name || "未命名视频").join("、")} 体积较大，请保持屏幕常亮并留在本应用。`;
      wrap.append(big);
    }
  }
  return wrap;
}

function updateSelectBar() {
  const bar = $("select-bar");
  const count = $("select-count");
  const button = $("btn-select");
  if (!bar || !count || !button) return;
  bar.hidden = !state.selecting;
  count.textContent = `已选 ${state.selected.size}`;
  button.textContent = state.selecting ? "取消" : "选择";
  const exportBtn = $("btn-export-selected");
  if (exportBtn) exportBtn.disabled = state.selected.size === 0;
  const allBtn = $("btn-select-all");
  const noneBtn = $("btn-select-none");
  if (allBtn) allBtn.disabled = !canSelectAll(state.catalog.videos);
  if (noneBtn) noneBtn.disabled = !canDeselectAll(state.selected);
}

function selectEveryVideo() {
  if (!canSelectAll(state.catalog.videos)) return;
  state.selected = selectAll(state.catalog.videos);
  updateSelectBar();
  renderLibrary();
}

function clearEveryVideo() {
  if (!canDeselectAll(state.selected)) return;
  state.selected = deselectAll();
  updateSelectBar();
  renderLibrary();
}

function exitSelectMode() {
  state.selecting = false;
  state.selected.clear();
  updateSelectBar();
  if (state.unlocked) renderLibrary();
}

function canShareFiles(files) {
  try {
    return (
      typeof navigator.share === "function" &&
      typeof navigator.canShare === "function" &&
      navigator.canShare({ files })
    );
  } catch {
    return false;
  }
}

function confirmDelete(item) {
  const name = item.name || "未命名视频";
  const wrap = document.createElement("div");
  const lead = document.createElement("p");
  lead.textContent = `将从本机删除「${name}」。删除后无法恢复，除非你有备份。`;
  const warn = document.createElement("p");
  warn.className = "alert alert-danger";
  // 这一档的保存说明写着「再到资料库点删除」，放进删除确认框会自相矛盾。保存面板仍用原文。
  const panelNote =
    largeExportDelivery(Number(item?.size) || 0) === "opfs-blob" ? "" : exportSavePanelNote(item);
  warn.textContent = `${PLAIN_EXPORT_WARNING}${panelNote}`;
  wrap.append(lead, warn);
  openSheet({
    title: "删除这部视频？",
    body: wrap,
    actions: [
      {
        label: "解密导出",
        className: "btn-primary",
        onClick: () => startPlainExport(item),
      },
      {
        label: "删除",
        className: "btn-danger",
        onClick: () => performDelete(item, "library"),
      },
      { label: "取消", className: "btn-ghost" },
    ],
  });
}

async function performDelete(item, cause) {
  if (!item?.id) return false;
  if (cause === "export") {
    const exp = state.plainExport;
    const entry = exp?.entries?.find((row) => row.item.id === item.id);
    const stream = state.exportStream;
    const streamTransferred = Boolean(
      stream && stream.state === "transferred" && (stream.videoId === item.id || stream.item?.id === item.id)
    );
    if ((!entry || !deletionAllowed(entry.session)) && !streamTransferred) return false;
  } else if (cause === "export-large") {
    // 大文件：仅在分享成功后的 removeTransferredLargeExport 调用；允许删当前这条。
  } else if (cause !== "library") {
    return false;
  }
  if (!state.unlocked || !state.dekKey) {
    toast("应用已锁定，未删除");
    return false;
  }
  if (!state.catalog.videos.some((video) => video.id === item.id)) return false;
  beginBusy();
  try {
    await deleteEncryptedVideo(item.id);
    await deleteEncryptedThumb(item.id);
    state.catalog.videos = state.catalog.videos.filter((video) => video.id !== item.id);
    await persistCatalog();
    renderLibrary();
    const oneAtATime = state.plainExport?.mode === "sequential" || !state.exportBatch || state.exportBatch.ids.length < 2;
    if (cause !== "export" || oneAtATime) {
      toast(cause === "export" || cause === "export-large" ? "已从 gitbb 移除" : "已删除");
    }
    return true;
  } catch (err) {
    toast(err?.message || "删除失败，加密副本仍保留");
    return false;
  } finally {
    endBusy();
  }
}

function startPlainExport(items) {
  const incoming = Array.isArray(items) ? items : [items];
  const ids = uniqueExportIds(incoming.map((item) => item?.id));
  const resolved = ids
    .map((id) => state.catalog.videos.find((video) => video.id === id))
    .filter(Boolean);
  if (!resolved.length) return;
  if (!state.unlocked || !state.dekKey) {
    toast("应用已锁定，未移除加密副本");
    return;
  }
  if (state.plainExport) abortPlainExport("cancel", { silent: true });
  state.exportBatch = { ids: resolved.map((item) => item.id), index: 0 };
  openSheet({
    title: resolved.length > 1 ? `导出这 ${resolved.length} 个未加密原视频？` : "导出未加密原视频？",
    body: plainExportWarningBody(resolved),
    onDismiss: () => {
      state.exportBatch = null;
    },
    actions: [
      {
        label: resolved.some(isLargeExportItem) ? "开始保存" : "开始导出",
        className: "btn-primary",
        onClick: () => {
          exitSelectMode();
          if (!state.exportBatch?.ids?.length) return;
          const larges = resolved.filter(isLargeExportItem);
          const smalls = resolved.filter((item) => !isLargeExportItem(item));
          if (larges.length) {
            // 任何 >32MiB 都走按需直出；混选时先逐个导大文件，再导小文件。
            state.exportBatch = {
              ids: larges.map((item) => item.id),
              index: 0,
              pendingSmallIds: smalls.map((item) => item.id),
            };
            beginLargeExportBatch();
            return;
          }
          decryptExportBatch();
        },
      },
      {
        label: "取消",
        className: "btn-ghost",
        onClick: () => {
          state.exportBatch = null;
        },
      },
    ],
  });
}

function probeShareFiles(items) {
  return items.map((item) => {
    const mime = exportContentType(item.name, item.mime);
    return new File([new Uint8Array([0])], exportFileName(item.name, mime), { type: mime });
  });
}

async function beginLargeExportBatch() {
  const batch = state.exportBatch;
  if (!batch) return;
  // ids 保持导出开始时的顺序；已从库里移除的项只跳过，不从 ids 里删，避免下标错位跳过下一条。
  const ids = Array.isArray(batch.ids) ? batch.ids : [];
  let index = Math.max(0, Number(batch.index) || 0);
  while (index < ids.length) {
    const item = state.catalog.videos.find((video) => video.id === ids[index]);
    if (item) {
      batch.index = index;
      await startLargeExportStream(item);
      return;
    }
    index += 1;
  }
  await continueAfterLargeBatchDone(batch);
}

async function continueAfterLargeBatchDone(batch) {
  const smallIds = Array.isArray(batch?.pendingSmallIds) ? batch.pendingSmallIds.filter(Boolean) : [];
  state.exportBatch = smallIds.length ? { ids: smallIds, index: 0 } : null;
  if (smallIds.length) {
    await decryptExportBatch();
  }
}

function hasMoreExportBatch() {
  const batch = state.exportBatch;
  if (!batch) return false;
  const ids = Array.isArray(batch.ids) ? batch.ids : [];
  const next = (Number(batch.index) || 0) + 1;
  if (next < ids.length) return true;
  return Array.isArray(batch.pendingSmallIds) && batch.pendingSmallIds.length > 0;
}

async function continueLargeExportBatch() {
  const batch = state.exportBatch;
  if (!batch) return;
  batch.index = (Number(batch.index) || 0) + 1;
  await beginLargeExportBatch();
}

async function decryptExportBatch() {
  const ids = state.exportBatch?.ids || [];
  const items = ids
    .map((id) => state.catalog.videos.find((video) => video.id === id))
    .filter(Boolean);
  if (!items.length || !state.unlocked || !state.dekKey) {
    abortPlainExport("lock");
    return;
  }
  // iPhone 的一次分享接不住多个视频，canShare 对空文件会误报可以。多个文件改为逐个保存。
  const mode = chooseExportBundle(items.length, false);
  state.exportGen += 1;
  const gen = state.exportGen;
  state.plainExport = {
    gen,
    mode,
    index: 0,
    entries: items.map((item) => ({
      item,
      session: createExportSession(item.id),
      file: null,
    })),
    sharing: false,
    downloadTriggered: false,
    url: null,
  };
  if (mode === "sequential") {
    await decryptExportEntry(0, gen);
    return;
  }
  beginBusy();
  try {
    for (let i = 0; i < items.length; i += 1) {
      const ok = await decryptExportEntry(i, gen, { keepBusy: true });
      if (!ok) return;
    }
    if (!exportStillCurrent(gen)) return;
    hideProgress();
    showReadyToSaveSheet(gen);
  } finally {
    endBusy();
  }
}

async function decryptExportEntry(index, gen, options = {}) {
  const exp = state.plainExport;
  if (!exp || exp.gen !== gen || !exportStillCurrent(gen)) return false;
  const entry = exp.entries[index];
  if (!entry) return false;
  if (isLargeExportItem(entry.item)) {
    abortPlainExport("cancel", { silent: true });
    await startLargeExportStream(entry.item);
    return false;
  }
  if (!state.unlocked || !state.dekKey) {
    abortPlainExport("lock");
    return false;
  }
  if (entry.session.phase === "idle") {
    const accepted = applyExportAction(entry.session, { type: "accept-warning" });
    if (accepted.rejected || accepted.deleteEncryptedCopy) {
      abortPlainExport("cancel");
      return false;
    }
    entry.session = accepted.session;
  }
  const ownBusy = !options.keepBusy;
  if (ownBusy) beginBusy();
  try {
    const totalCount = exp.entries.length;
    const label = `${index + 1} / ${totalCount} ${entry.item.name || ""}`;
    const prefix = exp.mode === "sequential" ? `${EXPORT_APPLE_LIMIT_NOTE} ` : "";
    showProgress("正在本机解密", `${prefix}第 ${label}`, 0);
    const enc = await readEncryptedVideo(entry.item.id);
    if (!exportStillCurrent(gen)) return false;
    if (!enc) {
      const missing = entry.item;
      abortPlainExport("cancel", { silent: true });
      offerRemoveMissingEncrypted(missing, "无法开始保存");
      return false;
    }
    const mime = exportContentType(entry.item.name, entry.item.mime);
    const name = exportFileName(entry.item.name, mime);
    const parsedTime = Date.parse(entry.item.createdAt || "");
    entry.tempPlainId = null;
    entry.exportName = name;
    entry.exportMime = mime;
    entry.exportLastModified = Number.isFinite(parsedTime) ? parsedTime : Date.now();
    entry.plainReady = false;
    entry.file = null;
    const plain = await decryptPvidBlob(state.dekKey, enc, {
      mime,
      onProgress: (done, total) => {
        if (!exportStillCurrent(gen)) return;
        showProgress(
          "正在本机解密",
          `${prefix}第 ${label}（${formatBytes(done)} / ${formatBytes(total || entry.item.size || 0)}）`,
          total ? done / total : 0
        );
      },
    });
    if (!exportStillCurrent(gen)) {
      entry.file = null;
      entry.plainReady = false;
      return false;
    }
    entry.file = new File([plain], name, {
      type: mime,
      lastModified: entry.exportLastModified,
    });
    entry.plainReady = true;
    const ready = applyExportAction(entry.session, { type: "decrypt-ok" });
    if (ready.rejected || ready.deleteEncryptedCopy || !exportStillCurrent(gen)) {
      abortPlainExport("decrypt-fail");
      return false;
    }
    entry.session = ready.session;
    exp.index = index;
    if (exp.mode === "sequential") {
      hideProgress();
      showReadyToSaveSheet(gen);
    }
    return true;
  } catch (err) {
    if (!exportStillCurrent(gen)) return false;
    hideProgress();
    const wrong = err?.code === "DECRYPT_FAIL" || err?.code === "BAD_PASSWORD";
    abortPlainExport(wrong ? "wrong-key" : "decrypt-fail");
    return false;
  } finally {
    if (ownBusy) endBusy();
  }
}

function showReadyToSaveSheet(gen) {
  const exp = state.plainExport;
  if (!exp || exp.gen !== gen || !exp.entries?.length) return;
  const sequential = exp.mode === "sequential";
  const current = sequential ? exp.entries[exp.index] : null;
  if (sequential) {
    if (!exportEntryPlainReady(current) || current.session.phase !== "ready") return;
  } else if (exp.entries.some((entry) => !exportEntryPlainReady(entry) || entry.session.phase !== "ready")) {
    return;
  }
  const wrap = document.createElement("div");
  const lead = document.createElement("p");
  const noteItems = sequential ? [current?.item] : exp.entries.map((entry) => entry.item);
  const panelNote = exportSavePanelNote(noteItems);
  const allLarge = noteItems.every((item) => (Number(item?.size) || 0) > EXPORT_SHARE_MAX_BYTES);
  if (sequential) {
    lead.textContent = allLarge
      ? `${EXPORT_APPLE_LIMIT_NOTE}第 ${exp.index + 1} / ${exp.entries.length}：「${exportEntryDisplayName(current)}」已解密。请点「保存到系统…」。`
      : `${EXPORT_APPLE_LIMIT_NOTE}第 ${exp.index + 1} / ${exp.entries.length}：「${exportEntryDisplayName(current)}」已解密。请点「保存到系统…」。面板打开后只移除这一个。`;
  } else if (exp.entries.length === 1) {
    lead.textContent = `「${exportEntryDisplayName(exp.entries[0])}」已在本机解密。请点一次「保存到系统…」。这是原视频。网页应用不能直接写回相册。`;
  } else {
    lead.textContent = `这 ${exp.entries.length} 个视频已在本机解密。请点一次「保存到系统…」，它们会一起出现在同一次系统分享里。`;
  }
  const warn = document.createElement("p");
  warn.className = "alert alert-danger";
  warn.textContent = `${PLAIN_EXPORT_WARNING}${panelNote}`;
  wrap.append(lead, warn);
  openSheet({
    title: "请点保存",
    body: wrap,
    onDismiss: () => {
      if (state.plainExport?.gen === gen && !state.exportShareActive) abortPlainExport("cancel");
    },
    actions: [
      {
        label: "保存到系统…",
        className: "btn-primary",
        keepOpen: true,
        onClick: () => handoffPlainExport(gen),
      },
      {
        label: exp?.mode === "sequential" ? "停止，保留其余" : "取消",
        className: "btn-ghost",
        onClick: () => abortPlainExport("cancel"),
      },
    ],
  });
}

function triggerPlainDownload(exp, file, downloadName) {
  const url = URL.createObjectURL(file);
  exp.url = url;
  exp.downloadTriggered = true;
  const link = document.createElement("a");
  link.href = url;
  link.download = downloadName || file.name || "export.bin";
  link.rel = "noopener";
  link.className = "export-download-link";
  document.body.append(link);
  link.click();
  link.remove();
}

function exportEntriesAreLarge(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return false;
  return list.every((entry) => (Number(entry?.item?.size) || 0) > EXPORT_SHARE_MAX_BYTES);
}

/* ==== on-demand large export stream (injected) ==== */

function exportHiddenMs() {
  const sess = state.exportStream;
  if (!sess || sess.hiddenSince == null) return 0;
  return Date.now() - sess.hiddenSince + (Number(sess.hiddenTotalMs) || 0);
}

function isLargeExportItem(item) {
  return (Number(item?.size) || 0) > EXPORT_SHARE_MAX_BYTES;
}

function allLargeExportItems(items) {
  const list = Array.isArray(items) ? items : [];
  return list.length > 0 && list.every(isLargeExportItem);
}

async function tryExportWakeLock() {
  try {
    if (!("wakeLock" in navigator) || !navigator.wakeLock?.request) return false;
    state.exportWakeLock = await navigator.wakeLock.request("screen");
    state.exportWakeLock.addEventListener?.("release", () => {
      if (state.exportWakeLock) state.exportWakeLock = null;
    });
    return true;
  } catch {
    state.exportWakeLock = null;
    return false;
  }
}

async function releaseExportWakeLock() {
  try {
    await state.exportWakeLock?.release?.();
  } catch {
    /* 忽略 */
  }
  state.exportWakeLock = null;
}

function clearExportStreamTimers() {
  if (state.exportStreamTimers?.stall) clearInterval(state.exportStreamTimers.stall);
  if (state.exportStreamTimers?.hardCap) clearTimeout(state.exportStreamTimers.hardCap);
  if (state.exportStreamTimers?.start) clearTimeout(state.exportStreamTimers.start);
  state.exportStreamTimers = null;
}

function releaseExportStreamTransport() {
  clearExportStreamTimers();
  releaseExportWakeLock();
  // 旧版用隐藏 iframe 承接下载；现改为顶层 a[download][_blank]，不再保留 frame。
  const frame = state.exportStreamFrame;
  state.exportStreamFrame = null;
  if (frame) {
    try {
      frame.remove();
    } catch {
      /* 忽略 */
    }
  }
}

function releaseDownloadUrls(urls) {
  for (const url of urls || []) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* 忽略 */
    }
  }
}

/**
 * 超过 4GiB 的下载地址在主屏幕应用的 scope 里。
 * 在当前窗口打开它会把 gitbb 这一个页面换掉，内存里的密钥跟着没了，
 * 再进来就是锁屏。下载改在隐藏框架里发起，顶层页面留在原地。
 * 不用 target=_blank：同站链接在主屏幕里仍会占住当前窗口。
 */
function ensureExportDownloadFrame() {
  const existing = state.exportStreamFrame;
  if (existing?.isConnected) return existing;
  const frame = document.createElement("iframe");
  frame.name = "gitbb-export-frame";
  frame.title = "";
  frame.setAttribute("aria-hidden", "true");
  // 不用 hidden / display:none，否则有的浏览器不会去拉这个地址。
  frame.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;border:0;pointer-events:none";
  document.body.append(frame);
  state.exportStreamFrame = frame;
  return frame;
}

/**
 * 大文件不走 Web Share。
 * iPhone 对超过 32MB 的 video/* 调用 navigator.share 会把明文拷进内存并杀掉页面，
 * 或者打开视频预览，把「在百度网盘打开」放在「存储到文件」前面。
 * 明文已经在 OPFS 上。slice 只改类型，不复制字节。点击必须同步，所以 File 在解密结束时已经取好。
 * 不超过 4GiB 的用 Blob URL 下载，不打开新窗口。
 */
async function confirmLargeExportShare() {
  const sess = state.exportStream;
  if (!sess || sess.state !== "ready") return;
  if (sess.streamDownload) {
    if (!navigator.serviceWorker?.controller) {
      toast(exportFailText("no-controller"));
      return;
    }
    // 不把下载地址设成框架的 src，避免 WebKit 把整段明文当成文档留在本站数据里。
    // 用 download + 框架名：顶层页面不被换掉。iPhone 仍会把它当成框架导航，服务线程要按附件返回视频，否则系统会把当前网页存成 HTML。
    const href = exportDownloadPath(sess.sid, sess.token, sess.fileName);
    const frame = ensureExportDownloadFrame();
    const link = document.createElement("a");
    link.href = href;
    link.download = sess.fileName || "export.bin";
    link.target = frame.name;
    document.body.append(link);
    try {
      link.click();
    } catch {
      link.remove();
      toast("系统没能开始保存。加密副本仍留在库里。");
      return;
    }
link.remove();
  sess.userSaveRequested = true;
  state.handoffDismissed = false;
    const sid = sess.sid;
    applyExportStreamEvent({ type: "start", at: Date.now() });
    if (!state.exportStreamTimers) state.exportStreamTimers = { start: null, stall: null, hardCap: null };
    if (state.exportStreamTimers.start) clearTimeout(state.exportStreamTimers.start);
    state.exportStreamTimers.start = setTimeout(() => {
      if (!state.exportStream || state.exportStream.sid !== sid) return;
      if (state.exportStream.downloadStarted || state.exportStream.state !== "starting") return;
      applyExportStreamEvent({ type: "fail", failReason: "start-timeout", at: Date.now() });
      state.exportStream.sheetHidden = false;
      renderExportStreamSheet();
    }, EXPORT_START_TIMEOUT_MS);
    if (state.exportStream && state.exportStream.sid === sid) renderExportStreamSheet();
    return;
  }
  if (!sess.plainFile) return;
  if (shouldShareExportFiles([sess.plainFile])) {
    toast("这个文件没有按大文件保存，请重试");
    return;
  }
  const name = sess.fileName || "export.bin";
  const typed = sess.plainFile.slice(0, sess.plainFile.size, exportLargeDownloadMime());
  const url = URL.createObjectURL(typed);
  if (!sess.downloadUrls) sess.downloadUrls = [];
  sess.downloadUrls.push(url);
  sess.downloadUrl = url;
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  link.className = "export-download-link";
  document.body.append(link);
  try {
    link.click();
  } catch {
    link.remove();
    URL.revokeObjectURL(url);
    sess.downloadUrls = (sess.downloadUrls || []).filter((item) => item !== url);
    if (sess.downloadUrl === url) {
      sess.downloadUrl = sess.downloadUrls.length ? sess.downloadUrls[sess.downloadUrls.length - 1] : null;
    }
    toast("系统没能开始保存。加密副本仍留在库里。");
    return;
  }
  link.remove();
  sess.downloadStarted = true;
  state.handoffDismissed = false;
  bumpActivity();
  // 32MB 到 256MB：点击后仍删除。明文暂存留着等系统拷完；点保存之前的取消不会走到这里。
  // 超过 256MB、不到 4GiB：blob 下载没有「系统已收完整份」的回调。点击不算交出，加密副本留在库里。
  if (
    largeExportDelivery(sess.plainSize) !== "opfs-blob" &&
    !sess.libraryRemoved &&
    !sess.libraryRemoveStarted
  ) {
    await removeTransferredLargeExport(sess, { keepPlain: true, userSave: true });
  }
  const urls = [...(sess.downloadUrls || [])];
  const keepMs = largePlainKeepMs(sess.plainSize);
  if (hasMoreExportBatch()) {
    const tempId = sess.tempPlainId;
    const dropStagedPlain = largeExportDelivery(sess.plainSize) === "opfs-blob";
    sess.tempPlainId = null;
    endExportStreamSession("done");
    setTimeout(() => {
      releaseDownloadUrls(urls);
      // 超过 256MB、不到 4GiB 的明文在 OPFS。和点「确定」离开一样，等系统读完再删。不删库里的加密副本。
      if (dropStagedPlain && tempId) deleteExportPlain(tempId).catch(() => {});
    }, keepMs);
    await continueLargeExportBatch();
    return;
  }
  if (state.exportStream && state.exportStream.sid === sess.sid) renderExportStreamSheet();
}

function closeLargePlainDownload() {
  const sess = state.exportStream;
  if (!sess) return;
  const urls = [...(sess.downloadUrls || [])];
  const tempId = sess.tempPlainId;
  const keepMs = largePlainKeepMs(sess.plainSize);
  sess.tempPlainId = null;
  sess.plainFile = null;
  sess.downloadUrl = null;
  sess.downloadUrls = [];
  endExportStreamSession("done");
  setTimeout(() => {
    releaseDownloadUrls(urls);
    if (tempId) deleteExportPlain(tempId).catch(() => {});
  }, keepMs);
  continueLargeExportBatch();
}

/** 从系统分享或系统保存回到本页时，给出「确定」离开，不再停在没有确定的面板上。 */
function handoffEscapeFlags(sess = state.exportStream) {
  return {
    shareActive: Boolean(state.exportShareActive && state.plainExport),
    downloadStarted: Boolean(sess?.downloadStarted),
    userSaveRequested: Boolean(sess?.userSaveRequested),
    streamState: sess?.state || "",
  };
}

function leaveHandoffScreen() {
  // 只关面板并回到资料库。不拆下载框架，不结束服务线程会话，现在也不撤销明文地址。
  // 超过 256MB 的下载仍由原来的结束消息在读完后清理。
  // 32MB 到 256MB 的明文地址按原来的保留时间再撤销，点确定的这一下不撤。
  state.handoffDismissed = true;
  const sess = state.exportStream;
  if (sess && !isExportStreamTerminal(sess.state)) {
    sess.sheetHidden = true;
    if (sess.downloadStarted && !sess.streamDownload) {
      const urls = [...(sess.downloadUrls || [])];
      const tempId = sess.tempPlainId;
      const keepMs = largePlainKeepMs(sess.plainSize);
      sess.tempPlainId = null;
      sess.downloadUrls = [];
      state.exportStream = null;
      setTimeout(() => {
        releaseDownloadUrls(urls);
        if (tempId) deleteExportPlain(tempId).catch(() => {});
      }, keepMs);
    }
  }
  closeOverlay();
  if (state.unlocked) showView("view-library");
}

function openHandoffEscapeSheet() {
  if (state.handoffDismissed) return;
  const wrap = document.createElement("div");
  const lead = document.createElement("p");
  lead.textContent = "点「确定」关闭本面板并回到资料库。";
  wrap.append(lead);
  openSheet({
    title: "已交给系统",
    body: wrap,
    persist: false,
    onDismiss: () => leaveHandoffScreen(),
    actions: [
      {
        label: "确定",
        className: "btn-primary",
        onClick: () => leaveHandoffScreen(),
      },
    ],
  });
}

/** 从系统预览/后台回到前台时，把完成态面板再亮出来，避免只能划掉后台。 */
function restoreExportStreamSheetIfNeeded() {
  if (!document.hidden && state.exportShareActive && state.plainExport && !state.handoffDismissed) {
    openHandoffEscapeSheet();
    return;
  }
  const sess = state.exportStream;
  if (!sess || state.handoffDismissed) return;
  const escape = shouldOfferHandoffEscape(handoffEscapeFlags(sess));
  if (!escape && !isExportStreamTerminal(sess.state) && sess.state !== "stalled" && sess.state !== "ready") return;
  sess.sheetHidden = false;
  renderExportStreamSheet();
}

function endExportStreamSession(reason) {
  const tempId = state.exportStream?.tempPlainId || null;
  if (state.exportStream) state.exportStream.tempPlainId = null;
  releaseExportStreamTransport();
  if (state.exportStream) {
    state.exportStream = null;
  }
  // 调用方若还要把明文留一会儿给系统读，会先把 tempPlainId 清空再结束会话。
  if (tempId) deleteExportPlain(tempId).catch(() => {});
  if (reason) bumpActivity();
  void maybeShowAppUpdate();
}

function applyExportStreamEvent(event) {
  if (!state.exportStream) return null;
  state.exportStream = reduceExportStream(state.exportStream, event);
  return state.exportStream;
}

function renderExportStreamSheet() {
  const sess = state.exportStream;
  if (!sess) return;
  if (sess.sheetHidden && !isExportStreamTerminal(sess.state)) return;
  const wakeLockOk = Boolean(state.exportWakeLock);
  const view = exportStreamStatusLines(sess, { wakeLockOk });
  const wrap = document.createElement("div");
  wrap.className = "export-stream-sheet";
  for (const line of view.lines) {
    const p = document.createElement("p");
    p.textContent = line;
    wrap.append(p);
  }
  if (!isExportStreamTerminal(sess.state) && Number(sess.plainSize) > 0) {
    const barWrap = document.createElement("div");
    barWrap.className = "export-stream-progress";
    const bar = document.createElement("div");
    bar.className = "export-stream-progress-bar";
    const pct = Math.max(0, Math.min(100, Math.round((view.progressRatio || 0) * 100)));
    bar.style.width = `${pct}%`;
    barWrap.append(bar);
    wrap.append(barWrap);
  }
  const escape = shouldOfferHandoffEscape(handoffEscapeFlags(sess));
  const actions = [];
  if (escape) {
    actions.push({
      label: "确定",
      className: "btn-primary",
      onClick: () => leaveHandoffScreen(),
    });
  }
  if (sess.state === "ready") {
    actions.push({
      label: "保存到文件",
      className: "btn-primary",
      keepOpen: true,
      onClick: () => confirmLargeExportShare(),
    });
    if (sess.downloadStarted && !escape) {
      actions.push({
        label: "完成",
        className: "btn-ghost",
        onClick: () => closeLargePlainDownload(),
      });
    } else if (!sess.downloadStarted) {
      actions.push({
        label: "取消",
        className: "btn-ghost",
        onClick: () => cancelExportStream("user-cancel"),
      });
    }
  } else if (sess.state === "stalled") {
    actions.push({
      label: "重试",
      className: "btn-primary",
      keepOpen: true,
      onClick: () => retryExportStream(),
    });
    actions.push({
      label: "取消",
      className: "btn-ghost",
      onClick: () => cancelExportStream("user-cancel"),
    });
  } else if (sess.state === "interrupted" || (sess.state === "failed" && sess.failReason !== "lock" && sess.failReason !== "no-controller")) {
    actions.push({
      label: "重新保存",
      className: "btn-primary",
      keepOpen: true,
      onClick: () => retryExportStream(),
    });
    actions.push({
      label: "关闭",
      className: "btn-ghost",
      onClick: () => endExportStreamSession("close"),
    });
  } else if (isExportStreamTerminal(sess.state)) {
    actions.push({
      label: "确定",
      className: "btn-primary",
      onClick: async () => {
        const wasTransferred = sess.state === "transferred" && sess.saveConfirmed;
        endExportStreamSession("done");
        if (wasTransferred) await continueLargeExportBatch();
      },
    });
  } else {
    actions.push({
      label: "取消保存",
      className: "btn-ghost",
      onClick: () => cancelExportStream("user-cancel"),
    });
  }
  openSheet({
    title: view.title,
    body: wrap,
    persist: !escape && !isExportStreamTerminal(sess.state) && sess.state !== "stalled",
    // 完成态点遮罩可关掉面板回到资料库；删库已在分享成功后自动完成，遮罩不删库。
    // 已经交给系统后再回到本页，点遮罩或「确定」都能离开，不再把人留在这个面板。
    onDismiss: isExportStreamTerminal(sess.state)
      ? () => {
          if (state.exportStream && state.exportStream.sid === sess.sid) {
            endExportStreamSession("dismiss");
          }
        }
      : escape
        ? () => leaveHandoffScreen()
        : null,
    actions,
  });
}

async function cancelExportStream(reason = "user-cancel") {
  const sess = state.exportStream;
  if (!sess) return;
  try {
    sess.abortController?.abort?.();
  } catch {
    /* 忽略 */
  }
  try {
    navigator.serviceWorker?.controller?.postMessage({
      type: MSG_EXPORT_ABORT,
      sid: sess.sid,
      token: sess.token,
    });
  } catch {
    /* 忽略 */
  }
  const urls = [...(sess.downloadUrls || [])];
  const tempId = sess.tempPlainId;
  const keepMs = sess.downloadStarted ? largePlainKeepMs(sess.plainSize) : 0;
  sess.tempPlainId = null;
  sess.plainFile = null;
  sess.downloadUrl = null;
  sess.downloadUrls = [];
  const releasePlain = () => {
    releaseDownloadUrls(urls);
    if (tempId) deleteExportPlain(tempId).catch(() => {});
  };
  if (keepMs > 0) setTimeout(releasePlain, keepMs);
  else releasePlain();
  applyExportStreamEvent({
    type: reason === "lock" ? "lock" : "cancel",
    failReason: reason,
    at: Date.now(),
  });
  renderExportStreamSheet();
  endExportStreamSession(reason);
}

async function retryExportStream() {
  const sess = state.exportStream;
  if (!sess?.item) return;
  const item = sess.item;
  try {
    sess.abortController?.abort?.();
  } catch {
    /* 忽略 */
  }
  const tempId = sess.tempPlainId;
  applyExportStreamEvent({ type: "retry", at: Date.now() });
  if (tempId) {
    sess.tempPlainId = null;
    deleteExportPlain(tempId).catch(() => {});
  }
  endExportStreamSession(null);
  await startLargeExportStream(item);
}

async function readPlainWindow(session, start, endExclusive) {
  if (!session?.blob || !state.dekKey) {
    throw Object.assign(new Error("NO_SESSION"), { code: "NO_SESSION" });
  }
  if (!state.unlocked) {
    throw Object.assign(new Error("LOCKED"), { code: "LOCKED" });
  }
  const from = Math.max(0, Number(start) || 0);
  const to = Math.max(from, Number(endExclusive) || 0);
  const result = await decryptPvidRange(state.dekKey, session.blob, from, to, {
    header: session.header || null,
  });
  session.header = result.header;
  if (session.item?.synthetic) {
    const expected = syntheticPlainBytes(from, to - from, result.header.chunkSize || CHUNK_SIZE);
    for (let i = 0; i < expected.length; i += 1) {
      if (result.bytes[i] !== expected[i]) {
        throw Object.assign(new Error("解密校验失败"), { code: "DECRYPT_FAIL" });
      }
    }
  }
  return result;
}

function onExportOpenMessage(event) {
  const data = event.data;
  if (!data || data.type !== MSG_EXPORT_OPEN) return;
  const port = event.ports?.[0];
  if (!port) return;
  try {
    const sess = state.exportStream;
    if (!sess || sess.sid !== data.sid || sess.token !== data.token) {
      port.postMessage({ error: true, status: 403 });
      return;
    }
    port.postMessage({
      ok: true,
      fileName: sess.fileName,
      mime: sess.mime,
      plainSize: sess.plainSize,
      encSize: sess.encSize,
      chunkSize: sess.chunkSize,
    });
  } catch {
    try {
      port.postMessage({ error: true, status: 500 });
    } catch {
      /* 忽略 */
    }
  }
}

function onExportRangeMessage(event) {
  const data = event.data;
  if (!data || data.type !== MSG_EXPORT_RANGE) return;
  const port = event.ports?.[0];
  if (!port) return;
  const sess = state.exportStream;
  if (!sess || sess.sid !== data.sid || sess.token !== data.token) {
    port.postMessage({ error: true, status: 403, code: "NO_SESSION" });
    return;
  }
  const run = async () => {
    try {
      if (!state.unlocked || !state.dekKey) {
        port.postMessage({ error: true, status: 403, code: "LOCKED" });
        return;
      }
      const start = Number(data.start) || 0;
      const endExclusive = Number(data.endExclusive) || 0;
      if (!(endExclusive > start) || start < 0 || endExclusive > sess.plainSize) {
        port.postMessage({ error: true, status: 400, code: "RANGE_INVALID" });
        return;
      }
      const result = await readPlainWindow(sess, start, endExclusive);
      const bytes = result.bytes;
      port.postMessage({ ok: true, start, end: endExclusive, bytes }, [bytes.buffer]);
    } catch (err) {
      const code =
        err?.code === "LOCKED"
          ? "LOCKED"
          : err?.code === "DECRYPT_FAIL"
            ? "DECRYPT_FAIL"
            : err?.code === "BAD_PVID"
              ? "BAD_PVID"
              : "IO";
      port.postMessage({ error: true, status: 500, code });
    }
  };
  run();
}

function noteExportRequest(sess, requestId) {
  const next = takeExportRequest(sess?.exportRequestId, requestId);
  if (!next.accept) return false;
  if (sess) sess.exportRequestId = next.id;
  return true;
}

function onExportProgressMessage(event) {
  const data = event.data;
  if (!data || data.type !== MSG_EXPORT_PROGRESS) return;
  const sess = state.exportStream;
  if (!sess || sess.sid !== data.sid || sess.token !== data.token) return;
  if (!noteExportRequest(sess, data.requestId)) return;
  clearExportHandoffWait(sess);
  const at = Number(data.at) || Date.now();
  const sent = Number(data.sent) || 0;
  if (!state.exportRateMeter) state.exportRateMeter = createRateMeter();
  const meter = state.exportRateMeter.update(sent, at);
  const etaSec = state.exportRateMeter.etaSec(Math.max(0, (Number(data.total) || sess.plainSize) - sent));
  applyExportStreamEvent({
    type: "progress",
    sent,
    at,
    rateBps: meter.rateBps,
    etaSec,
  });
  // 进度前进时清掉可能残留的闲置计时，避免「到 100% 前后」误锁回密码页。
  armIdleTimer();
  if (!sess.sheetHidden) renderExportStreamSheet();
}

async function removeTransferredLargeExport(sess = state.exportStream, options = {}) {
  // 系统分享成功（saveConfirmed / share-resolved），或用户点保存后下载已触发，才删当前这一条。
  // 取消、解密失败、分享或下载没能开始，都不进这里。
  const keepPlain = options.keepPlain === true;
  const userSave = options.userSave === true;
  if (!sess || sess.libraryRemoved || sess.libraryRemoveStarted) return;
  if (!sess.saveConfirmed && !userSave) return;
  const streamDownload = options.streamDownload === true;
  const outcome = streamDownload
    ? options.outcome || "complete"
    : userSave
      ? "download-triggered"
      : "share-resolved";
  if (
    !shouldDeleteEncryptedCopyAfterHandoff({
      largeDownload: true,
      outcome,
      userSave: userSave || Boolean(sess.saveConfirmed),
      streamDownload,
    })
  ) {
    return;
  }
  sess.libraryRemoveStarted = true;
  const item =
    (sess.item && sess.item.id ? sess.item : null) ||
    state.catalog.videos.find((video) => video.id === sess.videoId) ||
    null;
  if (!item?.id) {
    sess.libraryRemoveFailed = true;
    return;
  }
  const ok = await performDelete(item, "export-large");
  if (state.exportStream && state.exportStream.sid === sess.sid) {
    state.exportStream.libraryRemoved = Boolean(ok);
    state.exportStream.libraryRemoveFailed = !ok;
    if (!ok) state.exportStream.libraryRemoveStarted = false;
  } else if (!ok) {
    sess.libraryRemoveStarted = false;
    sess.libraryRemoveFailed = true;
  }
  if (keepPlain) return;
  const tempId = sess.tempPlainId;
  sess.tempPlainId = null;
  if (tempId) {
    deleteExportPlain(tempId).catch(() => {});
  }
}

function clearExportHandoffWait(sess) {
  if (!sess) return;
  sess.failStamp = (Number(sess.failStamp) || 0) + 1;
  if (sess.failTimer) {
    clearTimeout(sess.failTimer);
    sess.failTimer = null;
  }
}

function acceptExportHandoff(sess) {
  const sent = Math.max(Number(sess.sentBytes) || 0, Number(sess.plainSize) || 0);
  sess.saveConfirmed = true;
  clearExportHandoffWait(sess);
  applyExportStreamEvent({ type: "end", outcome: "complete", sent, at: Date.now() });
  const finished = state.exportStream;
  if (!finished || finished.sid !== sess.sid) return;
  removeTransferredLargeExport(finished, {
    streamDownload: true,
    userSave: true,
    outcome: "complete",
  }).then(() => {
    if (!state.exportStream || state.exportStream.sid !== finished.sid) return;
    if (hasMoreExportBatch()) {
      void continueLargeExportBatch();
      return;
    }
    state.exportStream.sheetHidden = false;
    renderExportStreamSheet();
  });
}

function noteExportHandoffFailure(sess, outcome) {
  const sid = sess.sid;
  const stamp = (sess.failStamp = (Number(sess.failStamp) || 0) + 1);
  if (sess.failTimer) clearTimeout(sess.failTimer);
  sess.failTimer = setTimeout(() => {
    const cur = state.exportStream;
    if (!cur || cur.sid !== sid || cur.failStamp !== stamp || cur.saveConfirmed) return;
    if (cur.state === "transferred") return;
    const sent = Number(cur.sentBytes) || 0;
    if (cur.userSaveRequested && cur.downloadStarted && cur.plainSize > 0 && sent >= cur.plainSize) {
      acceptExportHandoff(cur);
      return;
    }
    applyExportStreamEvent({
      type: "end",
      outcome: outcome === "cancelled" ? "cancelled" : "error",
      failReason: outcome === "cancelled" ? "download-cancelled" : "sw-gone",
      sent,
      at: Date.now(),
    });
    if (state.exportStream && state.exportStream.sid === sid) {
      state.exportStream.sheetHidden = false;
      renderExportStreamSheet();
    }
  }, EXPORT_HANDOFF_GRACE_MS);
}

function onExportEndMessage(event) {
  const data = event.data;
  if (!data || data.type !== MSG_EXPORT_END) return;
  const sess = state.exportStream;
  if (!sess || sess.sid !== data.sid || sess.token !== data.token) return;
  if (!noteExportRequest(sess, data.requestId)) return;
  const outcome = data.outcome || "complete";
  const reported = data.sent != null ? Number(data.sent) || 0 : Number(sess.sentBytes) || 0;
  const full = outcome === "complete" && exportDownloadCoversFile(sess.plainSize, reported);
  // 短 Range 只交回那一段。不要把它当成整份传完，也不要因此删库或显示失败。
  if (outcome === "partial" || (outcome === "complete" && !full)) {
    clearExportHandoffWait(sess);
    applyExportStreamEvent({ type: "progress", sent: reported, at: Date.now() });
    if (state.exportStream?.sid === sess.sid && !state.exportStream.sheetHidden) renderExportStreamSheet();
    return;
  }
  if (
    (outcome === "cancelled" || outcome === "error") &&
    sess.streamDownload &&
    sess.userSaveRequested &&
    !sess.saveConfirmed
  ) {
    if (data.sent != null) sess.sentBytes = Math.max(Number(sess.sentBytes) || 0, Number(data.sent) || 0);
    noteExportHandoffFailure(sess, outcome);
    return;
  }
  clearExportHandoffWait(sess);
  applyExportStreamEvent({
    type: "end",
    outcome,
    sent: data.sent,
    failReason: data.outcome === "error" ? "sw-gone" : data.outcome === "cancelled" ? "download-cancelled" : null,
    at: Date.now(),
  });
  const finished = state.exportStream;
  const advanceAfter = Boolean(
    finished?.streamDownload && finished.userSaveRequested && full && hasMoreExportBatch()
  );
  if (finished?.streamDownload && finished.userSaveRequested && full) {
    finished.saveConfirmed = true;
    removeTransferredLargeExport(finished, {
      streamDownload: true,
      userSave: true,
      outcome: "complete",
    }).then(() => {
      if (!state.exportStream || state.exportStream.sid !== finished.sid) return;
      if (advanceAfter && hasMoreExportBatch()) {
        void continueLargeExportBatch();
        return;
      }
      state.exportStream.sheetHidden = false;
      renderExportStreamSheet();
    });
  }
  if (advanceAfter) return;
  if (state.exportStream) state.exportStream.sheetHidden = false;
  if (isExportStreamTerminal(state.exportStream?.state)) {
    releaseExportStreamTransport();
    // 传输结束后恢复正常闲置锁定（方案：完成后空闲 10 分钟应可锁定）。
    bumpActivity();
  }
  renderExportStreamSheet();
  // 超过 4GiB 的下载在 complete 且用户已点保存之后才删库；取消或没开始都不删。
}

function onExportDownloadStarted(event) {
  const data = event.data;
  if (!data || data.type !== MSG_EXPORT_STARTED) return;
  const sess = state.exportStream;
  if (!sess) return;
  if (data.sid && sess.sid !== data.sid) return;
  if (data.token && sess.token !== data.token) return;
  if (!noteExportRequest(sess, data.requestId)) return;
  clearExportHandoffWait(sess);
  if (state.exportStreamTimers?.start) {
    clearTimeout(state.exportStreamTimers.start);
    state.exportStreamTimers.start = null;
  }
  sess.downloadStarted = true;
  applyExportStreamEvent({ type: "started", at: Number(data.at) || Date.now() });
  if (state.exportStream && state.exportStream.sid === sess.sid) {
    state.exportStream.downloadStarted = true;
  }
  if (!sess.sheetHidden) renderExportStreamSheet();
}

async function preflightLargeExport(item) {
  if (!(await hasOPFS())) return "no-opfs";
  const enc = await readEncryptedVideo(item.id);
  if (!enc) return "enc-missing";
  let header;
  try {
    const headerBuf = new Uint8Array(await enc.slice(0, 18).arrayBuffer());
    header = parsePvidHeader(headerBuf);
  } catch {
    return "bad-pvid";
  }
  if (!(header.originalSize > 0)) return "bad-pvid";
  if (state.exportStream && !isExportStreamTerminal(state.exportStream.state)) {
    return "start-timeout";
  }
  return { enc, header };
}

async function startLargeExportStream(item) {
  state.handoffDismissed = false;
  if (!item?.id || !state.unlocked || !state.dekKey) {
    toast("应用已锁定，未开始保存");
    return;
  }
  if (state.plainExport) abortPlainExport("cancel", { silent: true });
  if (state.currentView === "view-player") {
    try {
      stopPlayback();
    } catch {
      /* 忽略 */
    }
  }
  beginBusy();
  let pre;
  try {
    pre = await preflightLargeExport(item);
  } finally {
    endBusy();
  }
  if (typeof pre === "string") {
    if (pre === "enc-missing") {
      state.exportBatch = null;
      offerRemoveMissingEncrypted(item, "无法开始保存");
      return;
    }
    openSheet({
      title: "无法开始保存",
      body: exportFailText(pre),
      actions: [{ label: "确定", className: "btn-primary" }],
    });
    return;
  }
  const { enc, header } = pre;
  const nameMime = exportContentType(item.name, item.mime);
  const fileName = exportFileName(item.name, nameMime);
  // 分享用真实 MIME；不再走 SW 直出 octet-stream / Quick Look。
  const mime = nameMime;
  const sid = randomToken16();
  const token = randomToken16();
  const tempId = randomId();
  const abortController = typeof AbortController === "function" ? new AbortController() : null;
  const wakeLockOk = await tryExportWakeLock();
  state.exportRateMeter = createRateMeter();
  state.exportStream = {
    sid,
    token,
    videoId: item.id,
    item,
    fileName,
    mime,
    plainSize: header.originalSize,
    encSize: enc.size,
    chunkSize: header.chunkSize,
    blob: enc,
    header,
    tempPlainId: tempId,
    abortController,
    saveConfirmed: false,
    state: "preflight",
    failReason: null,
    startedAt: null,
    firstByteAt: null,
    lastProgressAt: null,
    sentBytes: 0,
    rateBps: null,
    etaSec: null,
    hiddenSince: null,
    hiddenTotalMs: 0,
    attempt: 1,
    swStartedAt: null,
    sheetHidden: false,
  };
  applyExportStreamEvent({ type: "start", at: Date.now() });
  armIdleTimer();
  renderExportStreamSheet();
  if (!wakeLockOk) {
    /* 文案由 exportStreamStatusLines 处理 */
  }

  clearExportStreamTimers();
  state.exportStreamTimers = {
    start: null,
    stall: setInterval(() => {
      if (!state.exportStream || state.exportStream.sid !== sid) return;
      if (document.hidden) return;
      applyExportStreamEvent({ type: "stall-check", at: Date.now() });
      if (state.exportStream.state === "stalled" && !state.exportStream.sheetHidden) {
        renderExportStreamSheet();
      }
    }, 5000),
    hardCap: setTimeout(() => {
      if (!state.exportStream || state.exportStream.sid !== sid) return;
      cancelExportStream("sw-gone");
    }, EXPORT_SESSION_HARD_CAP_MS),
  };

  // 按文件头里的原始大小分档，不用资料库里的 size。
  // 不超过 256MB：整段解密后用本机链接保存。
  // 超过 256MB、不到 4GiB：明文按块写入 OPFS，再用和上面相同的顶层 blob 链接，不用隐藏下载页。
  // 超过 4GiB：服务线程。iPhone 会先发短 Range，只回那一段，整份到齐才算传完。
  const delivery = largeExportDelivery(header.originalSize);
  if (delivery === "memory-blob") {
    beginBusy();
    try {
      showProgress("正在本机解密", fileName, 0);
      const plain = await decryptPvidBlob(state.dekKey, enc, {
        mime: exportLargeDownloadMime(),
        onProgress: (done, total) => {
          if (!state.exportStream || state.exportStream.sid !== sid) return;
          showProgress("正在本机解密", `${fileName}（${formatBytes(done)} / ${formatBytes(total || header.originalSize)}）`, total ? done / total : 0);
        },
      });
      if (!state.exportStream || state.exportStream.sid !== sid) return;
      state.exportStream.plainFile = new File([plain], fileName, {
        type: exportLargeDownloadMime(),
        lastModified: Date.now(),
      });
      state.exportStream.streamDownload = false;
      applyExportStreamEvent({ type: "ready", sent: header.originalSize, at: Date.now() });
      if (state.exportStream && state.exportStream.sid === sid) {
        state.exportStream.sheetHidden = false;
        state.exportStream.downloadStarted = false;
        renderExportStreamSheet();
      }
    } catch {
      if (state.exportStream && state.exportStream.sid === sid) {
        applyExportStreamEvent({ type: "fail", failReason: "decrypt-fail", at: Date.now() });
        state.exportStream.sheetHidden = false;
        renderExportStreamSheet();
      }
    } finally {
      hideProgress();
      endBusy();
    }
    return;
  }
  if (delivery === "opfs-blob") {
    // 整份明文只落在导出暂存里。点保存之前、解密失败、或字节没写全，都不删库里的加密副本。
    const dropStagedPlain = () => {
      if (state.exportStream?.sid === sid) state.exportStream.tempPlainId = null;
      deleteExportPlain(tempId).catch(() => {});
    };
    let lastPaint = 0;
    try {
      await writeExportPlain(
        tempId,
        async (writable) => {
          await decryptPvidToWritable(state.dekKey, enc, writable, {
            signal: abortController?.signal,
            onProgress: (done, total) => {
              if (!state.exportStream || state.exportStream.sid !== sid) return;
              const at = Date.now();
              if (!state.exportRateMeter) state.exportRateMeter = createRateMeter();
              const meter = state.exportRateMeter.update(done, at);
              const etaSec = state.exportRateMeter.etaSec(Math.max(0, (total || header.originalSize) - done));
              applyExportStreamEvent({
                type: "progress",
                sent: done,
                at,
                rateBps: meter.rateBps,
                etaSec,
              });
              armIdleTimer();
              if (done < (total || header.originalSize) && at - lastPaint < EXPORT_PROGRESS_INTERVAL_MS) return;
              lastPaint = at;
              if (state.exportStream?.sid === sid && !state.exportStream.sheetHidden) renderExportStreamSheet();
            },
          });
        },
        { fileName, mime: exportLargeDownloadMime(), expectedBytes: header.originalSize }
      );
      if (!state.exportStream || state.exportStream.sid !== sid || abortController?.signal?.aborted) {
        dropStagedPlain();
        return;
      }
      // getFile() 是磁盘文件。不要 new File 再包一层，否则整份明文会进内存。
      const plainFile = await readExportPlain(tempId, { fileName });
      if (!state.exportStream || state.exportStream.sid !== sid) {
        dropStagedPlain();
        return;
      }
      if (!plainFile || plainFile.size !== header.originalSize) {
        dropStagedPlain();
        applyExportStreamEvent({ type: "fail", failReason: "no-opfs", at: Date.now() });
        state.exportStream.sheetHidden = false;
        releaseExportStreamTransport();
        renderExportStreamSheet();
        return;
      }
      state.exportStream.plainFile = plainFile;
      state.exportStream.streamDownload = false;
      state.exportStream.downloadStarted = false;
      state.exportStream.downloadUrls = [];
      applyExportStreamEvent({ type: "ready", sent: header.originalSize, at: Date.now() });
      if (state.exportStream && state.exportStream.sid === sid) {
        state.exportStream.sheetHidden = false;
        renderExportStreamSheet();
      }
    } catch (err) {
      if (!state.exportStream || state.exportStream.sid !== sid) {
        dropStagedPlain();
        return;
      }
      dropStagedPlain();
      if (err?.name === "AbortError" || err?.code === "ABORTED" || abortController?.signal?.aborted) return;
      const code =
        err?.code === "QUOTA"
          ? "disk-full"
          : err?.code === "NO_OPFS" || err?.code === "TOO_LARGE_FOR_MEMORY"
            ? "no-opfs"
            : "decrypt-fail";
      applyExportStreamEvent({ type: "fail", failReason: code, at: Date.now() });
      state.exportStream.sheetHidden = false;
      releaseExportStreamTransport();
      renderExportStreamSheet();
    }
    return;
  }
  if (delivery === "service-worker") {
    if (!navigator.serviceWorker?.controller) {
      applyExportStreamEvent({ type: "fail", failReason: "no-controller", at: Date.now() });
      if (state.exportStream && state.exportStream.sid === sid) {
        state.exportStream.sheetHidden = false;
        releaseExportStreamTransport();
        renderExportStreamSheet();
      }
      return;
    }
    state.exportStream.streamDownload = true;
    state.exportStream.mime = exportLargeDownloadMime();
    applyExportStreamEvent({ type: "ready", sent: 0, at: Date.now() });
    if (!state.exportStream || state.exportStream.sid !== sid) return;
    state.exportStream.sheetHidden = false;
    state.exportStream.downloadStarted = false;
    renderExportStreamSheet();
  }
}


async function filesForHandoff(exp) {
  const entries =
    exp.mode === "sequential" ? [exp.entries[exp.index]].filter(Boolean) : exp.entries || [];
  const files = [];
  for (const entry of entries) {
    if (!exportEntryPlainReady(entry) || entry.session.phase !== "ready") return [];
    const file = await materializeExportFile(entry);
    if (!file) return [];
    files.push(file);
  }
  return files;
}

async function handoffPlainExport(gen) {

  const exp = state.plainExport;
  if (!exp || exp.gen !== gen || exp.sharing || !exp.entries?.length) return;
  if (!state.unlocked || !state.dekKey) {
    abortPlainExport("lock");
    return;
  }
  const targets = exp.mode === "sequential" ? [exp.entries[exp.index]] : exp.entries;
  if (targets.some((entry) => !entry || entry.session.phase !== "ready" || !exportEntryPlainReady(entry))) {
    return;
  }
  // 大文件：改为按需解密直出（兼容旧「请点保存」面板）。
  if (exportEntriesAreLarge(targets)) {
    const entry = targets[0];
    abortPlainExport("cancel", { silent: true });
    await startLargeExportStream(entry.item);
    return;
  }

  const files = await filesForHandoff(exp);
  if (!files.length) {
    toast("没能准备分享文件，加密副本仍保留");
    return;
  }
  if (exp.mode === "files" && files.length > 1 && !canShareFiles(files)) {
    exp.mode = "sequential";
    exp.index = 0;
    toast(EXPORT_APPLE_LIMIT_NOTE);
    showReadyToSaveSheet(gen);
    return;
  }
  const preferShare = canShareFiles(files) && shouldShareExportFiles(files);
  if (!preferShare && exp.mode === "files" && files.length > 1) {
    exp.mode = "sequential";
    exp.index = 0;
    toast(EXPORT_APPLE_LIMIT_NOTE);
    showReadyToSaveSheet(gen);
    return;
  }
  exp.sharing = true;
  state.exportShareActive = true;
  state.handoffDismissed = false;
  beginBusy();
  let outcome = null;
  let failed = null;
  try {
    if (preferShare) {
      await navigator.share(shareFilesPayload(files));
      outcome = "share-resolved";
    } else {
      const first = targets[0];
      triggerPlainDownload(exp, files[0], first?.exportName || files[0].name || "export.bin");
      outcome = "download-triggered";
    }
  } catch (err) {
    failed = err;
  }
  exp.sharing = false;
  const releaseShareGuard = () => {
    state.exportShareActive = false;
    endBusy();
  };
  // 先记下分享结果并删库，再放下「分享进行中」。否则 endBusy 可能先锁定，跳过删除。
  if (failed && failed.name !== "AbortError") {
    releaseShareGuard();
    if (!exportStillCurrent(gen)) return;
    toast("系统分享没有打开，请再点一次。加密副本仍保留");
    return;
  }
  if (failed?.name === "AbortError") outcome = "share-aborted";
  if (!exportStillCurrent(gen)) {
    releaseShareGuard();
    return;
  }
  if (!shouldDeleteEncryptedCopyAfterHandoff({ largeDownload: false, outcome })) {
    releaseShareGuard();
    return;
  }
  const presented = exp.mode === "sequential" ? [exp.entries[exp.index]] : exp.entries;
  for (const entry of presented) {
    const stepped = applyExportAction(entry.session, { type: outcome });
    if (stepped.rejected || !stepped.deleteEncryptedCopy || !deletionAllowed(stepped.session)) {
      releaseShareGuard();
      abortPlainExport("cancel");
      toast("导出状态异常，未移除加密副本");
      return;
    }
    entry.session = stepped.session;
  }
  try {
    await removePresentedExport(gen);
  } finally {
    releaseShareGuard();
  }
}

async function removePresentedExport(gen) {
  const exp = state.plainExport;
  if (!exp || exp.gen !== gen) return;
  const targets = exp.mode === "sequential" ? [exp.entries[exp.index]] : exp.entries;
  for (const entry of targets) {
    const ok = await performDelete(entry.item, "export");
    if (!ok) {
      releasePlainFile(exp, { immediate: !exp.downloadTriggered });
      state.plainExport = null;
      state.exportBatch = null;
      state.exportGen += 1;
      return;
    }
  }
  for (const entry of targets) {
    entry.file = null;
    entry.plainReady = false;
    entry.exportName = null;
    entry.exportMime = null;
    const tempId = entry.tempPlainId;
    if (tempId) {
      entry.tempPlainId = null;
      deleteExportPlain(tempId).catch(() => {});
    }
  }
  if (!exportFlowFinished(exp.mode, exp.index, exp.entries.length)) {
    const next = exp.index + 1;
    exp.index = next;
    exp.downloadTriggered = false;
    await decryptExportEntry(next, gen);
    return;
  }
  const removed = targets.length;
  releasePlainFile(exp, { immediate: !exp.downloadTriggered });
  state.plainExport = null;
  state.exportBatch = null;
  state.exportGen += 1;
  showExportDoneSheet();
  if (removed > 1) toast(`已从 gitbb 移除 ${removed} 个`);
}

function showExportDoneSheet() {
  const wrap = document.createElement("div");
  const lead = document.createElement("p");
  lead.textContent = EXPORT_DONE_LABEL;
  wrap.append(lead);
  openSheet({
    title: EXPORT_DONE_LABEL,
    body: wrap,
    actions: [
      {
        label: "确定",
        className: "btn-primary",
        onClick: () => {
          if (state.unlocked) showView("view-library");
        },
      },
    ],
  });
}

function openExportHelp() {
  const wrap = document.createElement("div");
  for (const text of EXPORT_HELP_PARAGRAPHS) {
    const paragraph = document.createElement("p");
    paragraph.textContent = text;
    wrap.append(paragraph);
  }
  openSheet({
    title: "解密导出说明",
    body: wrap,
    actions: [{ label: "知道了", className: "btn-primary" }],
  });
}


async function sweepIncompleteImports() {
  try {
    const packed = asBytes(await kvGet(KEY_JOBS));
    if (!packed || !state.dekKey) return;
    let jobs;
    try {
      jobs = await decryptJson(state.dekKey, packed);
    } catch {
      await kvDelete(KEY_JOBS);
      return;
    }
    const imports = Array.isArray(jobs?.imports) ? jobs.imports : [];
    const known = new Set(state.catalog.videos.map((v) => v.id));
    let cleaned = 0;
    for (const job of imports) {
      if (job?.state === "running" && job.videoId && !known.has(job.videoId)) {
        await deleteEncryptedVideo(job.videoId);
        await deleteEncryptedThumb(job.videoId);
        cleaned += 1;
      }
    }
    if (cleaned) toast("上次导入被中断，已清理未完成部分，请重新导入");
    await kvDelete(KEY_JOBS);
  } catch {
    /* 忽略 */
  }
}

async function rememberImportJob(videoId, size) {
  try {
    await kvSet(
      KEY_JOBS,
      await encryptJson(state.dekKey, {
        version: 1,
        imports: [
          {
            jobId: randomId(),
            videoId,
            size: Number(size) || 0,
            startedAt: Date.now(),
            state: "running",
          },
        ],
      })
    );
  } catch {
    /* 忽略 */
  }
}

async function clearImportJob(videoId) {
  try {
    await kvDelete(KEY_JOBS);
  } catch {
    /* 忽略 */
  }
}

async function importFiles(fileList) {
  const files = [...fileList].filter(isVideoFile);
  if (!files.length) {
    toast("没有选到可识别的文件");
    return;
  }
  const large = files.filter((f) => f.size > LARGE_FILE_BYTES);
  if (large.length) {
    const names = large.map((f) => `${f.name}（${formatBytes(f.size)}）`).join("、");
    const ok = await confirmDialog(
      "文件较大",
      `${names} 较大。导入期间请保持屏幕常亮并留在本应用，约需几分钟。导入需要大约同等大小的可用空间；从“照片”选取时系统可能还会先复制一份临时文件。`,
      { confirmLabel: "继续导入" }
    );
    if (!ok) return;
  }
  const free = await quotaFree();
  const need = files.reduce((sum, f) => sum + (Number(f.size) || 0), 0) * 1.05 + 256 * 1024 * 1024;
  if (free && free.free < need) {
    const ok = await confirmDialog(
      "空间可能不足",
      `估算还需要约 ${formatBytes(need)}，当前来源配额大约还剩 ${formatBytes(free.free)}。仍要尝试吗？`,
      { confirmLabel: "仍要尝试" }
    );
    if (!ok) return;
  }
  let imported = 0;
  let failureMessage = "";
  let importWake = null;
  try {
    if (navigator.wakeLock?.request) importWake = await navigator.wakeLock.request("screen");
  } catch {
    importWake = null;
  }
  beginBusy();
  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      showProgress(
        `正在导入 ${i + 1} / ${files.length}`,
        file.name,
        i / files.length
      );
      const id = randomId();
      await rememberImportJob(id, file.size);
      try {
        await writeEncryptedVideo(
          id,
          async (writable) => {
            await encryptBlobChunked(state.dekKey, file, (chunk) => writable.write(chunk), {
              onProgress: (done, total) => {
                const base = i / files.length;
                const part = total ? done / total : 1;
                showProgress(
                  `正在导入 ${i + 1} / ${files.length}`,
                  `${file.name}（${formatBytes(done)} / ${formatBytes(total)}）`,
                  base + part / files.length
                );
              },
            });
          },
          { expectedBytes: Math.ceil((Number(file.size) || 0) * 1.05) + 64 }
        );
      } catch (err) {
        await deleteEncryptedVideo(id);
        await clearImportJob(id);
        if (err?.code === "QUOTA" || err?.name === "QuotaExceededError") {
          throw new Error(`空间不足，需要约 ${formatBytes(file.size)}。`);
        }
        if (err?.code === "NO_OPFS" || err?.code === "TOO_LARGE_FOR_MEMORY") {
          throw new Error(err.message || "这台设备的存储不支持该大文件。");
        }
        throw err;
      }
      const encFile = await readEncryptedVideo(id);
      state.catalog.videos.unshift({
        id,
        name: file.name || "未命名视频",
        size: file.size,
        encSize: encFile ? encFile.size : 0,
        mime: file.type || guessMime(file.name),
        createdAt: file.lastModified
          ? new Date(file.lastModified).toISOString()
          : new Date().toISOString(),
        importedAt: new Date().toISOString(),
        duration: null,
        hasThumb: false,
      });
      await clearImportJob(id);
      await persistCatalog();
      imported += 1;
    }
  } catch (err) {
    console.error(err);
    failureMessage = err.message || "导入失败，可能是存储空间不足";
  } finally {
    hideProgress();
    $("file-import").value = "";
    try { await importWake?.release?.(); } catch { /* 忽略 */ }
    importWake = null;
    endBusy();
  }
  if (imported) renderLibrary();
  if (shouldShowImportSourceTip(imported)) showImportSourceSheet();
  if (failureMessage) toast(failureMessage);
}

function showImportSourceSheet() {
  const wrap = document.createElement("div");
  const lead = document.createElement("p");
  lead.textContent = IMPORT_SOURCE_TIP;
  wrap.append(lead);
  openSheet({
    title: IMPORT_SUCCESS_TITLE,
    body: wrap,
    actions: [
      {
        label: "确定",
        className: "btn-primary",
        onClick: () => {
          if (state.unlocked) showView("view-library");
        },
      },
    ],
  });
}

async function playFromLibrary(startId, shuffle) {
  const ids = state.catalog.videos.map((v) => v.id);
  if (!ids.length) {
    toast("这个文件夹是空的");
    return;
  }
  state.shuffleMode = Boolean(shuffle);
  let startIndex = 0;
  if (shuffle) {
    state.playQueue = nextShuffleQueue(ids, null);
  } else {
    startIndex = Math.max(0, ids.indexOf(startId));
    state.playQueue = createPlayQueue(ids, { shuffle: false, startIndex });
  }
  $("shuffleBadge").hidden = !state.shuffleMode;
  showView("view-player");
  await loadCurrentVideo(true);
}

function offerRemoveMissingEncrypted(item, title = "无法查看") {
  if (!item?.id) return;
  openSheet({
    title,
    body: "这部视频的加密文件已经不在本机，资料库里只剩这条记录。可以从资料库移除，也可以之后从备份恢复。",
    actions: [
      {
        label: "从资料库移除",
        className: "btn-danger",
        onClick: async () => {
          await performDelete(item, "library");
        },
      },
      { label: "关闭", className: "btn-ghost" },
    ],
  });
}

async function loadCurrentVideo(autoplay) {
  const id = state.playQueue?.current;
  const item = state.catalog.videos.find((v) => v.id === id);
  if (!item) {
    toast("找不到这部视频");
    return;
  }
  const video = $("playerVideo");
  stopSrcOnly();
  $("playerTitle").textContent = item.name || "未命名视频";
  showProgress("正在打开", item.name, 0.2);
  const gen = state.playGen;
  try {
    const enc = await readEncryptedVideo(item.id);
    if (gen !== state.playGen) return;
    if (!enc) {
      hideProgress();
      offerRemoveMissingEncrypted(item);
      return;
    }
    const mime = item.mime || guessMime(item.name);
    const streaming = await ensurePlayController();
    if (gen !== state.playGen) return;
    video.setAttribute("playsinline", "");
    video.setAttribute("webkit-playsinline", "");
    video.playsInline = true;
    video.preload = "metadata";
    video.playbackRate = state.playbackRate;
    applyFrameFit(video);
    video.onerror = () => {
      if (gen !== state.playGen) return;
      toast("无法播放");
    };
    if (streaming) {
      const token = randomId();
      state.playSession = { id: item.id, token, blob: enc, mime };
      video.src = playMediaUrl(item.id, token);
    } else if (item.size <= PLAY_MEMORY_FALLBACK_MAX) {
      const plainBlob = await decryptPvidBlob(state.dekKey, enc, { mime });
      if (gen !== state.playGen) return;
      state.videoObjectUrl = URL.createObjectURL(plainBlob);
      video.src = state.videoObjectUrl;
    } else {
      hideProgress();
      openSheet({
        title: "需要重新打开",
        body: "这部视频较长。请划掉应用再打开一次，不会丢任何视频。",
        actions: [{ label: "确定", className: "btn-primary" }],
      });
      return;
    }
    $("btn-prev").disabled = !state.playQueue.hasPrev();
    $("btn-next").disabled = !state.playQueue.hasNext();
    hideProgress();
    if (autoplay) {
      try {
        await video.play();
      } catch {
        /* 需要用户再次点击播放 */
      }
    }
    await tryWakeLock();
    showPlayerControls(true);
  } catch (err) {
    if (gen !== state.playGen) return;
    hideProgress();
    toast(err.message || "无法播放");
  }
}

function playMediaUrl(id, token) {
  const base = new URL("./", document.baseURI);
  return new URL(
    `play-media/${encodeURIComponent(id)}?s=${encodeURIComponent(token)}`,
    base
  ).href;
}

function clearPlayMedia(video) {
  state.playGen += 1;
  state.playSession = null;
  if (video) {
    video.onerror = null;
    video.pause();
    video.removeAttribute("src");
    video.load();
  }
  if (state.videoObjectUrl) {
    URL.revokeObjectURL(state.videoObjectUrl);
    state.videoObjectUrl = null;
  }
}

function stopSrcOnly() {
  clearPlayMedia($("playerVideo"));
}

async function ensurePlayController() {
  if (!navigator.serviceWorker?.getRegistration) return false;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return false;
    if (navigator.serviceWorker.controller) return true;
    await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]);
    return Boolean(navigator.serviceWorker.controller);
  } catch {
    return false;
  }
}

const playRangeGate = {
  active: 0,
  waiters: [],
};

function acquirePlayRangeSlot() {
  if (playRangeGate.active < PLAY_CONCURRENCY_MAX) {
    playRangeGate.active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => playRangeGate.waiters.push(resolve)).then(() => {
    playRangeGate.active += 1;
  });
}

function releasePlayRangeSlot() {
  playRangeGate.active = Math.max(0, playRangeGate.active - 1);
  const next = playRangeGate.waiters.shift();
  if (next) next();
}

async function onPlayRangeMessage(event) {
  const data = event.data;
  if (!data || data.type !== "gitbb-play-range") return;
  const port = event.ports?.[0];
  if (!port) return;
  try {
    const session = state.playSession;
    if (!state.unlocked || !state.dekKey || !session || session.token !== data.token || session.id !== data.id) {
      port.postMessage({ error: "没有正在播放的视频", status: 404 });
      return;
    }
    if (session.blob.size < PVID_HEADER_SIZE) {
      port.postMessage({ error: "无法读取这一段", status: 500 });
      return;
    }
    const header = parsePvidHeader(
      new Uint8Array(await session.blob.slice(0, PVID_HEADER_SIZE).arrayBuffer())
    );
    const span = playbackByteWindow(header.originalSize, data.range, PLAY_RANGE_MAX);
    if (span.unsatisfiable) {
      port.postMessage({ error: "范围无效", status: 416, total: header.originalSize });
      return;
    }
    if (span.empty) {
      const bytes = new Uint8Array(0);
      port.postMessage({
        ok: true,
        bytes,
        total: 0,
        start: 0,
        end: 0,
        mime: session.mime,
      });
      return;
    }
    await acquirePlayRangeSlot();
    let bytes;
    let total;
    try {
      ({ bytes, total } = await decryptPvidRange(
        state.dekKey,
        session.blob,
        span.start,
        span.end + 1
      ));
    } finally {
      releasePlayRangeSlot();
    }
    if (state.playSession?.token !== data.token) {
      bytes.fill(0);
      port.postMessage({ error: "没有正在播放的视频", status: 404 });
      return;
    }
    const end = bytes.length ? span.start + bytes.length - 1 : span.start;
    port.postMessage(
      { ok: true, bytes, total, start: span.start, end, mime: session.mime },
      [bytes.buffer]
    );
  } catch {
    try {
      port.postMessage({ error: "无法读取这一段", status: 500 });
    } catch {
      /* 端口已关闭 */
    }
  }
}

function setPlayingUi(playing) {
  $("iconPlay").hidden = playing;
  $("iconPause").hidden = !playing;
  $("btn-play").setAttribute("aria-label", playing ? "暂停" : "播放");
}

function showPlayerControls(visible) {
  $("playerOverlay").classList.toggle("hidden-ui", !visible);
  clearTimeout(state.hideControlsTimer);
  if (visible && !$("playerVideo").paused) {
    state.hideControlsTimer = setTimeout(() => {
      $("playerOverlay").classList.add("hidden-ui");
    }, HIDE_CONTROLS_MS);
  }
}

function updateTimeUi() {
  const video = $("playerVideo");
  $("timeCurrent").textContent = formatDuration(video.currentTime || 0);
  $("timeTotal").textContent = formatDuration(
    Number.isFinite(video.duration) ? video.duration : null
  );
  if (!state.seeking && Number.isFinite(video.duration) && video.duration > 0) {
    $("seekBar").value = String(Math.round((video.currentTime / video.duration) * 1000));
  }
}

async function goRelative(dir) {
  if (!state.playQueue) return;
  const id = dir > 0 ? state.playQueue.next() : state.playQueue.prev();
  if (!id) {
    if (dir > 0) toast("已经是最后一条");
    return;
  }
  await loadCurrentVideo(true);
}

function closePlayer() {
  stopPlayback();
  showView("view-library");
  bumpActivity();
}

async function exportBackup() {
  if (!state.catalog.videos.length) {
    const ok = await confirmDialog("文件夹是空的", "仍要导出一份只有密钥和空目录的备份吗？", {
      confirmLabel: "导出",
    });
    if (!ok) return;
  }
  beginBusy();
  try {
    showProgress("正在打包加密备份", "不会上传，只在本机生成文件", 0);
    const items = [];
    const total = state.catalog.videos.length || 1;
    let i = 0;
    for (const v of state.catalog.videos) {
      const encBlob = await readEncryptedVideo(v.id);
      if (!encBlob) throw new Error(`找不到「${v.name}」的加密文件`);
      items.push({
        id: v.id,
        encBlob,
        encSize: encBlob.size,
        hasThumb: false,
      });
      i += 1;
      showProgress("正在打包加密备份", v.name, i / total);
    }
    const blob = await buildBackupBlob({
      vaultRecord: state.vaultRecord,
      dekKey: state.dekKey,
      catalog: state.catalog,
      items,
      recovery: state.recoveryRecord,
    });
    const name = `gitbb-${formatDateTime()}.ppb`;
    const file = new File([blob], name, { type: "application/octet-stream" });
    hideProgress();
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share(shareFilesPayload([file]));
        toast("请把备份存到你自己的「文件」或网盘");
        return;
      } catch (err) {
        if (err?.name === "AbortError") return;
      }
    }
    const url = URL.createObjectURL(file);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.rel = "noopener";
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast("已开始保存备份文件");
  } catch (err) {
    hideProgress();
    toast(err.message || "导出失败");
  } finally {
    endBusy();
  }
}

function passwordFields(ids, labels) {
  const wrap = document.createElement("div");
  wrap.className = "stack";
  const inputs = [];
  ids.forEach((id, i) => {
    const field = document.createElement("div");
    field.className = "field";
    const label = document.createElement("label");
    label.setAttribute("for", id);
    label.textContent = labels[i];
    const input = document.createElement("input");
    input.id = id;
    input.type = "password";
    input.maxLength = 256;
    input.autocomplete = "off";
    field.append(label, input);
    wrap.append(field);
    inputs.push(input);
  });
  return { wrap, inputs };
}

function askBackupAndRestore(mode) {
  const { wrap, inputs } = passwordFields(["restore-pass"], ["备份口令（六位路径或原来的口令）"]);
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent =
    mode === "fresh"
      ? "将用备份在本机重建资料库。请只选择你自己导出的 .ppb 文件。"
      : "备份中的视频会解密后再用当前密钥重新加密，然后合并进现有资料库。过程只在本机进行。";
  wrap.append(hint);
  openSheet({
    title: "从加密备份恢复",
    body: wrap,
    actions: [
      {
        label: "选择备份文件",
        className: "btn-primary",
        keepOpen: true,
        onClick: () => {
          const password = inputs[0].value;
          if (!password) {
            toast("请输入备份口令");
            return;
          }
          state.pendingRestore = { mode, password };
          closeOverlay();
          $("file-backup").value = "";
          openLocalFilePicker($("file-backup"));
        },
      },
      { label: "取消", className: "btn-ghost" },
    ],
  });
}

async function handleBackupFile(file) {
  const pending = state.pendingRestore;
  state.pendingRestore = null;
  if (!pending) return;
  beginBusy();
  try {
    showProgress("正在读取备份", file.name, 0);
    const parsed = await parseBackupBlob(file);
    const opened = await openBackupWithPassword(parsed, pending.password);
    if (pending.mode === "fresh" && !state.unlocked) {
      await kvSet(KEY_VAULT, opened.vaultRecord);
      state.vaultRecord = opened.vaultRecord;
      const restoredRecovery = parsed.header?.recovery;
      if (restoredRecovery?.wrappedDEK && restoredRecovery?.question) {
        const recovery = { version: 1, ...restoredRecovery };
        await kvSet(KEY_RECOVERY, recovery);
        state.recoveryRecord = recovery;
      } else {
        await kvDelete(KEY_RECOVERY);
        state.recoveryRecord = null;
      }
      state.pinFails = 0;
      state.recoveryGuard = clearRecoveryGuard();
      await kvSet(KEY_PIN_FAILS, 0);
      await kvSet(KEY_RECOVERY_GUARD, state.recoveryGuard);
      let i = 0;
      const total = parsed.items.length || 1;
      for (const item of parsed.items) {
        await writeEncryptedVideo(item.id, item.encBlob);
        i += 1;
        showProgress("正在写入本机", `${i} / ${parsed.items.length}`, i / total);
      }
      await kvSet(KEY_CATALOG, parsed.encCatalog);
      state.dekBytes = opened.dekBytes;
      state.dekKey = opened.dekKey;
      await forgetDeviceKey();
      hideProgress();
      await afterUnlock();
      toast(`已恢复 ${state.catalog.videos.length} 个文件`);
      return;
    }
    if (!state.unlocked) {
      hideProgress();
      toast("请先解锁，再合并备份");
      return;
    }
    const existingNames = new Set(state.catalog.videos.map((v) => `${v.name}:${v.size}`));
    let added = 0;
    let i = 0;
    const total = parsed.items.length || 1;
    const sourceVideos = Array.isArray(opened.catalog?.videos) ? opened.catalog.videos : [];
    const metaById = new Map(sourceVideos.map((v) => [v.id, v]));
    for (const item of parsed.items) {
      i += 1;
      const meta = metaById.get(item.id) || { name: "恢复的视频", size: 0, mime: "video/mp4" };
      showProgress("正在合并备份", meta.name || item.id, i / total);
      const newId = randomId();
      let plain;
      try {
        plain = await decryptPvidBlob(opened.dekKey, item.encBlob, {
          mime: meta.mime || "application/octet-stream",
        });
      } catch (err) {
        if (err?.code === "TOO_LARGE") {
          toast("这个视频太大，请用其他方式恢复");
          continue;
        }
        throw err;
      }
      await writeEncryptedVideo(newId, async (writable) => {
        await encryptBlobChunked(state.dekKey, plain, (chunk) => writable.write(chunk));
      });
      const encFile = await readEncryptedVideo(newId);
      state.catalog.videos.unshift({
        id: newId,
        name: meta.name || "恢复的视频",
        size: meta.size || 0,
        encSize: encFile ? encFile.size : item.encSize,
        mime: meta.mime || guessMime(meta.name),
        createdAt: meta.createdAt || new Date().toISOString(),
        importedAt: new Date().toISOString(),
        duration: meta.duration ?? null,
        hasThumb: false,
      });
      added += 1;
      void existingNames;
    }
    await persistCatalog();
    renderLibrary();
    hideProgress();
    toast(`已合并 ${added} 个文件`);
  } catch (err) {
    hideProgress();
    toast(err.message || "恢复失败，请检查口令与文件");
  } finally {
    $("file-backup").value = "";
    endBusy();
  }
}

function openChangePassword() {
  if (!state.unlocked || !state.dekBytes) {
    toast("请先打开文件夹");
    return;
  }
  showGate("change-choose");
}

function openLegacyPass() {
  const { wrap, inputs } = passwordFields(["legacy-pass"], ["原来的口令"]);
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = "这是改版前留下的口令。打开后可以在设置里改成六层路径，并留下找回问题。";
  wrap.append(hint);
  openSheet({
    title: "用原来的口令打开",
    body: wrap,
    actions: [
      {
        label: "打开",
        className: "btn-primary",
        keepOpen: true,
        onClick: async () => {
          const value = inputs[0].value;
          if (!value) {
            toast("请填写口令");
            return;
          }
          beginBusy();
          try {
            showProgress("正在打开", "", 0.5);
            await unlockWithPassword(value);
            closeOverlay();
          } catch (err) {
            toast(err?.code === "BAD_PASSWORD" ? "打不开" : err.message || "打不开");
          } finally {
            hideProgress();
            endBusy();
          }
        },
      },
      { label: "取消", className: "btn-ghost" },
    ],
  });
}

function updateFaceUnlockButton() {
  const btn = $("btn-face");
  if (!btn) return;
  const onLock = state.gate?.mode === "unlock" && state.currentView === "view-gate";
  btn.hidden = !(onLock && state.webauthn && state.webauthn.wrappedDEK);
}

async function refreshSettingsPane() {
  for (const el of document.querySelectorAll("[data-password-login]")) {
    el.hidden = !state.passwordLogin;
  }
  $("setting-autolock").value = String(IDLE_LOCK_MS);
  const ver = $("diag-cache-version");
  if (ver) {
    try {
      const keys = await caches.keys();
      const hit = keys.find((k) => /^gitbb-v\d+/.test(k)) || keys[0];
      ver.textContent = hit || "未知";
    } catch {
      ver.textContent = "未知";
    }
  }
  const est = await storageEstimate();
  $("storage-usage").textContent = est
    ? `${formatBytes(est.usage)} / ${formatBytes(est.quota)}`
    : "当前浏览器未提供用量";
  try {
    const persisted = await navigator.storage?.persisted?.();
    $("storage-persist").textContent = persisted ? "已请求持久化" : "尚未获得持久化";
  } catch {
    $("storage-persist").textContent = "无法检测";
  }
  const enrolled = Boolean(state.webauthn && state.webauthn.wrappedDEK);
  $("btn-enroll-face").hidden = !state.passwordLogin || enrolled || state.prfSupport === "no";
  $("btn-remove-face").hidden = !state.passwordLogin || !enrolled;
  const changeLabel = $("btn-change-pass")?.querySelector(".label");
  if (changeLabel) changeLabel.textContent = state.recoveryRecord ? "更改六层路径" : "改成六层路径";
  const secretBtn = $("btn-change-secret");
  if (secretBtn) secretBtn.hidden = !state.passwordLogin || !state.recoveryRecord;
  $("face-note").textContent = enrolled
    ? "已启用基于 WebAuthn PRF 的面容打开。加密根仍是六层路径；面容只用于安全派生解包密钥，不会把密钥明文存放在磁盘上。"
    : describePrfSupport(state.prfSupport);
}

async function enrollFace() {
  beginBusy();
  try {
    const rec = await enrollWebAuthnPrf(state.dekBytes);
    await kvSet(KEY_WEBAUTHN, rec);
    state.webauthn = rec;
    await refreshSettingsPane();
    toast("已启用面容 ID");
  } catch (err) {
    if (err?.name === "NotAllowedError") {
      toast("已取消或系统不允许");
      return;
    }
    toast(err.message || "无法启用人脸解锁");
  } finally {
    endBusy();
  }
}

async function removeFace() {
  const ok = await confirmDialog("关闭面容 ID？", "之后用六层路径打开。", {
    confirmLabel: "关闭",
    danger: true,
  });
  if (!ok) return;
  await kvDelete(KEY_WEBAUTHN);
  state.webauthn = null;
  await refreshSettingsPane();
  updateFaceUnlockButton();
  toast("已关闭");
}

function applyFrameFit(video) {
  const box = $("playerStage");
  const fit = frameFit(
    video?.videoWidth,
    video?.videoHeight,
    box?.clientWidth || window.innerWidth,
    box?.clientHeight || window.innerHeight
  );
  if (box) box.dataset.bars = fit.bars;
  if (video) video.dataset.fit = fit.fit;
}

function fullscreenFlags() {
  const video = $("playerVideo");
  const root = $("view-player");
  return {
    displayingWebkit: Boolean(video?.webkitDisplayingFullscreen),
    fullscreenElement: Boolean(document.fullscreenElement || document.webkitFullscreenElement),
    cssFill: Boolean(root?.classList.contains("player-fill")),
    videoWebkit: typeof video?.webkitEnterFullscreen === "function",
    standard: typeof root?.requestFullscreen === "function",
    webkit: typeof root?.webkitRequestFullscreen === "function",
  };
}

function syncFullscreenClass() {
  const root = $("view-player");
  const active = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  if (!active) root.classList.remove("player-fill");
  applyFrameFit($("playerVideo"));
  syncFullscreenButton();
}

function syncFullscreenButton() {
  const button = $("btn-fullscreen");
  if (!button) return;
  const flags = fullscreenFlags();
  const active = Boolean(flags.displayingWebkit || flags.fullscreenElement || flags.cssFill);
  button.setAttribute("aria-pressed", active ? "true" : "false");
  button.setAttribute("aria-label", active ? "退出全屏" : "全屏");
}

async function toggleFullscreen() {
  const video = $("playerVideo");
  const root = $("view-player");
  const plan = fullscreenAction(fullscreenFlags());
  try {
    if (plan === "exit-video-webkit") {
      video.webkitExitFullscreen();
    } else if (plan === "exit-document") {
      root.classList.remove("player-fill");
      if (document.exitFullscreen) await document.exitFullscreen();
      else document.webkitExitFullscreen?.();
    } else if (plan === "exit-css") {
      root.classList.remove("player-fill");
    } else if (plan === "video-webkit") {
      video.webkitEnterFullscreen();
    } else if (plan === "element") {
      root.classList.add("player-fill");
      await root.requestFullscreen();
    } else if (plan === "element-webkit") {
      root.classList.add("player-fill");
      root.webkitRequestFullscreen();
    } else {
      root.classList.add("player-fill");
    }
  } catch {
    if (plan !== "video-webkit" && typeof video?.webkitEnterFullscreen === "function") {
      try {
        video.webkitEnterFullscreen();
      } catch {
        root.classList.add("player-fill");
      }
    } else if (!String(plan).startsWith("exit")) {
      root.classList.add("player-fill");
    }
  }
  syncFullscreenButton();
  applyFrameFit(video);
}

function rememberRate(rate) {
  state.playbackRate = clampRate(rate);
  const video = $("playerVideo");
  if (video) video.playbackRate = state.playbackRate;
  const label = $("btn-rate");
  if (label) label.textContent = formatRate(state.playbackRate);
  const range = $("rate-range");
  if (range) range.value = String(state.playbackRate);
  const read = $("rate-readout");
  if (read) read.textContent = formatRate(state.playbackRate);
  try {
    sessionStorage.setItem("gitbb-playback-rate", String(state.playbackRate));
  } catch {
    /* 会话存储不可用时，本次打开仍然记住 */
  }
}

function skipPlayback(delta) {
  const video = $("playerVideo");
  if (!video || !video.src) return;
  video.currentTime = skipTime(video.currentTime, delta, video.duration);
  bumpActivity();
}

function toggleRatePanel() {
  const panel = $("rate-panel");
  if (!panel) return;
  panel.hidden = !panel.hidden;
  if (!panel.hidden) showPlayerControls(true);
}


function openLocalFilePicker(input) {
  beginBusy();
  let released = false;
  const resume = () => {
    if (released) return;
    released = true;
    setTimeout(endBusy, 1500);
  };
  input.addEventListener("change", resume, { once: true });
  input.addEventListener("cancel", resume, { once: true });
  const onVisible = () => {
    if (!document.hidden) resume();
  };
  document.addEventListener("visibilitychange", onVisible, { once: true });
  window.addEventListener("focus", resume, { once: true });
  setTimeout(resume, 5 * 60 * 1000);
  input.click();
}


async function createSyntheticVideo() {
  if (!state.unlocked || !state.dekKey) {
    toast("请先解锁");
    return;
  }
  const sel = $("diag-synth-size");
  const gb = Number(sel?.value) || 1;
  const size = gb * 1024 * 1024 * 1024;
  if (!(await hasOPFS())) {
    openSheet({
      title: "暂不支持",
      body: "这台设备的存储不支持大文件写入。",
      actions: [{ label: "确定", className: "btn-primary" }],
    });
    return;
  }
  const ok = await confirmDialog(
    "生成合成测试文件？",
    `将写入约 ${gb} GB 的合成数据（确定性模式字节，不是真实视频）。请保持屏幕常亮并留在本应用。`,
    { confirmLabel: "开始生成" }
  );
  if (!ok) return;
  const id = randomId();
  beginBusy();
  try {
    await rememberImportJob(id, size);
    const chunkSize = CHUNK_SIZE;
    const fake = {
      size,
      slice(start, end) {
        const span = byteWindow(start, end, size);
        const bytes = syntheticPlainBytes(span.start, Math.max(0, span.end - span.start), chunkSize);
        return {
          arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        };
      },
    };
    await writeEncryptedVideo(
      id,
      async (writable) => {
        await encryptBlobChunked(state.dekKey, fake, (chunk) => writable.write(chunk), {
          chunkSize,
          onProgress: (done, total) => {
            showProgress(
              "正在生成合成文件",
              `${formatBytes(done)} / ${formatBytes(total)}`,
              total ? done / total : 0
            );
          },
        });
      },
      { expectedBytes: Math.ceil(size * 1.05) + 64 }
    );
    const encFile = await readEncryptedVideo(id);
    state.catalog.videos.unshift({
      id,
      name: `合成测试 ${gb}GB.mp4`,
      size,
      encSize: encFile ? encFile.size : 0,
      mime: "video/mp4",
      createdAt: new Date().toISOString(),
      importedAt: new Date().toISOString(),
      duration: null,
      hasThumb: false,
      synthetic: true,
    });
    await persistCatalog();
    await clearImportJob(id);
    hideProgress();
    toast(`已生成合成测试 ${gb}GB`);
    renderLibrary();
  } catch (err) {
    hideProgress();
    await deleteEncryptedVideo(id).catch(() => {});
    await clearImportJob(id);
    toast(err?.message || "生成失败");
  } finally {
    endBusy();
  }
}

async function cleanupOrphanVideos() {
  if (!state.unlocked) {
    toast("请先解锁");
    return;
  }
  const orphans = await listOrphanVideos(state.catalog.videos.map((v) => v.id));
  if (!orphans.length) {
    toast("没有发现孤儿文件");
    return;
  }
  const body = orphans.map((o) => `${o.id}（${formatBytes(o.size)}）`).join("\n");
  const ok = await confirmDialog(`清理 ${orphans.length} 个孤儿文件？`, body, {
    confirmLabel: "删除这些残留",
    danger: true,
  });
  if (!ok) return;
  for (const o of orphans) await deleteOrphanVideo(o.id);
  toast(`已清理 ${orphans.length} 个孤儿文件`);
}

function bindEvents() {
  ensureFolderGrid();
  $("btn-gate-back").addEventListener("click", gateBack);
  $("btn-gate-restore").addEventListener("click", () =>
    askBackupAndRestore(state.unlocked ? "merge" : "fresh")
  );
  $("btn-legacy-pass").addEventListener("click", openLegacyPass);
  $("form-secret").addEventListener("submit", submitSecretForm);
  $("btn-secret-back").addEventListener("click", secretBack);

  $("btn-face").addEventListener("click", async () => {
    beginBusy();
    try {
      showProgress("等待面容验证", "只会使用安全密钥派生", 0.4);
      const dekBytes = await unlockWithWebAuthnPrf(state.webauthn);
      state.dekBytes = dekBytes;
      state.dekKey = await importDEK(dekBytes);
      state.pinFails = 0;
      state.recoveryGuard = clearRecoveryGuard();
      await kvSet(KEY_PIN_FAILS, 0);
      await kvSet(KEY_RECOVERY_GUARD, state.recoveryGuard);
      await forgetDeviceKey();
      await afterUnlock();
    } catch (err) {
      if (err?.name === "NotAllowedError") toast("已取消");
      else toast(err.message || "面容打开失败，请使用六层路径");
    } finally {
      hideProgress();
      endBusy();
    }
  });

  $("btn-import").addEventListener("click", () => openLocalFilePicker($("file-import")));
  $("btn-import-empty").addEventListener("click", () => openLocalFilePicker($("file-import")));
  $("file-import").addEventListener("change", (ev) => {
    const files = ev.target.files;
    if (files && files.length) importFiles(files);
  });
  $("file-backup").addEventListener("change", (ev) => {
    const file = ev.target.files && ev.target.files[0];
    if (file) handleBackupFile(file);
  });
  $("btn-shuffle").addEventListener("click", () => {
    if (state.selecting) return;
    playFromLibrary(null, true);
  });
  $("btn-select").addEventListener("click", () => {
    if (state.selecting) exitSelectMode();
    else {
      state.selecting = true;
      state.selected.clear();
      updateSelectBar();
      renderLibrary();
    }
  });
  $("btn-select-done").addEventListener("click", exitSelectMode);
  $("btn-select-all").addEventListener("click", selectEveryVideo);
  $("btn-select-none").addEventListener("click", clearEveryVideo);
  $("btn-export-selected").addEventListener("click", () => {
    const items = selectedVideos(state.catalog.videos, state.selected);
    if (!items.length) {
      toast("先选择文件");
      return;
    }
    startPlainExport(items);
  });
  $("btn-settings").addEventListener("click", async () => {
    await refreshSettingsPane();
    showView("view-settings");
  });
  $("btn-settings-back").addEventListener("click", () => {
    showView("view-library");
  });
  $("setting-autolock").addEventListener("change", async (ev) => {
    state.settings.autoLockMs = IDLE_LOCK_MS;
    await saveSettings(state.settings);
    bumpActivity();
  });
  $("btn-change-pass").addEventListener("click", openChangePassword);
  $("btn-change-secret").addEventListener("click", () => {
    if (!state.unlocked || !state.dekBytes) return;
    showSecret("edit");
  });
  $("btn-enroll-face").addEventListener("click", enrollFace);
  $("btn-remove-face").addEventListener("click", removeFace);
  $("btn-export").addEventListener("click", exportBackup);
  $("btn-export-help").addEventListener("click", openExportHelp);
  $("btn-restore").addEventListener("click", () => askBackupAndRestore("merge"));
  $("btn-diag-synth")?.addEventListener("click", () => createSyntheticVideo());
  $("btn-diag-orphans")?.addEventListener("click", () => cleanupOrphanVideos());
  $("btn-persist").addEventListener("click", async () => {
    const result = await requestPersist();
    state.persist = result;
    await refreshSettingsPane();
    toast(result.persisted ? "已请求持久化存储" : "系统未授予持久化，请更勤快地导出备份");
  });
  $("btn-lock-now").addEventListener("click", () => lock("手动锁定"));

  $("btn-player-close").addEventListener("click", closePlayer);
  $("btn-play").addEventListener("click", async () => {
    const video = $("playerVideo");
    if (video.paused) {
      try {
        await video.play();
      } catch {
        toast("无法开始播放");
      }
    } else {
      video.pause();
    }
  });
  $("btn-prev").addEventListener("click", () => goRelative(-1));
  $("btn-next").addEventListener("click", () => goRelative(1));
  $("btn-fullscreen").addEventListener("click", toggleFullscreen);
  $("btn-back-10").addEventListener("click", () => skipPlayback(-SKIP_SECONDS));
  $("btn-forward-10").addEventListener("click", () => skipPlayback(SKIP_SECONDS));
  $("btn-rate").addEventListener("click", toggleRatePanel);
  const presets = $("rate-presets");
  for (const rate of RATE_PRESETS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-ghost rate-preset";
    button.textContent = formatRate(rate);
    button.addEventListener("click", () => rememberRate(rate));
    presets.append(button);
  }
  $("rate-range").addEventListener("input", (ev) => rememberRate(ev.target.value));
  document.addEventListener("fullscreenchange", syncFullscreenClass);
  document.addEventListener("webkitfullscreenchange", syncFullscreenClass);
  window.addEventListener("resize", () => applyFrameFit($("playerVideo")));
  window.addEventListener("orientationchange", () => applyFrameFit($("playerVideo")));
  $("seekBar").addEventListener("input", () => {
    state.seeking = true;
  });
  $("seekBar").addEventListener("change", () => {
    const video = $("playerVideo");
    if (Number.isFinite(video.duration) && video.duration > 0) {
      video.currentTime = (Number($("seekBar").value) / 1000) * video.duration;
    }
    state.seeking = false;
  });

  const video = $("playerVideo");
  video.addEventListener("play", () => {
    setPlayingUi(true);
    tryWakeLock();
    showPlayerControls(true);
    clearIdleTimer();
  });
  video.addEventListener("pause", () => {
    setPlayingUi(false);
    showPlayerControls(true);
    bumpActivity();
  });
  video.addEventListener("timeupdate", () => {
    updateTimeUi();
    if (!video.paused) clearIdleTimer();
  });
  video.addEventListener("loadedmetadata", () => {
    video.playbackRate = state.playbackRate;
    updateTimeUi();
    applyFrameFit(video);
  });
  video.addEventListener("webkitbeginfullscreen", () => {
    clearIdleTimer();
    syncFullscreenButton();
  });
  video.addEventListener("webkitendfullscreen", () => {
    syncFullscreenButton();
    bumpActivity();
  });
  video.addEventListener("ended", async () => {
    if (state.playQueue?.hasNext()) {
      await goRelative(1);
      return;
    }
    const ids = state.catalog.videos.map((item) => item.id);
    if (state.shuffleMode && ids.length > 1) {
      const last = state.playQueue?.current;
      state.playQueue = nextShuffleQueue(ids, last);
      toast("换了一个顺序，继续");
      await loadCurrentVideo(true);
      return;
    }
    setPlayingUi(false);
    showPlayerControls(true);
    toast("已经看完");
  });
  $("playerStage").addEventListener("click", (ev) => {
    if (ev.target.closest(".player-top, .player-bottom, .btn, input")) return;
    const hidden = $("playerOverlay").classList.contains("hidden-ui");
    showPlayerControls(hidden);
  });

  document.addEventListener("pointerdown", bumpActivity, { passive: true });
  document.addEventListener("keydown", bumpActivity);
  window.addEventListener("pageshow", () => {
    restoreExportStreamSheetIfNeeded();
  });
  document.addEventListener("visibilitychange", () => {
    appendDiagEvent({ kind: "visibility", hidden: document.hidden }).catch(() => {});
    if (state.exportStream && !isExportStreamTerminal(state.exportStream.state)) {
      if (document.hidden) {
        if (state.exportStream.hiddenSince == null) state.exportStream.hiddenSince = Date.now();
      } else if (state.exportStream.hiddenSince != null) {
        state.exportStream.hiddenTotalMs =
          (Number(state.exportStream.hiddenTotalMs) || 0) + (Date.now() - state.exportStream.hiddenSince);
        state.exportStream.hiddenSince = null;
        state.exportRateMeter?.noteHiddenGap?.();
      }
    }
    if (document.hidden) {
      if (!state.unlocked && (state.dekBytes || state.pendingPin)) {
        dropKeys();
        state.pendingPin = null;
        if (state.vaultRecord && (state.pinFails || 0) >= PIN_FAILS_BEFORE_RECOVERY && state.recoveryRecord?.question) {
          showSecret("recover");
        } else if (!state.vaultRecord) {
          showGate("setup-choose");
        } else {
          showGate("unlock");
        }
      }
      return;
    }
    resumeIdleClock();
    restoreExportStreamSheetIfNeeded();
    if (state.currentView === "view-player" && !$("playerVideo").paused) {
      tryWakeLock();
    }
  });
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener("message", (event) => {
      onPlayRangeMessage(event);
      onExportOpenMessage(event);
      onExportRangeMessage(event);
      onExportProgressMessage(event);
      onExportEndMessage(event);
      onExportDownloadStarted(event);
    });
  }
  $("overlay").addEventListener("click", (ev) => {
    if (ev.target !== $("overlay")) return;
    if (state.sheetPersist) return;
    const dismiss = state.sheetDismiss;
    closeOverlay();
    dismiss?.();
  });
}

async function registerSw() {
  if (!("serviceWorker" in navigator)) return;
  try {
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController) return;
      if (state.unlocked || state.plainExport || state.exportShareActive || state.exportStream || state.busy > 0) return;
      try {
        if (sessionStorage.getItem("pp-sw-reload") === "1") return;
        sessionStorage.setItem("pp-sw-reload", "1");
      } catch {
        return;
      }
      location.reload();
    });
    await navigator.serviceWorker.register("./sw.js", { scope: "./" });
    setTimeout(() => {
      try {
        sessionStorage.removeItem("pp-sw-reload");
      } catch {
        /* 忽略无法使用的会话存储 */
      }
    }, 10000);
  } catch {
    /* HTTP 局域网等环境下会失败，预览仍可使用界面 */
  }
}

function exportWorkActive() {
  return Boolean(state.plainExport || state.exportStream || state.exportShareActive);
}

async function readAppUpdateRecords() {
  if (!globalThis.caches?.keys) return [];
  const names = await caches.keys();
  const records = [];
  for (const name of names) {
    if (!/^gitbb-v\d+$/.test(name)) continue;
    const cache = await caches.open(name);
    const response = await cache.match("./app-update.json");
    if (!response) continue;
    try {
      const data = await response.json();
      records.push({ version: data?.version || name, publishedAt: data?.publishedAt || "" });
    } catch {
      /* 忽略坏记录 */
    }
  }
  return records;
}

async function maybeShowAppUpdate() {
  if (state.appUpdateShown) return;
  if (exportWorkActive()) return;
  const overlay = $("overlay");
  if (overlay && !overlay.hidden) return;
  let record = null;
  try {
    record = pickAppUpdateRecord(await readAppUpdateRecords());
  } catch {
    return;
  }
  const seen = await kvGet(APP_UPDATE_SEEN_KEY);
  if (
    !shouldShowAppUpdate({
      seenVersion: seen || "",
      currentVersion: record?.version || "",
      publishedAt: record?.publishedAt || "",
      exportActive: exportWorkActive(),
    })
  ) {
    return;
  }
  const when = formatShanghaiUpdateTime(record.publishedAt);
  if (!when) return;
  if (exportWorkActive()) return;
  const stillOpen = $("overlay");
  if (stillOpen && !stillOpen.hidden) return;
  state.appUpdateShown = true;
  try {
    await kvSet(APP_UPDATE_SEEN_KEY, record.version);
  } catch {
    /* 记不住就下次再提示一次 */
  }
  openSheet({
    title: "软件已更新",
    body: `更新时间：${when}`,
    actions: [{ label: "知道了", className: "btn-primary" }],
  });
}

async function reclaimUnusedStorage() {
  if (exportWorkActive()) return;
  try {
    await sweepLegacyExports();
  } catch {
    /* 旧缓存清不掉不阻断 */
  }
  try {
    const removed = await releaseOrphanMedia((state.catalog?.videos || []).map((video) => video.id));
    if (removed) toast(`已清掉 ${removed} 个没有进入目录的残留文件`);
  } catch {
    /* 残留清不掉不阻断 */
  }
  try {
    await dropRedundantIdbBlobs();
  } catch {
    /* 重复副本清不掉不阻断 */
  }
  await maybeCleanupTempPlaintext();
}

async function maybeCleanupTempPlaintext() {
  if (exportWorkActive()) return;
  let found = null;
  try {
    found = await collectTempPlaintext();
  } catch {
    return;
  }
  const items = found?.items || [];
  if (!items.length) return;
  const usageBefore = (await storageEstimate())?.usage ?? null;
  const totalBytes = items.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0);
  const totalCount = items.length;
  const paint = (snap) => {
    showProgress(CLEANUP_PROGRESS_TITLE, cleanupStatusText({ ...snap, format: formatBytes }), snap.ratio ?? 0);
  };
  paint({ doneBytes: 0, totalBytes, doneCount: 0, totalCount, failedCount: 0, ratio: 0 });
  let result = { doneBytes: 0, failedCount: items.length };
  try {
    result = await releaseTempPlaintext(found, paint);
  } catch {
    /* 删到一半也把结果告诉用户 */
  }
  hideProgress();
  if (exportWorkActive()) return;
  const usageAfter = (await storageEstimate())?.usage ?? null;
  openSheet({
    title: CLEANUP_DONE_TITLE,
    body: cleanupDoneText({
      freedBytes: result?.doneBytes || 0,
      failedCount: result?.failedCount || 0,
      usageBefore,
      usageAfter,
      format: formatBytes,
    }),
    actions: [
      {
        label: "知道了",
        className: "btn-primary",
        onClick: () => {
          void maybeShowAppUpdate();
        },
      },
    ],
  });
}

async function boot() {
  bindEvents();
  if (!(await isSecureAppContext())) {
    showView("view-insecure");
    return;
  }
  try {
    const diag = await loadDiag();
    diag.bootCount = (Number(diag.bootCount) || 0) + 1;
    diag.bootId = randomId();
    await saveDiag(diag);
    await appendDiagEvent({ kind: "boot", bootCount: diag.bootCount });
  } catch {
    /* 诊断失败不阻断 */
  }
  registerSw();
  state.settings = await loadSettings();
  if (state.settings.autoLockMs !== IDLE_LOCK_MS) {
    state.settings.autoLockMs = IDLE_LOCK_MS;
    await saveSettings(state.settings);
  }
  try {
    state.playbackRate = clampRate(sessionStorage.getItem("gitbb-playback-rate") || 1);
  } catch {
    state.playbackRate = 1;
  }
  rememberRate(state.playbackRate);
  state.vaultRecord = (await kvGet(KEY_VAULT)) || null;
  state.recoveryRecord = (await kvGet(KEY_RECOVERY)) || null;
  state.webauthn = (await kvGet(KEY_WEBAUTHN)) || null;
  const storedFails = await kvGet(KEY_PIN_FAILS);
  state.pinFails = Number(storedFails) || 0;
  state.recoveryGuard = (await kvGet(KEY_RECOVERY_GUARD)) || clearRecoveryGuard();
  try {
    state.prfSupport = await detectWebAuthnPrf();
  } catch {
    state.prfSupport = "no";
  }
  const deviceKey = await readDeviceKey();
  const launch = decideLaunch({
    hasVault: Boolean(state.vaultRecord),
    hasRecovery: Boolean(state.recoveryRecord?.wrappedDEK && state.recoveryRecord?.question),
    deviceKeyReady: Boolean(deviceKey),
  });
  if (launch === "adopt") {
    state.dekBytes = new Uint8Array(deviceKey);
    state.dekKey = await importDEK(state.dekBytes);
    state.unlocked = false;
    showGate("adopt-choose");
  } else if (launch === "setup") {
    await forgetDeviceKey();
    showGate("setup-choose");
  } else if (
    launch === "unlock" &&
    state.pinFails >= PIN_FAILS_BEFORE_RECOVERY &&
    state.recoveryRecord?.question
  ) {
    await forgetDeviceKey();
    showSecret("recover");
  } else {
    await forgetDeviceKey();
    showGate("unlock");
  }
  void maybeShowAppUpdate();
}

boot();
