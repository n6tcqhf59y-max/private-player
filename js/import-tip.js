export const IMPORT_SUCCESS_TITLE = "视频导入成功";

export const IMPORT_SOURCE_TIP =
  "视频导入成功。源文件不需要的话请自行删除，不会影响已加密的视频。";

/** 一批里至少成功导入一个才提示一次。没导入或整批失败都不提示。 */
export function shouldShowImportSourceTip(importedCount) {
  const count = Number(importedCount);
  return Number.isInteger(count) && count >= 1;
}
