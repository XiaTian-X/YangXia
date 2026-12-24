import { courseLabel, DECLARATION, type Course } from "@yangxia/course-core";
import type { ScheduleResponse, TabId } from "../types.ts";

export interface PendingCard {
  id: string;
  toolName: string;
  summary: string;
  preview?: Record<string, unknown> | null;
  // [] 表示已核对且无警告。旧详情中没有此字段，不能推定没有警告。
  warnings?: { path: string; message: string }[];
  expiresAt?: string;
}

export function samePreview(a: PendingCard, b: PendingCard) {
  return a.id === b.id && a.toolName === b.toolName && a.summary === b.summary &&
    JSON.stringify(a.preview) === JSON.stringify(b.preview);
}

// 仅合并同一卡片的同一份预览。服务端提供截止时间，本机不推算剩余时间。
export function mergePreview(card: PendingCard, prior?: PendingCard): PendingCard {
  if (!prior || !samePreview(prior, card)) return card;
  if (!card.warnings) return { ...card, warnings: prior.warnings };
  const warnings = [...card.warnings];
  for (const w of prior.warnings ?? []) {
    if (!warnings.some(i => i.path === w.path && i.message === w.message)) warnings.push(w);
  }
  return { ...card, warnings };
}

export function completePreview(card: PendingCard) {
  const preview = card.preview;
  if (!preview || !text(card.summary) || !Array.isArray(card.warnings) || !card.warnings.every(w => text(w?.message)) ||
      !Number.isFinite(Date.parse(card.expiresAt ?? ""))) return false;
  if (card.toolName === "publish_course") {
    return preview.action === "publish_course_senior_no_fall" && preview.confirmedNoFall === true &&
      Number.isInteger(preview.week) && text(preview.day) && typeof preview.half === "boolean";
  }
  if (preview.action !== card.toolName) return false;
  switch (card.toolName) {
    case "submit_weekly_review": return object(preview.review) && text(preview.text) && Array.isArray(preview.changes) &&
      Array.isArray(preview.unresolved) && Number.isInteger(preview.retired);
    case "submit_assessment": return text(preview.kind) && text(preview.date) && object(preview.computedConclusion);
    case "open_next_segment": return object(preview.newEntry) && object(preview.training);
    case "archive_segment": return Number.isInteger(preview.segment) && Number.isInteger(preview.currentSegment);
    case "update_screening_and_doctor": return Array.isArray(preview.fields) && preview.fields.length > 0 &&
      preview.fields.every(key => text(key) && Object.hasOwn(preview, key));
    case "update_conditions_and_choices": return object(preview.conditions) && Array.isArray(preview.relaxed);
    case "update_schedule_and_segment": return "latestSegment" in preview && "wake" in preview && "bedtime" in preview;
    default: return false;
  }
}

type Destination = Extract<TabId, "schedule" | "profiles" | "assess" | "docs">;
export const destinations: Record<Destination, string> = {
  schedule: "排课中心",
  assess: "评估与复盘",
  docs: "饮食与模板",
  profiles: "家庭与档案",
};

const operations: Record<string, [string, Destination]> = {
  update_screening_and_doctor: ["筛查与同意记录", "profiles"],
  update_progress_log: ["个人进度", "assess"],
  update_conditions_and_choices: ["训练条件", "profiles"],
  update_schedule_and_segment: ["计划设置", "profiles"],
  open_next_segment: ["新阶段", "assess"],
  update_body_and_playback: ["档案设置", "profiles"],
  submit_assessment: ["评估", "assess"],
  submit_weekly_review: ["复盘", "assess"],
  save_monthly_summary: ["月度总结", "docs"],
  generate_plan_sheet: ["个人计划单", "docs"],
  publish_course: ["课程", "schedule"],
  save_meal_plan: ["菜单", "docs"],
  archive_segment: ["阶段归档", "profiles"],
};

export function operation(tool: string) {
  return Object.hasOwn(operations, tool) ? operations[tool] : undefined;
}

export type Decision = "confirm" | "cancel";
type Fields = Record<string, unknown>;
const object = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const list = (v: unknown) => Array.isArray(v) ? v : [];
const issues = (v: unknown) => list(v).map(i => i?.message).filter(text);
export const checks = (items: unknown): string[] => list(items).filter(i => text(i?.ask)).map(i => {
  const recorded = i.kind === "condition" && !i.requiresYes ?
    "档案记的是" + (i.recorded === true ? "是" : i.recorded === false ? "否" : "没确认（按保守版本）") : "";
  return [i.ask, recorded, i.hint, i.stop].filter(text).join(" ");
});

interface CoursePart { name: string; id: string; follow: string[]; notes: string[] }

function part(data: unknown): CoursePart | undefined {
  if (!object(data) || !text(data.courseName) || !text(data.courseRecordId) ||
      !Array.isArray(data.follow) || !Array.isArray(data.notes) || !data.notes.every(text)) return;
  const follow: string[] = [];
  for (const item of data.follow) {
    if (text(item)) follow.push(item);
    else if (object(item) && text(item.name) && text(item.reason)) follow.push(item.name + " · " + item.reason);
    else return;
  }
  return { name: data.courseName, id: data.courseRecordId, follow, notes: data.notes };
}

