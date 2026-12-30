// 周五候选仅复核纸面占时。沿用三站两坐旧测量，先重算逐句摘要，不能移作现行选修的口令或时长。
import { isDeepStrictEqual } from "node:util";
import { archivedTextKey, comparisons, paperCost, recordedLengths } from "./elective-voice-reading-dose.ts";
import { wallOrder } from "./elective-voice-reading-exit.ts";
import { rate } from "./elective-voice-reading-meter.ts";
import { route } from "./friday-voice.ts";

export const once = wallOrder;
export const oldTextKey = archivedTextKey;

export function historicalCost(version: string, textKey: string, variant: typeof comparisons[number]["variant"],
  previewInside: boolean, requests: readonly typeof wallOrder[number][]) {
  if (version !== route || textKey !== oldTextKey) return null;
  const scenario = comparisons.find(c => c.variant === variant);
  const sample = recordedLengths(version);
  if (!sample || !scenario) return null;
  const pre = sample.filter(s => s.kind === "预读").reduce((n, s) => n + s.frames, 0);
  let read = 0;
  for (const name of requests) {
    const row = sample.find(s => s.kind === "点读" && s.name === name);
    if (!row) return null;
    read += row.frames;
  }
  const occupied = paperCost(scenario).subtotal * rate + read + (previewInside ? pre : 0);
  const compare = (limit: number) => ({
    marginSeconds: (limit * rate - occupied) / rate,
    result: occupied > limit * rate ? "仅排除这组假设" : "其他经过待核",
  });
  return {
    rehearsalFrames: pre, requestFrames: read, accountedSeconds: occupied / rate,
    outsidePreviewSeconds: previewInside ? 0 : pre / rate,
    originalRound: compare(720), lowIntensityWindow: compare(1200),
    newTextSeconds: null, humanReadingSeconds: null, actualExitSeconds: null, realSessionSeconds: null,
  };
}

export type Span = {
  id: string;
  kind: "静态显示" | "主动阅读" | "点读" | "等待" | "走动准备" | "进入" | "保持" | "回位" |
    "换项" | "收尾" | "提前退出" | "锁屏" | "中断";
  from: number;
  to: number | null;
};

type Closed = Span & { to: number };
const overlap = (a: Closed, b: Closed) => a.from < b.to && b.from < a.to;

function union(rows: Closed[]) {
  let end = 0, ms = 0;
  for (const row of rows.toSorted((a, b) => a.from - b.from)) {
    ms += Math.max(0, row.to - Math.max(end, row.from));
    end = Math.max(row.to, end);
  }
  return ms;
}

// 单份合成原件、同一单调时钟的毫秒数。课外阅读和课内占时分别传入。
// 只返回有依据的占用下界。间隙、屏幕常亮、计时开始到关闭的差值不回填成身体经过。
export function observedCost(rows: readonly Span[]) {
  const originals = new Map<string, Span>();
  for (const r of rows) {
    if (!r.id.trim() || !Number.isSafeInteger(r.from) || r.from < 0 ||
        (r.to !== null && (!Number.isSafeInteger(r.to) || r.to <= r.from))) throw Error("原区间待核");
    if (originals.has(r.id) && !isDeepStrictEqual(r, originals.get(r.id))) throw Error("同号异文待核");
    originals.set(r.id, r);
  }
  const spans = [...originals.values()];
  const exits = spans.filter(r => r.kind === "收尾" || r.kind === "提前退出");
  if (exits.length > 1) throw Error("退场只能有一段，分开核两条退路");
  const exit = exits[0];
  const occupies = (r: Span) => r.kind !== "静态显示" && r.kind !== "锁屏" && r.kind !== "中断";
  // 退场是最后一段独占时间。相接可行，跨段或事后追加须先分清归属，不能截短、丢弃或合计。
  if (exit && spans.some(r => r !== exit && occupies(r) &&
      (r.from >= exit.from || (r.to !== null && r.to > exit.from)))) throw Error("退场时段及之后不能追加占时");
  // 屏幕或系统状态可能延续到课后。退场结束后才开始的状态不反推本次练习。
  const end = exit?.to;
  const all = end == null ? spans : spans.filter(r => r.from < end);
  const closed = all.filter((r): r is Closed => r.to !== null);
  const physical = closed.filter(r => ["走动准备", "进入", "保持", "回位", "换项", "收尾", "提前退出"].includes(r.kind));
  const reading = closed.filter(r => r.kind === "主动阅读" || r.kind === "点读");
  const problems = new Set<string>();
  if (all.some(r => r.to === null)) problems.add("有片段未核到结束");
  if (physical.some(a => reading.some(b => overlap(a, b)))) problems.add("阅读或点读占用动作时段");
  if (physical.some((a, i) => physical.slice(i + 1).some(b => overlap(a, b)))) problems.add("身体经过重叠");
  const breaks = closed.filter(r => r.kind === "锁屏" || r.kind === "中断");
  const waiting = closed.filter(r => r.kind === "等待");
  const held = physical.filter(r => r.kind === "保持");
  if (held.some(a => [...breaks, ...waiting].some(b => overlap(a, b)))) problems.add("保持被打断");
  const occupied = closed.filter(occupies);
  return {
    accountedMs: occupied.length ? union(occupied) : null,
    readingMs: reading.length ? union(reading) : null,
    heldMs: held.length && !problems.size ? union(held) : null,
    problems: [...problems], realSessionSeconds: null,
  };
}

if (import.meta.main) {
  console.log("周五三站两坐历史稿，合成时间对照。未经专业审核，不是医学建议，不能替代医生的判断。");
  const cases = [
    ["原对照", false, []], ["原对照", true, []], ["原对照", false, once],
    ["原对照", false, [...once, "椅坐四字"]], ["仅四字重复", false, once],
    ["五项均重复", true, once], ["五项均重复", true, [...once, "站姿股四头肌"]],
  ] as const;
  console.table(cases.map(([variant, pre, requests]) => {
    const r = historicalCost(route, oldTextKey, variant, pre, requests)!;
    return { 旧稿假设: variant, 窗内预读: pre, 点读次数: requests.length,
      已知秒数: r.accountedSeconds.toFixed(2), 原整轮差额: r.originalRound.marginSeconds.toFixed(2),
      恢复时段差额: r.lowIntensityWindow.marginSeconds.toFixed(2), 新稿实耗: "未知" };
  }));
}
