/**
 * 三站两坐的隔离复核。只核对现有观察的相对时刻，不生成训练单、个人记录或动作计时器。
 * node packages/course-core/test/research/flex-seated.ts
 */
import { researchScope } from "./load.ts";
import { loadTemplates } from "../../src/node.ts";
import { addDays, type TemplateBundle } from "../../src/index.ts";
import { start, wednesday } from "../elective-week.ts";
import { rolling, type Observation } from "./load.ts";
import { compareFlexWeek } from "./flex-day.ts";
import { auditVisit, compareDose, wallSeat, type DoseScenario, type Visit } from "./flex-route.ts";

export const moves = ["站姿股四头肌", "站姿小腿", "站姿髋屈肌", "椅坐四字", "椅坐腘绳肌"] as const;
const transfers = ["同墙换手", "墙到椅背", "椅背到椅座", "坐稳换项"] as const;
type Row = Visit["phases"][number] & {
  item: typeof moves[number] | typeof transfers[number] | "全程";
  side?: "左" | "右";
  // 坐姿先回正再解除搭腿或收脚，不能用保持截止时刻冒认已回位。
  returned?: { uprightAt: number; release: "解除搭腿" | "收回伸出的脚"; releasedAt: number; feetFlatAt: number };
  frontStable?: boolean;
  // 仅核既有匿名资料，不要求本人两手就位时操作手机。图片只说明接触区域。
  contact?: {
    raisedLeg: "左" | "右"; ankleOn: "对侧大腿" | "对侧膝" | "未知";
    hands: "踝附近和膝附近" | "双手在大腿" | "未知"; pressesKnee: boolean | null;
  };
};
type Seat = {
  clearPath: boolean; fixedChair: boolean;
  leftBack: number; atFront: number; stoodStill: number; touchedSeat: number; feetFlat: number; stable: number;
};
export type SeatedTrace = Omit<Visit, "phases"> & {
  route: string;
  scenario: DoseScenario;
  phases: readonly Row[];
  seat?: Seat;
  // 从椅背到椅面和结束后的独立离椅是不同事实，时间戳不替代能力证据。
  independentTransfer?: boolean;
  independentDeparture?: boolean;
  // 匿名既有资料。回放结束或计时归零并不能证明身体已稳。
  outcome: "坐稳收尾" | "主动结束" | "因故停止" | "待核";
};

function sameRoute(phases: readonly Row[]) {
  let first: Row["side"];
  return phases.every((p, i) => {
    if (p.item !== "坐稳换项" && p.frontStable !== undefined) return false;
    if (p.step === "准备" || p.step === "收尾" || p.step === "退出")
      return p.item === "全程" && p.side === undefined && p.returned === undefined;
    // 原核对表每项七段，项间一段。仅在 auditVisit 已核对顺序后核身份。
    const column = (i - 1) % 8;
    const index = Math.floor((i - 1) / 8);
    if (p.step === "转位") return p.item === transfers[index] && p.side === undefined && p.returned === undefined &&
      (p.item !== "坐稳换项" || p.frontStable === true);
    if (p.item !== moves[index]) return false;
    if (p.step === "换侧") return p.side === undefined && p.returned === undefined;
    if (p.side !== "左" && p.side !== "右") return false;
    if (column === 0) first = p.side;
    if (column < 3 ? p.side !== first : p.side === first) return false;
    if (index < 3 || p.step !== "回位") return p.returned === undefined;
    if (!p.returned) return false;
    const { uprightAt, release, releasedAt, feetFlatAt } = p.returned;
    return release === (index === 3 ? "解除搭腿" : "收回伸出的脚") &&
      [uprightAt, releasedAt, feetFlatAt].every(Number.isSafeInteger) &&
      p.start < uprightAt && uprightAt < releasedAt && releasedAt <= feetFlatAt && feetFlatAt <= p.end;
  });
}

