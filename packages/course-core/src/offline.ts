// 离线每次导出有独立编号。摘要用于核对实际开播内容，无法证明本人完成或防止蓄意改写。
import type { Course } from "./types.ts";

export const OFFLINE_ID = /^[a-f0-9]{32}$/;
export const PLAYBACK_HASH = /^[a-f0-9]{64}$/;
export const RECEIPT_DIR = "离线导出";

/** 网页和命令行用相同的字节算 SHA-256。JSON 往返可能丢掉 undefined 或改变键顺序。 */
export function playbackText(course: Course): string {
  const { presentation, edited, ...content } = course;
  return JSON.stringify(content, (_, v: unknown) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : v);
}

export function plannedItems(course: Course) {
  return course.blocks.flatMap(b => b.items.map(it => ({
    exercise: it.exercise,
    setsPlanned: b.kind === "circuit" ? b.rounds : it.sets ?? 1,
  })));
}

export function offlineReceipt(course: Course, playbackHash: string) {
  if (!OFFLINE_ID.test(course.source.offlineId ?? "") || !PLAYBACK_HASH.test(playbackHash)) {
    throw new Error("缺少离线导出编号或内容摘要");
  }
  return {
    schema: "yangxia.offline-export/1",
    id: course.id,
    source: course.source,
    playbackHash,
    items: plannedItems(course),
  };
}

export type OfflineReceipt = ReturnType<typeof offlineReceipt>;

export function isReceipt(value: unknown): value is OfflineReceipt {
  const r = value as Partial<OfflineReceipt> | null;
  return !!r && r.schema === "yangxia.offline-export/1" && typeof r.id === "string" &&
    typeof r.source?.offlineId === "string" && OFFLINE_ID.test(r.source.offlineId) && typeof r.playbackHash === "string" &&
    PLAYBACK_HASH.test(r.playbackHash) && Array.isArray(r.items) && r.items.length > 0 &&
    r.items.every(i => typeof i?.exercise === "string" && Number.isInteger(i.setsPlanned) && i.setsPlanned > 0);
}
