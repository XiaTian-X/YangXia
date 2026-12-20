import type { Course } from "@yangxia/course-core";
import { buildPlayerPlan } from "@yangxia/course-core/player";
import { sha256Hex } from "../crypto/tokens.ts";

// 首批逐个核对过的成品。更新模板或口播时重新对照原文，不能按动作名迁移。
const approved = new Map([
  ["18-39岁-居家版", "a18"], ["18-39岁-纯徒手版", "a18"],
  ["40-64岁-居家版", "a40"], ["40-64岁-纯徒手版", "a40"],
]);
const cuesHash = "fd0f354e5d0c0ecc61274100ed0d1cc2930333e4f19419bb3af742a61b261d4a";
const narrationHash = "de39d9bff0248704437dda46ebca90ef931ba8a6b6bfc37afa2719990d9da5a6";

export function matchVoiceWindow(course: Course) {
  const { source: s, coaching, blocks } = course;
  if (course.edited || s.offlineId || s.plan !== "yangxia.plans/1" || s.templates !== "v2026.12.13" ||
      !approved.has(s.product) || approved.get(s.product) !== course.age || s.week !== 1 || s.day !== "A" ||
      s.phase !== "起始" || s.type !== "标准" || s.half || s.variant ||
      coaching?.training !== true || coaching.part || coaching.explain?.charsPerSecond !== 4) return null;
  const block = blocks[0], item = block?.items[0];
  if (block?.kind !== "sets" || item?.exercise !== "squat" || item.name !== "徒手深蹲" ||
      item.mode !== "reps" || item.alternate || item.perSide || !item.cues ||
      item.tempo?.start !== "down" || item.tempo.up !== 1 || item.tempo.down !== 2 ||
      item.tempo.top !== undefined || item.tempo.bottom !== undefined) return null;
  const { breath, how, points, errors, force } = item.cues;
  const reminders = coaching.explain.reminders ?? [];
  if (sha256Hex(JSON.stringify([breath, how, points, errors, force, ...reminders.map(r => [r.id, r.at, r.text])])) !== cuesHash)
    return null;

  // 以现有时间轴为准。口播不产生新事件，也不依赖课首绝对秒数。
  const phaseGroup = "ex-0-explain";
  const events = buildPlayerPlan(course).timeline.events.filter(e => e.phaseGroup === phaseGroup);
  if (events.length !== 50 || sha256Hex(events[0].narration ?? "") !== narrationHash ||
      !events.every((e, i) => e.state === "explain" && e.itemIndex === 0 &&
        e.beatDur === 1 && e.view?.explain?.secLeft === 50 - i && e.view.explain.total === 50 &&
        Math.abs(e.time - events[0].time - i) < 0.00001 && (i === 0 || !e.narration))) return null;
  return { itemIndex: 0, phaseGroup, narrationHash };
}