function splitSeat(p: Row, seat?: Seat) {
  if (seat?.clearPath !== true || seat.fixedChair !== true) return null;
  const { leftBack, atFront, stoodStill, touchedSeat, feetFlat, stable } = seat;
  const t = [leftBack, atFront, stoodStill, touchedSeat, stable];
  // 脚落地可与触椅或坐稳同时核实，不能要求再抬脚或晚一拍确认。
  if (leftBack < p.start || stable !== p.end || !Number.isSafeInteger(feetFlat) || feetFlat < touchedSeat || feetFlat > stable ||
      t.some((n, i) => !Number.isSafeInteger(n) || i > 0 && n <= t[i - 1])) return null;
  return {
    beforeRelease: leftBack - p.start, aroundChair: atFront - leftBack,
    steadyBeforeSit: stoodStill - atFront, toSeat: touchedSeat - stoodStill, settle: stable - touchedSeat,
  };
}

export function auditSeatedVisit(visit: SeatedTrace, reservedSeconds: number) {
  if (visit.route !== wallSeat) throw Error("请先核对三站两坐的路线版本");
  if (visit.scenario !== "teaching") throw Error("用量对照不能当成教学路线的实耗");
  const { phases, seat, pauses, narration } = visit;
  // 迟到点读单列冲突；只把和本人实际经过重叠的部分交给通用时钟，不能用音轨拖长退出。
  const overlap = narration.flatMap(r => {
    if (!Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end) || r.start >= r.end ||
        !Number.isSafeInteger(r.end - r.start)) throw Error("点读区间无效");
    const start = Math.max(r.start, visit.began);
    const end = Math.min(r.end, visit.stableEnd ?? r.end);
    return end > start ? [{ start, end }] : [];
  });
  const clock = auditVisit({ ...visit, narration: overlap }, reservedSeconds);
  // narration 只放真实点读区间，常驻文字不占独立时段。只在辨侧空档点读，迟到的段不删掉实耗。
  const reads = [...narration].sort((a, b) => a.start - b.start);
  const playbackConflict = reads.some((r, i) =>
    r.start < visit.began || (visit.stableEnd !== null && r.end > visit.stableEnd) ||
    (i > 0 && r.start < reads[i - 1].end) || pauses.some(p => r.start < p.end && p.start < r.end) ||
    !phases.some((p, j) => j > 0 && p.step === "进入" && phases[j - 1].end <= r.start && r.end <= p.start));
  const index = phases.findIndex(p => p.step === "转位" && p.item === "椅背到椅座");
  const ordered = clock.ordered && sameRoute(phases);
  const positions = phases.filter(p => p.item === "椅坐四字" && p.step === "保持");
  const contactVerified = ordered && positions.length === 2 && positions.every(p => {
    const c = p.contact;
    return c?.raisedLeg === p.side && c?.ankleOn === "对侧大腿" &&
      c.hands === "踝附近和膝附近" && c.pressesKnee === false;
  }) && phases.every(p => !p.contact || positions.includes(p));
  const transfer = phases[index];
  const parts = ordered && transfer && !pauses.some(p => p.start < transfer.end && transfer.start < p.end)
    ? splitSeat(transfer, seat) : null;
  const around = parts && seat ? {
    ...parts, toFirstContact: seat.touchedSeat - visit.began, toStableSeat: seat.stable - visit.began,
  } : null;
  const last = phases.at(-1);
  const early = visit.stopped && (visit.outcome === "主动结束" || visit.outcome === "因故停止");
  const exitKnown = early && ordered && last?.step === "退出" && last.end === visit.stableEnd &&
    clock.exitPath[0] != null;
  // 不以本次退出、时钟落窗或所有观察项齐全证明准入、剂量、完成或可重新开始。
  const comparable = clock.comparable && visit.stopped === false && ordered && contactVerified && !!around && !playbackConflict &&
    visit.outcome === "坐稳收尾";
  // 仅逐侧列出实耗与纸面参照的差值，不定达标误差，不拼接左右两侧，也不改已有时长。
  const differences = comparable ? {
    preparation: clock.preparation[0]! - 300_000,
    holds: clock.holds.map(ms => ms! - 30_000),
  } : null;
  // 区分“时序能还原”和“同用量可对照”。这里只作同口径比对，不给个人定误差或判达标。
  const sameDose = differences && differences.preparation === 0 && differences.holds.every(ms => ms === 0);
  // 缺少时刻时不能推定独立完成，但已知需要协助的事实仍然有效。
  const independentTransfer = visit.independentTransfer === false ? false
    : around && visit.independentTransfer === true ? true : null;
  const independentDeparture = typeof visit.independentDeparture === "boolean" ? visit.independentDeparture : null;
  const independent = independentTransfer === false || independentDeparture === false ? false
    : independentTransfer && independentDeparture;
  return {
    ...clock, ordered, comparable, around, playbackConflict, contactVerified, differences, sameDose, independent,
    independentTransfer, independentDeparture,
    endState: exitKnown ? "仅保留中止与已知部分" : !comparable ? "待核" : !sameDose ? "用量不同，仅保留实际经过" :
      independent === false ? "已记录转位或离椅需要协助" : independent ? "可对照同用量经过" : "独立退出未核实",
    beforeSeatHolds: around ? clock.holds.slice(0, 6) : null,
    afterSeatHolds: around ? clock.holds.slice(6) : null,
    reviewOnly: true, publishable: false, supportLoad: null,
  };
}

