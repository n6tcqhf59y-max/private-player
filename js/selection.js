/**
 * 选择模式：全选和取消全选。只处理 id，不读取视频内容。
 */

export function allVideoIds(videos) {
  const ids = [];
  const seen = new Set();
  for (const video of Array.isArray(videos) ? videos : []) {
    const id = video?.id;
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export function selectAll(videos) {
  return new Set(allVideoIds(videos));
}

export function deselectAll() {
  return new Set();
}

export function canSelectAll(videos) {
  return allVideoIds(videos).length > 0;
}

export function canDeselectAll(selected) {
  return Boolean(selected && selected.size > 0);
}

export function selectedVideos(videos, selected) {
  const ids = selected instanceof Set ? selected : new Set(selected || []);
  return (Array.isArray(videos) ? videos : []).filter((video) => ids.has(video?.id));
}
