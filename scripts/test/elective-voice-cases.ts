// 历史五项与步行候选的隔离核对。输入是合成的阅读和事实反例，不是课程格式，无播放、排课或记账能力。
import type { DayDecision, GuideSequence } from "../../packages/course-core/src/day.ts";

// 比较原文中的支点、实际拉伸部位和离开姿势的最后一句。顺序与练习无关，不复制用量。
export const references = [
  { name: "臀肌 · 仰卧 4 字", anchor: "抱住左大腿后侧", target: "右侧臀部深处", exit: "吸气，松开" },
  { name: "股四头肌", anchor: "手抓同侧脚踝", target: "大腿前侧", exit: "吸气，松手放下脚" },
  { name: "腘绳肌", anchor: "一腿伸直一腿屈膝", target: "大腿后侧", exit: "吸气，坐直" },
  { name: "髋屈肌 · 跪姿弓步", anchor: "单膝跪地", target: "后腿的大腿根前侧", exit: "吸气，髋退回来" },
  { name: "小腿 · 弓步压墙", anchor: "一腿后撤伸直", target: "后腿小腿肚", exit: "吸气，身体回正" },
] as const;

type Reference = typeof references[number];
type Side = "左" | "右";
type Step = GuideSequence["steps"][number];

// 比较时要求唯一匹配，不能靠序号取第一张卡，也不能把出口句从另一个动作拼过来。
export function sameExample(steps: Step[], ref: Reference) {
  const matches = steps.filter(step => step.name === ref.name);
  if (matches.length !== 1) return false;
  const step = matches[0];
  return step.perSide === true && step.text.includes(ref.anchor) && step.text.includes(ref.target)
    && step.breathing?.split("→").at(-1)?.trim() === ref.exit;
}

// 4 字的两种完整情形。只有本人所指和讲解所指一致，才算读对了这一侧。
export function figureFour(ankle: Side, knee: Side, heldThigh: Side, stretched: Side | undefined) {
  return ankle !== knee && knee === heldThigh && ankle === stretched;
}

type Fact = "未做" | "部分" | "完整" | "不明";

// 只列核对入口，不判定达标。传入的均为本次同一动作的人工事实。
// 同一侧多条不一致不能靠覆盖旧值消除。留空和明确未做要分开。
export function sideReview(facts: ReadonlyArray<readonly [Side, Fact]>) {
  const read = (side: Side) => {
    const seen = new Set(facts.filter(([s]) => side === s).map(([, f]) => f));
    return seen.size === 1 ? [...seen][0] : "不明";
  };
  return { 左: read("左"), 右: read("右") };
}

export interface WalkReport {
  actual: "未起步" | "连续" | "停下" | "离开步道" | "记不清";
  stages: readonly [Fact, Fact, Fact];
  evidence: "齐全" | "有冲突" | "缺证";
}

// 仅核对「停稳后应问什么」。音轨位置、耳机状态和屏幕状态均不构成实际步行事实。
export function walkReview({ actual, stages, evidence }: WalkReport) {
  // 原件缺证或冲突时仍保留本人所述，只读回原件。只有证据相符后才问已走部分。
  if (evidence !== "齐全" || actual === "记不清") return "待核";
  if (actual === "未起步") return stages.every(s => s === "未做") ? "未起步" : "待核";
  if (stages.includes("不明") || !stages.some(s => s === "完整" || s === "部分")) return "待核";
  // 未核清的跳段不能当作完整或自行补算。任何实际中断都不拼成一趟。
  if (stages.some((stage, i) => i > 0 && stage !== "未做" && stages[i - 1] !== "完整")) return "待核";
  if (actual !== "连续" || !stages.every(s => s === "完整")) return "核对已走部分";
  return "仍需本人核对完整条件";
}

// 给迟到事件做反向核对。一次点读独占一个对象，退回同一侧也不能复用旧请求。
// 允许核对仅表示这条文字仍属当前页面，不是音频可用、准予开课或完成。
interface Reading {
  request: symbol;
  owner: string;
  appointment: string;
  date: string;
  revision: string;
  move: string;
  side: Side;
  phase: "说明" | "退出";
}
export function currentLine(active: Reading | undefined, incoming: Reading, decision: DayDecision, restriction: string | null | undefined) {
  return !!active && decision === "照常" && restriction === null && active.request === incoming.request &&
    active.owner === incoming.owner && active.appointment === incoming.appointment && active.date === incoming.date &&
    active.revision === incoming.revision && active.move === incoming.move && active.side === incoming.side && active.phase === incoming.phase;
}