export interface Receipt {
  tool: string;
  status: "saved" | "cancelled" | "unknown" | "refused" | "stale";
  title: string;
  summary?: string;
  reason?: string;
  warnings?: string[];
  course?: {
    parts: CoursePart[];
    partsNote?: string;
    checks: string[];
  };
}

export function uncertain(tool: string, decision: Decision, reason?: string): Receipt {
  return { tool, status: "unknown", reason, title: decision === "cancel" ? "尚不能确认是否已取消" : "还不能确定是否已保存" };
}

const directTools = new Set(["publish_course", "generate_plan_sheet", "save_meal_plan", "save_monthly_summary",
  "update_progress_log", "update_conditions_and_choices", "update_body_and_playback"]);

// 只用于当次流式结果。即使随后对话读取失败，也能从原操作找到业务核对入口。
export function directReceipt(tool: string, result: unknown): Receipt | undefined {
  if (!directTools.has(tool) || (object(result) && (result.pendingConfirmation === true || result.ok === false))) return;
  return savedReceipt(tool, result) ?? uncertain(tool, "confirm", "本次返回的信息不完整。");
}

// 只接收当次成功结果的业务字段。工具摘要、待确认预览、模型回复都不是交付凭证。
export function savedReceipt(tool: string, result: unknown, card?: PendingCard): Receipt | undefined {
  const op = operation(tool);
  if (!card && !directTools.has(tool)) return;
  if (!op || !object(result) || result.ok !== true ||
      (result.pendingConfirmation !== undefined && result.pendingConfirmation !== false) || !object(result.data)) return;
  const data = result.data;
  const warnings = issues(data.warnings);
  if (tool === "publish_course") {
    const first = part(data);
    if (!first || data.declaration !== DECLARATION || !Array.isArray(data.checks)) return;
    let parts = [first];
    if (data.parts !== undefined || data.partsNote !== undefined) {
      if (!Array.isArray(data.parts) || data.parts.length < 2 || !text(data.partsNote)) return;
      parts = [];
      const ids = new Set<string>();
      for (const item of data.parts) {
        const next = part(item);
        if (!next || ids.has(next.id)) return;
        ids.add(next.id);
        parts.push(next);
      }
      if (parts[0].id !== first.id || parts[0].name !== first.name) return;
    }
    return {
      tool, status: "saved", title: "已收到课程发布结果", warnings,
      course: { parts, checks: checks(data.checks), partsNote: text(data.partsNote) ? data.partsNote : undefined },
    };
  }
  if (typeof data.version !== "number" || !Number.isSafeInteger(data.version) || data.version < 1 ||
      ((op[1] === "docs" || tool === "submit_weekly_review" || tool === "submit_assessment") && !text(data.id))) return;
  const week = card?.preview?.week;
  const prefix = tool === "submit_weekly_review" && typeof week === "number" ? `第 ${week} 周` : "";
  if (list(data.invalidatedCourses).length) warnings.push("有课程已作废，请到排课中心核对并同步手机。");
  if (list(data.unresolved).length) warnings.push("仍有待核记录，继续停课。", ...issues(data.unresolved));
  return { tool, status: "saved", title: prefix + op[0] + "已保存", warnings };
}

export function confirmationReceipt(card: PendingCard, decision: Decision, response: unknown): Receipt {
  const tool = card.toolName;
  if (object(response) && response.ok === true && object(response.result)) {
    if (decision === "confirm") return savedReceipt(tool, response.result, card) ?? uncertain(tool, decision);
    const r = response.result;
    // 当前服务端取消成功只有这条固定回执，没有业务数据。陌生消息不能证明已经取消。
    if (r.ok === true && (r.pendingConfirmation === undefined || r.pendingConfirmation === false) &&
        r.data === undefined && r.message === "已取消该操作，未对档案做任何修改") {
      return { tool, status: "cancelled", title: "本次操作已取消" };
    }
  }
  return uncertain(tool, decision);
}

interface CourseLookup {
  activeCourses: (Pick<ScheduleResponse["activeCourses"][number], "id" | "status" | "batchId" | "week"> &
    { envelope?: { course: Course } })[];
  invalidatedCourses: { id: string }[];
  calendar?: { managed: boolean; paused: boolean; published: { batchId?: string; date: string }[] };
  date?: string;
}

// 只按本次发布的记录编号找回。无日期或非当日也不据此判断可以开练。
export function courseStatus(course: NonNullable<Receipt["course"]>, schedule: CourseLookup) {
  const find = (id: string) => schedule.activeCourses.find(c => c.id === id && c.status === "active");
  if (course.parts.some(p => schedule.invalidatedCourses.some(c => c.id === p.id))) {
    return "本次发布中有课程已作废，请勿沿用。";
  }
  const first = find(course.parts[0].id);
  if (!first || course.parts.some(p => find(p.id)?.batchId !== first.batchId)) return "未能核对全部课程，可能已撤回或更换。";
  if (schedule.calendar?.paused) return "计划仍暂停，请到排课中心核对恢复条件。";
  const entry = schedule.calendar?.published.find(c => c.batchId === first.batchId);
  if (schedule.calendar?.managed && !entry) return "未在周课表中找到本次安排，请重新核对。";
  const label = first.envelope?.course && courseLabel(first.envelope.course);
  return [entry?.date, `第 ${first.week} 周`, label?.title, label?.category, entry && entry.date !== schedule.date ? "不在今天" : ""].filter(Boolean).join(" · ");
}
