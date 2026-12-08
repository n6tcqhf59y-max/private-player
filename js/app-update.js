/** 同一缓存版本只提示一次。值存在本机 kv，不改动密钥库那些键。 */
export const APP_UPDATE_SEEN_KEY = "appUpdateSeen";

export function formatShanghaiUpdateTime(input) {
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type) => parts.find((part) => part.type === type)?.value || "";
  const year = pick("year");
  const month = pick("month");
  const day = pick("day");
  const hour = pick("hour");
  const minute = pick("minute");
  const second = pick("second");
  if (!year || !month || !day || hour === "" || minute === "" || second === "") return "";
  return `${year}年${month}月${day}日 ${hour}时${minute}分${second}秒`;
}

/** 有发布时间、版本变了、并且当前没有解密或导出时才提示。 */
export function shouldShowAppUpdate({ seenVersion, currentVersion, publishedAt, exportActive }) {
  if (exportActive) return false;
  const version = String(currentVersion || "");
  if (!/^gitbb-v\d+$/.test(version)) return false;
  if (!formatShanghaiUpdateTime(publishedAt)) return false;
  if (seenVersion && String(seenVersion) === version) return false;
  return true;
}

/** 多个缓存里取版本号最大、且带发布时间的那一条。 */
export function pickAppUpdateRecord(records) {
  const list = Array.isArray(records) ? records : [];
  let best = null;
  let bestN = -1;
  for (const record of list) {
    const version = String(record?.version || "");
    const match = /^gitbb-v(\d+)$/.exec(version);
    if (!match || !record?.publishedAt) continue;
    const n = Number(match[1]);
    if (n >= bestN) {
      bestN = n;
      best = { version, publishedAt: String(record.publishedAt) };
    }
  }
  return best;
}
