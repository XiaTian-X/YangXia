import type { Course } from "@yangxia/course-core";
import { buildPlayerPlan } from "@yangxia/course-core/player";
import { sha256Hex } from "../crypto/tokens.ts";
import { DEFAULT_SCRIPT_ID, listVoiceScripts, type VoiceScriptSpec } from "./voice-scripts.ts";

export interface MatchedVoiceWindow {
  scriptId: string;
  wavBytes: number;
  itemIndex: number;
  phaseGroup: string;
  narrationHash: string;
}

function itemMatchesSpec(course: Course, blockKind: string, item: Course["blocks"][number]["items"][number], spec: VoiceScriptSpec): boolean {
  const { source: s, coaching } = course;
  const m = spec.match;
  if (
    s.plan !== m.planFormat ||
    s.templates !== m.templatesVersion ||
    !m.approvedProducts.has(s.product) ||
    m.approvedProducts.get(s.product) !== course.age ||
    (m.week !== undefined && s.week !== m.week) ||
    (m.day !== undefined && s.day !== m.day) ||
    s.phase !== m.phase ||
    s.type !== m.segmentType ||
    blockKind !== m.blockKind ||
    item.exercise !== m.exercise ||
    item.name !== m.exerciseName ||
    item.mode !== m.mode ||
    Boolean(item.alternate) !== m.alternate ||
    Boolean(item.perSide) !== m.perSide ||
    !item.cues
  ) {
    return false;
  }
  if (m.tempo) {
    const t = item.tempo;
    if (
      !t ||
      t.start !== m.tempo.start ||
      t.up !== m.tempo.up ||
      t.down !== m.tempo.down ||
      t.top !== m.tempo.top ||
      t.bottom !== m.tempo.bottom
    ) {
      return false;
    }
  } else if (item.tempo !== undefined) {
    return false;
  }
  const { breath, how, points, errors, force } = item.cues;
  const reminders = coaching?.explain?.reminders ?? [];
  const digest = sha256Hex(
    JSON.stringify([breath, how, points, errors, force, ...reminders.map((r) => [r.id, r.at, r.text])]),
  );
  return digest === m.cuesHash;
}

/** 按受控稿本注册表匹配本课全部已核准的讲解窗口。不产生新事件，也不依赖课首绝对秒数。 */
export function matchVoiceWindows(course: Course): MatchedVoiceWindow[] {
  const { source: s, coaching, blocks } = course;
  if (
    course.edited ||
    s.offlineId ||
    s.half ||
    s.variant ||
    coaching?.training !== true ||
    coaching.part ||
    coaching.explain?.charsPerSecond !== 4
  ) {
    return [];
  }
  const scripts = listVoiceScripts();
  const candidates: { itemIndex: number; spec: VoiceScriptSpec }[] = [];
  let flatIdx = 0;
  for (const block of blocks) {
    for (const item of block.items) {
      for (const spec of scripts) {
        if (itemMatchesSpec(course, block.kind, item, spec)) {
          candidates.push({ itemIndex: flatIdx, spec });
          break;
        }
      }
      flatIdx++;
    }
  }
  if (!candidates.length) return [];

  const plan = buildPlayerPlan(course);
  const out: MatchedVoiceWindow[] = [];
  for (const { itemIndex, spec } of candidates) {
    const phaseGroup = `ex-${itemIndex}-explain`;
    const events = plan.timeline.events.filter((e) => e.phaseGroup === phaseGroup);
    if (
      events.length !== spec.totalSeconds ||
      sha256Hex(events[0].narration ?? "") !== spec.match.narrationHash ||
      !events.every(
        (e, i) =>
          e.state === "explain" &&
          e.itemIndex === itemIndex &&
          e.beatDur === 1 &&
          e.view?.explain?.secLeft === spec.totalSeconds - i &&
          e.view.explain.total === spec.totalSeconds &&
          Math.abs(e.time - events[0].time - i) < 0.00001 &&
          (i === 0 || !e.narration),
      )
    ) {
      continue;
    }
    out.push({
      scriptId: spec.scriptId,
      wavBytes: spec.wavBytes,
      itemIndex,
      phaseGroup,
      narrationHash: spec.match.narrationHash,
    });
  }
  return out;
}

/** 兼容既有单窗口调用：仅返回默认稿本 T022-r1 的匹配结果。 */
export function matchVoiceWindow(course: Course) {
  const hit = matchVoiceWindows(course).find((w) => w.scriptId === DEFAULT_SCRIPT_ID);
  return hit ? { itemIndex: hit.itemIndex, phaseGroup: hit.phaseGroup, narrationHash: hit.narrationHash } : null;
}
