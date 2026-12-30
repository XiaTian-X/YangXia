// 隔离对照。只汇总有依据的实际记录，不能生成候选处方或取得排课资格。
import { addDays, isCalendarDate, lessonLabel, type ReadinessSpec } from "../../src/index.ts";
import { product } from "../elective-week.ts";

export const researchScope = "下肢灵活性与稳态步行仅供研究，不进入排课。未经专业审核，不是医学建议，不能替代医生的判断。";

const moves = ["股四头肌", "腘绳肌", "臀肌 · 仰卧 4 字", "髋屈肌 · 跪姿弓步", "小腿 · 弓步压墙"];
/** 只算同名保持秒数，不给新课分配时间。缺表、缺分侧或未知秒数不能当成零。 */
export function stretchComparison(spec: ReadinessSpec, days: string[]) {
  const sequence = (id: string) => {
    const rows = spec.stretches?.[id]?.steps;
    if (!rows?.length || new Set(rows.map(r => r.name)).size !== rows.length)
      throw Error("拉伸表缺失或动作重复");
    return rows.map(row => {
      if (typeof row.perSide !== "boolean" || !Number.isSafeInteger(row.seconds) || !(row.seconds! > 0))
        throw Error("分侧或原用量不明");
      if (moves.includes(row.name) && !row.perSide) throw Error("下肢动作缺少另一侧");
      return { name: row.name, seconds: row.seconds! * (row.perSide ? 2 : 1) };
    });
  };
  const rest = sequence("rest");
  if (moves.some(name => !rest.some(r => r.name === name))) throw Error("原恢复缺少下肢动作");
  const sum = (rows: typeof rest) => rows.reduce((n, row) => n + row.seconds, 0);
  const lower = sum(rest.filter(row => moves.includes(row.name)));
  if (sum(rest) !== spec.relax.find(item => item.id === "stretch")?.seconds) throw Error("原恢复时长与规则不一致");
  const expected: Record<string, number[]> = { A: [0, 1, 2, 3, 4], B: [], C: [], D: [0, 1, 3] };
  if (days.length !== 4 || new Set(days).size !== 4) throw Error("需要核齐四节主课");
  const after = days.map(day => {
    const label = lessonLabel(product, day);
    if (!label || !Object.hasOwn(expected, day)) throw Error("主课名称不明");
    const rows = sequence(day);
    if (moves.some((name, i) => rows.some(r => r.name === name) !== expected[day].includes(i)))
      throw Error("主课拉伸清单变化，重新核对同名项");
    return { title: label.title, byMove: moves.map(name => rows.find(r => r.name === name)?.seconds ?? 0) };
  });
  return { moves, after, lower, rest: sum(rest), remaining: sum(rest) - lower,
    afterTotal: after.flatMap(row => row.byMove).reduce((n, s) => n + s, 0) };
}

export interface Observation {
  id: string; date: string;
  // 已核的量只限实际发生的部分。不同侧和不同阶段按各自单位分开，不用时段长度填充。
  status: "planned" | "partial" | "complete" | "unknown";
  seconds?: Readonly<Record<string, number>>;
}

/** 同一安排在每个窗口内只占一次。没有实际依据的日期和未核的量分别保留。 */
export function rolling(date: string, seenDates: ReadonlySet<string>, entries: readonly Observation[]) {
  if (!isCalendarDate(date)) throw Error("请先核对档案日期");
  const facts = new Map<string, Observation>();
  for (const e of entries) {
    if (!e.id.trim() || !isCalendarDate(e.date)) throw Error("缺原安排编号或原日期");
    if (!["planned", "partial", "complete", "unknown"].includes(e.status) || (e.status === "planned" && e.seconds))
      throw Error("预留与实际记录必须分开");
    const last = facts.get(e.id);
    if (last && last.date !== e.date) throw Error("同一安排有不同日期");
    if (last && e.status === "planned") continue;
    if (last && last.status !== "planned") {
      if (last.status !== e.status || !sameAmounts(last.seconds, e.seconds)) throw Error("同一安排的实际记录有冲突");
      continue;
    }
    facts.set(e.id, e);
  }
  const dates = (from: string) => Array.from({ length: 7 }, (_, i) => addDays(from, i));
  return dates(addDays(date, -6)).map(from => {
    const to = addDays(from, 6);
    const window = [...facts.values()].filter(e => e.date >= from && e.date <= to);
    const pending: string[] = [], planned: string[] = [];
    const known = new Map<string, number>();
    for (const e of window) {
      if (e.status === "planned") { planned.push(e.id); continue; }
      // 部分实练已知，不代表剩余量或能否再做已核实。
      if (e.status !== "complete" || !e.seconds || !Object.keys(e.seconds).length) pending.push(e.id);
      for (const [part, seconds] of Object.entries(e.seconds ?? {})) {
        const total = (known.get(part) ?? 0) + seconds;
        if (!part.trim() || !Number.isSafeInteger(seconds) || seconds <= 0 || !Number.isSafeInteger(total))
          throw Error("无法核对实际量");
        known.set(part, total);
      }
    }
    return { from, to, planned, pending, known: Object.fromEntries(known),
      unverifiedDates: dates(from).filter(d => !seenDates.has(d)) };
  });
}

function sameAmounts(a?: Observation["seconds"], b?: Observation["seconds"]) {
  if (!a || !b) return a === b;
  return Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && b[k] === v);
}
