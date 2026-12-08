import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { formatBytes } from "../js/util.js";
import { byteSizeOfValue, formatStorageReport, listedStorageBytes } from "../js/storage-report.js";

const root = new URL("..", import.meta.url);

describe("本机存储核对", () => {
  it("用值本身的字节数，不把对象估成固定大小", () => {
    assert.deepEqual(byteSizeOfValue(null), { bytes: 0, kind: "empty" });
    assert.deepEqual(byteSizeOfValue("ab"), { bytes: 2, kind: "text" });
    assert.equal(byteSizeOfValue(new Uint8Array([1, 2, 3])).bytes, 3);
    assert.equal(byteSizeOfValue({ a: 1 }).kind, "json");
  });

  it("videos、能列出的合计、以及其余每一项都能对上", () => {
    const snapshot = {
      usage: 2000,
      quota: 9000,
      opfs: [
        { parts: ["videos"], name: "a.pvid", bytes: 1000 },
        { parts: ["thumbs"], name: "a.pth", bytes: 10 },
        { parts: ["exports", "t1"], name: "movie.mp4", bytes: 50 },
      ],
      opfsDirs: ["videos", "thumbs", "exports", "exports/t1"],
      idb: [{ db: "private-player", store: "blobs", key: "export-plain:t1", bytes: 7, kind: "blob" }],
      caches: [{ cache: "gitbb-v28", url: "https://example/export-download/1", bytes: 3 }],
      errors: [],
    };
    assert.equal(listedStorageBytes(snapshot), 1070);
    const text = formatStorageReport(snapshot, formatBytes);
    assert.match(text, /视频约 1000 B（1000 字节）/);
    assert.match(text, /本页能看到的合计约 1\.0 KB（1070 字节）/);
    assert.match(text, /浏览器 storage\.estimate 约 2\.0 KB（2000 字节），比本页能列出的多 930 B（930 字节）/);
    assert.match(text, /本页看不到 Safari 设置里的网站数据，只能看到下面这些/);
    assert.match(text, /加密视频 videos\/：1000 B（1000 字节），1 个文件/);
    assert.match(text, /缩略图 thumbs\/：10 B（10 字节），1 个文件/);
    assert.match(text, /本站占用 storage\.estimate：2\.0 KB（2000 字节）/);
    assert.match(text, /能列出的合计：1\.0 KB（1070 字节）/);
    assert.match(text, /占用减去能列出的：930 B（930 字节）/);
    assert.match(text, /exports\/：50 B（50 字节），1 个文件/);
    assert.match(text, /exports\/t1\/movie\.mp4：50 B（50 字节）/);
    assert.match(text, /private-player：7 B（7 字节），1 个键/);
    assert.match(text, /blobs \/ export-plain:t1：7 B（7 字节）（文件）/);
    assert.match(text, /gitbb-v28：3 B（3 字节），1 条/);
    assert.match(text, /https:\/\/example\/export-download\/1：3 B（3 字节）/);
    assert.match(text, /没有。浏览器没有把占用拆开。/);
    assert.match(text, /WebKit 临时存储接口：没有/);
    assert.match(text, /这一页只核对/);
    assert.equal(text.includes("videos/a.pvid"), true);
    assert.equal(text.includes("清掉本站网站数据"), false);
  });

  it("占用比能列出的文件多出 1MB 以上时，说明这块历史空洞要备份后才能清掉", () => {
    const text = formatStorageReport(
      {
        usage: 8 * 1024 * 1024,
        opfs: [{ parts: ["videos"], name: "a.pvid", bytes: 1024 }],
      },
      formatBytes
    );
    assert.match(text, /先导出加密备份/);
    assert.match(text, /清掉本站网站数据/);
  });

  it("打开时先核对，这一版不删除多余文件，也不删加密视频", () => {
    const app = readFileSync(new URL("js/app.js", root), "utf8");
    const storage = readFileSync(new URL("js/storage.js", root), "utf8");
    const reportFn = app.slice(app.indexOf("async function showStorageReport"), app.indexOf("async function boot"));
    assert.match(reportFn, /measureSiteStorage/);
    assert.match(reportFn, /storageReportSummary/);
    assert.match(reportFn, /storageReportDetail/);
    assert.match(reportFn, /storage-report-summary/);
    assert.equal(/releaseTempPlaintext|removeEntry|caches\.delete|deleteExportPlain|deleteEncryptedVideo/.test(reportFn), false);
    const measure = storage.slice(storage.indexOf("export async function measureSiteStorage"));
    assert.match(measure, /usageDetails/);
    assert.match(measure, /indexedDB/);
    assert.match(measure, /caches\.keys/);
    assert.match(measure, /localStorage/);
    assert.match(measure, /webkitTemporaryStorage/);
    assert.match(measure, /getRegistrations/);
    assert.equal(/removeEntry|caches\.delete|idbDelete|deleteExportPlain|deleteEncryptedVideo/.test(measure), false);
    const boot = app.slice(app.indexOf("async function boot"));
    assert.match(boot, /showStorageReport/);
    assert.equal(/sweepLegacyExports|maybeCleanupTempPlaintext|releaseTempPlaintext/.test(boot), false);
    const sw = readFileSync(new URL("sw.js", root), "utf8");
    const activate = sw.slice(sw.indexOf('self.addEventListener("activate"'), sw.indexOf('self.addEventListener("fetch"'));
    assert.match(activate, /caches\.delete/);
    assert.match(activate, /gitbb-v/);
    assert.equal(/removeEntry/.test(activate), false);
  });
});
