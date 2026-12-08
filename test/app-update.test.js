import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  formatShanghaiUpdateTime,
  pickAppUpdateRecord,
  shouldShowAppUpdate,
} from "../js/app-update.js";

const root = new URL("..", import.meta.url);

describe("软件更新提示", () => {
  it("用上海时区写到年、月、日、时、分、秒", () => {
    assert.equal(formatShanghaiUpdateTime("Tue, 08 Dec 2026 09:28:55 GMT"), "2026年12月08日 17时28分55秒");
    assert.equal(formatShanghaiUpdateTime("2026-12-08T01:02:03Z"), "2026年12月08日 09时02分03秒");
    assert.equal(formatShanghaiUpdateTime("not-a-date"), "");
  });

  it("同一版本不再提示；解密或导出进行中不提示；没有发布时间不提示", () => {
    const publishedAt = "Tue, 08 Dec 2026 09:28:55 GMT";
    assert.equal(
      shouldShowAppUpdate({
        seenVersion: "",
        currentVersion: "gitbb-v26",
        publishedAt,
        exportActive: false,
      }),
      true
    );
    assert.equal(
      shouldShowAppUpdate({
        seenVersion: "gitbb-v26",
        currentVersion: "gitbb-v26",
        publishedAt,
        exportActive: false,
      }),
      false
    );
    assert.equal(
      shouldShowAppUpdate({
        seenVersion: "gitbb-v25",
        currentVersion: "gitbb-v26",
        publishedAt,
        exportActive: false,
      }),
      true
    );
    assert.equal(
      shouldShowAppUpdate({
        seenVersion: "",
        currentVersion: "gitbb-v26",
        publishedAt,
        exportActive: true,
      }),
      false
    );
    assert.equal(
      shouldShowAppUpdate({
        seenVersion: "",
        currentVersion: "gitbb-v26",
        publishedAt: "",
        exportActive: false,
      }),
      false
    );
  });

  it("取版本号最大且带发布时间的记录", () => {
    assert.deepEqual(
      pickAppUpdateRecord([
        { version: "gitbb-v25", publishedAt: "Tue, 08 Dec 2026 09:28:55 GMT" },
        { version: "gitbb-v26", publishedAt: "Tue, 08 Dec 2026 10:00:00 GMT" },
        { version: "other", publishedAt: "Tue, 08 Dec 2026 11:00:00 GMT" },
      ]),
      { version: "gitbb-v26", publishedAt: "Tue, 08 Dec 2026 10:00:00 GMT" }
    );
    assert.equal(pickAppUpdateRecord([{ version: "gitbb-v26", publishedAt: "" }]), null);
  });

  it("提示用的是发布响应的 Last-Modified，不是打开应用的时刻", () => {
    const sw = readFileSync(new URL("sw.js", root), "utf8");
    const install = sw.slice(sw.indexOf('self.addEventListener("install"'), sw.indexOf('self.addEventListener("activate"'));
    assert.match(install, /Last-Modified/);
    assert.match(install, /app-update\.json/);
    assert.equal(/publishedAt[\s\S]{0,80}Date\.now\(/.test(install), false);
    const app = readFileSync(new URL("js/app.js", root), "utf8");
    const fn = app.slice(app.indexOf("function exportWorkActive"), app.indexOf("async function boot"));
    assert.match(fn, /shouldShowAppUpdate/);
    assert.match(fn, /formatShanghaiUpdateTime/);
    assert.match(fn, /plainExport/);
    assert.match(fn, /exportStream/);
    assert.equal(/formatShanghaiUpdateTime\(\s*Date\.now\(/.test(fn), false);
    assert.match(app, /maybeShowAppUpdate\(\)/);
  });
});
