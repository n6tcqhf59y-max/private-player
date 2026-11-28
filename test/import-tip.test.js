import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  IMPORT_SOURCE_TIP,
  IMPORT_SUCCESS_TITLE,
  shouldShowImportSourceTip,
} from "../js/import-tip.js";

const root = new URL("..", import.meta.url);

function readRoot(path) {
  return readFileSync(new URL(path, root), "utf8");
}

describe("导入成功后的源文件提示", () => {
  it("至少成功一个才提示一次，没导入或全部失败不提示", () => {
    assert.equal(shouldShowImportSourceTip(0), false);
    assert.equal(shouldShowImportSourceTip(-1), false);
    assert.equal(shouldShowImportSourceTip(Number.NaN), false);
    assert.equal(shouldShowImportSourceTip(1.5), false);
    assert.equal(shouldShowImportSourceTip(1), true);
    assert.equal(shouldShowImportSourceTip(4), true);
    assert.equal(
      IMPORT_SOURCE_TIP,
      "视频导入成功。源文件不需要的话请自行删除，不会影响已加密的视频。"
    );
    assert.equal(IMPORT_SUCCESS_TITLE, "视频导入成功");
  });

  it("提示在整批导入结束后出现一次，不删除源文件", () => {
    const app = readRoot("js/app.js");
    const start = app.indexOf("async function importFiles");
    const end = app.indexOf("function showImportSourceSheet");
    const body = app.slice(start, end);
    assert.equal(body.includes("showImportSourceSheet()"), true);
    assert.equal(body.includes("imported += 1"), true);
    assert.equal(body.split("showImportSourceSheet").length - 1, 1);
    assert.equal(body.includes("已放入"), false);
    assert.equal(body.includes("unlink"), false);
    assert.equal(body.includes("removeEntry"), false);
    const tip = app.slice(end, app.indexOf("async function playFromLibrary"));
    assert.match(tip, /IMPORT_SOURCE_TIP/);
    assert.match(tip, /IMPORT_SUCCESS_TITLE/);
    assert.match(tip, /label: "确定"/);
    assert.match(readRoot("js/export.js"), /导出完毕/);
    assert.match(app, /function showExportDoneSheet/);
  });
});
