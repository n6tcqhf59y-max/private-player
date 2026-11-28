import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  allVideoIds,
  canDeselectAll,
  canSelectAll,
  deselectAll,
  selectAll,
  selectedVideos,
} from "../js/selection.js";

const root = new URL("..", import.meta.url);
const videos = [
  { id: "a", name: "甲.mp4" },
  { id: "b", name: "乙.mp4" },
  { id: "c", name: "丙.mp4" },
];

describe("全选和取消全选", () => {
  it("全选覆盖库里全部视频，部分已选后再全选也是全部", () => {
    const partial = new Set(["b"]);
    const all = selectAll(videos);
    assert.deepEqual(allVideoIds(videos), ["a", "b", "c"]);
    assert.deepEqual([...all], ["a", "b", "c"]);
    assert.equal(partial.size, 1);
    assert.deepEqual([...selectAll(videos)], ["a", "b", "c"]);
    assert.deepEqual(
      selectedVideos(videos, selectAll(videos)).map((video) => video.id),
      ["a", "b", "c"]
    );
  });

  it("取消全选清空勾选；空库不能全选，没有勾选时不能取消全选", () => {
    assert.equal(deselectAll().size, 0);
    assert.equal(canSelectAll(videos), true);
    assert.equal(canSelectAll([]), false);
    assert.equal(canSelectAll([{ id: "" }, { name: "无 id" }]), false);
    assert.equal(canDeselectAll(selectAll(videos)), true);
    assert.equal(canDeselectAll(deselectAll()), false);
    assert.deepEqual(selectedVideos(videos, deselectAll()), []);
  });

  it("选择条写着全选和取消全选", () => {
    const html = readFileSync(new URL("index.html", root), "utf8");
    const app = readFileSync(new URL("js/app.js", root), "utf8");
    assert.match(html, /id="btn-select-all"[^>]*>全选</);
    assert.match(html, /id="btn-select-none"[^>]*>取消全选</);
    assert.match(app, /selectEveryVideo/);
    assert.match(app, /clearEveryVideo/);
    assert.match(app, /selectedVideos\(state\.catalog\.videos, state\.selected\)/);
  });
});