/** 核实过的原课后保持记录按原日、原部分编号区分。点读、站髋、午间走动不属于其中任何一项。 */
type ReferencePart = Observation & {
  seconds?: Partial<Record<"quadLeft" | "quadRight" | "calfLeft" | "calfRight", number>>;
};
const referenceSides = ["quadLeft", "quadRight", "calfLeft", "calfRight"] as const;

/** 跨周只汇总确有记录的部分。不与表列保持或未发生的选修相加，缺少依据的侧保留未知。 */
export function seatedWindows(t: TemplateBundle, scenario: DoseScenario = "teaching",
    parts: readonly ReferencePart[] = []) {
  const week = compareFlexWeek(t);
  const dose = compareDose(week, scenario);
  if (parts.some(p => Object.keys(p.seconds ?? {}).some(key => !referenceSides.some(s => s === key))))
    throw Error("只能对照同姿势、同一侧的课后保持");
  const recorded = rolling(wednesday, new Set(), parts);
  const matched = week.rows.flatMap((_, i) => i < 2 || i >= 8 ? [i] : []);
  if (week.rows.length !== 10 || week.positions[0].name !== "股四头肌" ||
      week.positions[4].name !== "小腿 · 弓步压墙") throw Error("不能核对原表同名项");
  return week.windows.map((w, j) => ({
    from: w.from, to: w.to, unverified: w.withoutActualEvidence, scenario,
    // 表列数只取本周四节，不悄悄补上前周末的培训部分或尚未获准的下周主课。
    outsideWeek: w.withoutActualEvidence.filter(date => date < start || date > addDays(start, 6)),
    same: matched.map((i, k) => ({
      name: week.rows[i].name, side: week.rows[i].side, original: w.perSide[i],
      comparison: w.perSide[i] + dose.perSide[i < 2 ? 0 : 1],
      recordedOnly: recorded[j].known[referenceSides[k]] ?? null,
    })),
    unresolvedParts: recorded[j].pending, plannedOnly: recorded[j].planned,
    separate: moves.slice(2), actual: null, publishable: false,
  }));
}

if (import.meta.main) {
  const t = await loadTemplates();
  const week = compareFlexWeek(t);
  const comparisons = (["teaching", "repeatFigureFour", "repeatAll"] as const).map(s => compareDose(week, s));
  console.log(JSON.stringify({ scope: researchScope, reviewOnly: true, comparisons, windows: seatedWindows(t), actualMinutes: null, publishable: false }, null, 2));
}
