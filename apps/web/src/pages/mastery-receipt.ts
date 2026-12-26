import type { AssessmentFormResponse, AssessmentListItem } from "../types.ts";

export interface MasterySubmission {
  version: number;
  ids: unknown[];
  record: Record<string, unknown>;
  product: string;
  attempt: number;
  templateHash?: string;
}

/** 历史结论照保存时的限制显示。即使答案本来就是否，限制变化仍须重新核对。 */
export function masteryLockChanged(blocked: unknown, current?: string) {
  const previous = Array.isArray(blocked) ? blocked : [];
  return current ? previous.length !== 1 || previous[0] !== current : previous.length !== 0;
}

export function matchesMastery(sent: MasterySubmission, record?: Record<string, unknown>) {
  if (!record || !record.conclusion || typeof record.conclusion !== "object" || record.kind !== "培训") return false;
  const { conclusion, ...stored } = record;
  const verdict = conclusion as Record<string, unknown>;
  if (verdict.attempt !== sent.attempt || !["掌握", "没掌握"].includes(String(verdict.result)) ||
      !["week2", "repeatWeek1", "week2KeepTraining"].includes(String(verdict.next))) return false;
  const ordered = (value: unknown) => JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);
  return ordered(stored) === ordered(sent.record);
}

/** 读取评估表和记录列表必须来自同一版，且仍在原成品、原周和原遍。 */
function sameAttempt(sent: MasterySubmission, latest: AssessmentFormResponse,
  list: { assessments: AssessmentListItem[]; version?: number }) {
  const { form, version } = latest;
  if (version === undefined || !Number.isSafeInteger(version) || version < sent.version ||
      list.version !== version || latest.templateHash !== sent.templateHash ||
      (version !== sent.version + 1 && !sent.templateHash) ||
      form.kind !== "培训" || form.product !== sent.product || form.segment !== sent.record.segment ||
      form.start !== sent.record.start || form.mastery?.start !== sent.record.start || form.mastery?.attempt !== sent.attempt ||
      !Array.isArray(list.assessments)) return;
  const known = new Set(sent.ids);
  const ids = new Set(list.assessments.map(a => a.id));
  if (ids.size !== list.assessments.length || known.size !== sent.ids.length ||
      !sent.ids.every(id => ids.has(id) && typeof id === "string" && id.trim())) return;
  return known;
}

/** 原先的记录全部仍在，且仅多一份逐项一致的评估。期间另存复盘也会增加档案版本。 */
export function findMastery(sent: MasterySubmission, latest: AssessmentFormResponse,
  list: { assessments: AssessmentListItem[]; version?: number }) {
  const known = sameAttempt(sent, latest, list);
  if (!known || latest.version === sent.version || list.assessments.length !== known.size + 1) return;
  const row = list.assessments.find(a => !known.has(a.id));
  if (row && typeof row.id === "string" && row.id.trim() && !row.archivedSegment && row.kind === "培训" &&
      row.date === sent.record.date && matchesMastery(sent, row.record)) return row;
}

/** 未见新增时只能由本人选择返回原周，不能据此宣布提交失败或自动重试。 */
export function noNewMastery(sent: MasterySubmission, latest: AssessmentFormResponse,
  list: { assessments: AssessmentListItem[]; version?: number }) {
  const known = sameAttempt(sent, latest, list);
  return !!known && known.size === list.assessments.length;
}
