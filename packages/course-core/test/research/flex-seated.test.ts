import { describe, expect, it } from "vitest";
import { fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules } from "../helpers.ts";
import { compareFlexWeek } from "./flex-day.ts";
import { compareDose, compareReading, wallSeat } from "./flex-route.ts";
import { auditSeatedVisit, seatedWindows, type SeatedTrace } from "./flex-seated.ts";

const t = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(),
  readProduct: fixtureReadProduct, templateHash: "original" };
const week = compareFlexWeek(t);
const audit = (v: SeatedTrace) => auditSeatedVisit(v, week.timing.reserved);
type Phase = SeatedTrace["phases"][number];

// 合成整数刻度仅用于制造前后次序、重叠与 1 毫秒边界，绝非人体动作时长。
function fixture(rightFirst = false, useReferenceTimes = false) {
  const phases: Phase[] = [];
  let next = 0;
  function add(step: Phase["step"], item: Phase["item"], side?: Phase["side"], upright = false) {
    const length = useReferenceTimes && step === "准备" ? 300_000 :
      useReferenceTimes && step === "保持" ? 30_000 : 10;
    phases.push({ start: next, end: next + length, step, item, side,
      contact: item === "椅坐四字" && step === "保持" ? { raisedLeg: side!, ankleOn: "对侧大腿",
        hands: "踝附近和膝附近", pressesKnee: false } : undefined,
      frontStable: item === "坐稳换项" ? true : undefined,
      returned: upright ? { uprightAt: next + 2, release: item === "椅坐四字" ? "解除搭腿" : "收回伸出的脚",
        releasedAt: next + 6, feetFlatAt: next + 8 } : undefined });
    next += length;
  }
  add("准备", "全程");
  const items = ["站姿股四头肌", "站姿小腿", "站姿髋屈肌", "椅坐四字", "椅坐腘绳肌"] as const;
  const moves = ["同墙换手", "墙到椅背", "椅背到椅座", "坐稳换项"] as const;
  items.forEach((item, i) => {
    if (i) add("转位", moves[i - 1]);
    const right = i % 2 === 0 ? rightFirst : !rightFirst;
    for (const first of [true, false]) {
      const side = right === first ? "右" : "左";
      if (!first) add("换侧", item);
      add("进入", item, side);
      add("保持", item, side);
      add("回位", item, side, i >= 3);
    }
  });
  add("收尾", "全程");
  const start = phases.find(p => p.item === "椅背到椅座")!.start;
  return { route: wallSeat, scenario: "teaching", began: 0, stableEnd: next, outcome: "坐稳收尾", stopped: false,
    seat: { clearPath: true, fixedChair: true, leftBack: start + 1, atFront: start + 5, stoodStill: start + 6,
      touchedSeat: start + 8, feetFlat: start + 8, stable: start + 10 },
    phases, pauses: [], narration: [] } satisfies SeatedTrace;
}

describe("核对墙边到坐稳的实际经过，不复用原路线的结论", () => {
  it.each([true, false])("每项起侧均能独立核实，绕椅落座只计一次，先右 %s", right => {
    const v = fixture(right);
    const result = audit(v);
    expect(result).toMatchObject({ comparable: true, contactVerified: true, elapsed: v.stableEnd, publishable: false,
      supportLoad: null, independentDeparture: null, independentTransfer: null,
      around: { beforeRelease: 1, aroundChair: 4, steadyBeforeSit: 1, toSeat: 2, settle: 2,
        toStableSeat: v.seat.stable, toFirstContact: v.seat.touchedSeat } });
    expect(result.transfers).toEqual([10, 10, 10, 10]);
    expect(result.beforeSeatHolds).toHaveLength(6);
    expect(result.afterSeatHolds).toHaveLength(4);
    expect(result).not.toHaveProperty("completed");
  });

  it("旧版、未知版和次数对照都不能借用本次时间线", () => {
    const v = fixture();
    expect(wallSeat).toBe("wall-first-seated-v2");
    for (const route of ["wall-first-seated-v1", "", "wall-first-seated-v3"])
      expect(() => audit({ ...v, route })).toThrow(/路线版本/);
    for (const scenario of ["repeatFigureFour", "repeatAll"] as const)
      expect(() => audit({ ...v, scenario })).toThrow(/用量/);
    // 只有骨架可比。这里的合成毫秒刻度远不等于动作剂量，也不证明独立退出。
    const result = audit({ ...v, independentTransfer: true, independentDeparture: false });
    expect(result).toMatchObject({ independentTransfer: true, independentDeparture: false, publishable: false,
      sameDose: false, independent: false, differences: { preparation: -299990, holds: Array(10).fill(-29990) } });
  });

  it("时间轴完整不证明独立退出，课后离椅不能由落座、回位或点击推断", () => {
    const v = fixture(false, true);
    expect(audit(v)).toMatchObject({ sameDose: true, independent: null, endState: "独立退出未核实" });
    expect(audit({ ...v, independentTransfer: true })).toMatchObject({ independent: null });
    expect(audit({ ...v, independentTransfer: false, independentDeparture: true }))
      .toMatchObject({ sameDose: true, independent: false, endState: "已记录转位或离椅需要协助", publishable: false });
    for (const seat of [undefined, { ...v.seat, stable: v.seat.touchedSeat }]) {
      expect(audit({ ...v, seat, independentTransfer: false }))
        .toMatchObject({ around: null, independentTransfer: false, independent: false, comparable: false });
      expect(audit({ ...v, seat, independentTransfer: true, independentDeparture: true }))
        .toMatchObject({ around: null, independentTransfer: null, independent: null, comparable: false });
    }
    expect(audit({ ...v, seat: undefined, independentDeparture: false })).toMatchObject({ independent: false });
    expect(audit({ ...v, independentTransfer: true, independentDeparture: true }))
      .toMatchObject({ sameDose: true, independent: true, elapsed: v.stableEnd, publishable: false, supportLoad: null });
    // 两侧相加不变，仍不能把左侧多一秒当作右侧少一秒。
    const shifted = v.phases.map(p => {
      if (p.item !== "站姿股四头肌") return p;
      const d = p.side === "左" ? 1000 : -1000;
      if (p.step === "保持") return d > 0 ? { ...p, end: p.end + d } : { ...p, start: p.start - d };
      if (p.step === "换侧" || p.step === "回位" && d > 0 || p.step === "进入" && d < 0)
        return { ...p, start: p.start + 1000, end: p.end + 1000 };
      return p;
    });
    const changed = audit({ ...v, phases: shifted });
    expect(changed).toMatchObject({ elapsed: v.stableEnd, comparable: true, sameDose: false });
    expect(changed.differences?.holds.slice(0, 2)).toEqual([1000, -1000]);
  });

  it.each(["左", "右"])("四字%s侧接触位置、搭腿、脚踝落点和不压膝各自核对，旧说明不可替代", side => {
    const v = fixture();
    const row = v.phases.find(p => p.contact && p.side === side)!;
    const c = row.contact!;
    const changes: Phase["contact"][] = [undefined, { ...c, hands: "双手在大腿" }, { ...c, hands: "未知" },
      { ...c, pressesKnee: true }, { ...c, pressesKnee: null }, { ...c, ankleOn: "对侧膝" },
      { ...c, ankleOn: "未知" }, { ...c, raisedLeg: side === "左" ? "右" : "左" }];
    for (const contact of changes) {
      const r = audit({ ...v, phases: v.phases.map(p => p === row ? { ...p, contact } : p) });
      expect(r).toMatchObject({ contactVerified: false, elapsed: v.stableEnd, comparable: false, differences: null,
        endState: "待核", publishable: false });
    }
  });

  it("版本不明、做同一侧两遍、换项错位、只坐直未放脚均不能认领", () => {
    const v = fixture();
    expect(() => audit({ ...v, route: "floor-v1" })).toThrow(/路线版本/);
    for (const phases of [
      v.phases.map(p => p.side ? { ...p, side: "左" as const } : p),
      v.phases.map(p => p.item === "站姿小腿" ? { ...p, item: "站姿髋屈肌" as const } : p),
      v.phases.map(p => p.item === "墙到椅背" ? { ...p, item: "同墙换手" as const } : p),
      v.phases.map(p => p.item === "椅坐四字" ? { ...p, returned: undefined } : p),
      v.phases.map(p => p.item === "坐稳换项" ? { ...p, frontStable: false } : p),
      v.phases.map(p => p.returned ? { ...p, returned: { ...p.returned, releasedAt: p.end } } : p),
      v.phases.map(p => p.returned ? { ...p, returned: { ...p.returned, release: "收回伸出的脚" as const } } : p),
      v.phases.map(p => p.returned ? { ...p, returned: { ...p.returned, uprightAt: p.end } } : p),
    ]) expect(audit({ ...v, phases }).comparable).toBe(false);
    expect(audit({ ...v, outcome: "待核" }).comparable).toBe(false);
    expect(audit({ ...v, stableEnd: null })).toMatchObject({ elapsed: null, comparable: false });
  });

  it("触椅不能代替坐稳，绕椅和停顿必须分清，语音同时播放不另加时", () => {
    const v = fixture();
    const s = v.seat;
    for (const seat of [undefined, { ...s, clearPath: false }, { ...s, fixedChair: false }, { ...s, feetFlat: s.stable + 1 },
      { ...s, atFront: s.stoodStill }, { ...s, stoodStill: NaN },
      { ...s, stable: s.touchedSeat }, { ...s, leftBack: s.leftBack - 5 }])
      expect(audit({ ...v, seat })).toMatchObject({ comparable: false, around: null });
    const walk = { start: s.leftBack, end: s.atFront };
    for (const narration of [[walk], [walk, walk]]) expect(audit({ ...v, narration }))
      .toMatchObject({ elapsed: v.stableEnd, extra: 0, playbackConflict: true, comparable: false });
    expect(audit({ ...v, pauses: [walk] })).toMatchObject({ comparable: false, around: null, interrupted: true });
  });

  it("只计辨侧时独占的点读，首个动作一开始就不能再播", () => {
    const v = fixture();
    const phases = v.phases.map((p, i) => i ? p : { ...p, end: p.end - 2 });
    const start = phases[0].end, end = phases[1].start;
    expect(audit({ ...v, phases, narration: [{ start, end }] }))
      .toMatchObject({ playbackConflict: false, extra: 2, comparable: true });
    expect(audit({ ...v, phases, narration: [{ start, end: end + 1 }] }))
      .toMatchObject({ playbackConflict: true, extra: 2, comparable: false });
  });

  it("点读跨过退出时刻或退出后才响，不冲掉实际经过也不延长退出", () => {
    const v = fixture();
    const phases: Phase[] = [v.phases[0], { step: "退出", item: "全程", start: 10, end: 13 }];
    const stop = { ...v, seat: undefined, stopped: true, outcome: "因故停止" as const, phases, stableEnd: 13 };
    for (const start of [9, 13, 14]) {
      expect(audit({ ...stop, narration: [{ start, end: 15 }] })).toMatchObject({
        elapsed: 13, playbackConflict: true, extra: 0, comparable: false, exitPath: [3], endState: "仅保留中止与已知部分",
      });
    }
    for (const end of [9, 8, NaN, Infinity]) expect(() => audit({ ...stop, narration: [{ start: 9, end }] })).toThrow();
  });

  it("任意环节中止，不要求站起来结案，缺退出记录不能用收件时间补齐", () => {
    const v = fixture();
    for (let i = 0; i < v.phases.length; i++) {
      const start = v.phases[i].start;
      const last: Phase = { step: "退出", item: "全程", start, end: start + 5 };
      const stopped = { ...v, stopped: true, outcome: "主动结束" as const, stableEnd: last.end,
        seat: start < v.seat.stable ? undefined : v.seat, phases: [...v.phases.slice(0, i), last] };
      expect(audit(stopped)).toMatchObject({ comparable: false, exitPath: [5], elapsed: last.end,
        endState: "仅保留中止与已知部分" });
      expect(audit({ ...stopped, stableEnd: null })).toMatchObject({ comparable: false, elapsed: null, endState: "待核" });
    }
  });
});

describe("时间预算和前后主课", () => {
  it("20:09:39 独占提示改变原比较，站椅不套用原进入时间", () => {
    const offset = (9 * 60 + 39) * 1000;
    expect(compareReading(week, 0, offset)).toMatchObject({ remaining: 621, room: 1, fits: null });
    expect(compareReading(week, 165, offset)).toMatchObject({ remaining: 621, room: -164, roomForManualSteps: false });
    expect(compareReading(week, 0, offset, wallSeat)).toMatchObject({ subtotal: 600, room: 21, fits: null });
  });

  it("站椅复习只扣窗内独占部分，窗外仍是本人的时间", () => {
    // 声音候选逐段核算的对照值。独立工作树不直接导入声音代码，合稿时核对同一批文本。
    const review = 231;
    const requests = [20, 20, 21, 32, 29].reduce((a, b) => a + b, 0);
    expect(compareReading(week, requests, 0, wallSeat)).toMatchObject({ subtotal: 722, room: 478, fits: null });
    expect(compareReading(week, review + requests, 0, wallSeat)).toMatchObject({ subtotal: 953, room: 247, fits: null });
    const delta = compareReading(week, review + requests, 300000, wallSeat);
    expect(delta).toMatchObject({ room: -53, roomForManualSteps: false });
    expect(compareReading(week, requests, review * 1000, wallSeat).room).toBe(247);
  });

  it("三种用量只比总占用，双侧和同一动作的支撑标签都不重复计", () => {
    const samples = [
      ["teaching", [30, 30, 30, 30, 30], 10, 180, 120, 600, 247],
      ["repeatFigureFour", [30, 30, 30, 60, 30], 12, 180, 180, 660, 187],
      ["repeatAll", [60, 60, 60, 60, 60], 20, 360, 240, 900, -53],
    ] as const;
    for (const [scenario, perSide, holdCount, standing, seated, subtotal, room] of samples) {
      const r = compareDose(week, scenario);
      expect(r).toMatchObject({ route: wallSeat, perSide, standing, seated, holdSeconds: standing + seated, subtotal,
        beforeSeat: 300 + standing, load: null, fullDuration: null, publishable: false });
      expect(r.holdCount).toBe(holdCount);
      expect(r.wall + r.splitStance - r.overlap).toBe(standing);
      expect(compareReading(week, 353, 0, wallSeat, scenario)).toMatchObject({ scenario, room, fits: null });
    }
    expect(() => compareDose(week, "unknown" as "teaching")).toThrow();
    expect(() => compareReading(week, 0, 0, "floor", "repeatAll")).toThrow();
    expect(() => compareDose({ ...week, positions: week.positions.slice(1) }, "teaching")).toThrow();
    expect(seatedWindows(t, "repeatFigureFour")[4].same).toEqual(seatedWindows(t)[4].same);
    expect(seatedWindows(t, "repeatAll")[4].same.map(x => x.comparison)).toEqual([100, 100, 80, 80]);
  });

  it("比较按实际剩余计，恰等时没有换侧空间。再富余也不证明容得下", () => {
    for (const delta of [-1, 0, 1]) {
      const value = compareReading(week, 100, 500000 + delta, wallSeat);
      expect(value.room).toBe(-delta / 1000 || 0);
      expect(value.roomForManualSteps).toBe(delta < 0);
      expect(value.fits).toBeNull();
    }
    for (const bad of [-1, NaN, Infinity, .1]) expect(() => compareReading(week, 0, bad)).toThrow();
    expect(() => compareReading(week, 0, 0, "未核" as typeof wallSeat)).toThrow();
    expect(() => compareReading(week, null as unknown as number, 0, wallSeat)).toThrow();
  });

  it("七个窗口逐个查，原表只对照两个同名项，另三项不加进同名保持量", () => {
    const result = seatedWindows(t);
    expect(result).toHaveLength(7);
    for (const w of result) {
      expect(w.same.map(x => x.name)).toEqual(["股四头肌", "股四头肌", "小腿 · 弓步压墙", "小腿 · 弓步压墙"]);
      expect(w.same.map(x => x.side)).toEqual(["左", "右", "左", "右"]);
      expect(w.separate).toEqual(["站姿髋屈肌", "椅坐四字", "椅坐腘绳肌"]);
      expect(w.actual).toBeNull();
      expect(w.unverified.length).toBeGreaterThan(0);
    }
    expect(result[4].same.map(x => x.comparison)).toEqual([70, 70, 50, 50]);
    expect(result.map(w => w.outsideWeek.length)).toEqual([4, 3, 2, 1, 0, 1, 2]);
    expect(result.map(w => w.same[0].comparison)).toEqual([50, 50, 50, 70, 70, 50, 50]);
    expect(result.map(w => w.same[2].comparison)).toEqual([50, 50, 50, 50, 50, 30, 30]);
  });

  it("前周分课、周一部分记录和下周预留分开，迟传按原日，不能多算或挪用", () => {
    const sat = { id: "prev-1", date: "2026-10-31", status: "complete" as const, seconds: { quadLeft: 20 } };
    const mon = { id: "this-1", date: "2026-11-02", status: "partial" as const, seconds: { calfRight: 12 } };
    const next = { id: "next-1", date: "2026-11-09", status: "planned" as const };
    const rows = seatedWindows(t, "teaching", [sat, { ...sat, id: "prev-2" }, sat, mon, next]);
    expect(rows.map(w => w.same[0].recordedOnly)).toEqual([40, 40, 40, null, null, null, null]);
    expect(rows.map(w => w.same[3].recordedOnly)).toEqual([12, 12, 12, 12, 12, null, null]);
    expect(rows[4].unresolvedParts).toEqual(["this-1"]);
    expect(rows[4].same[3].comparison).toBe(50);
    expect(rows[6].plannedOnly).toEqual(["next-1"]);
    expect(rows.every(w => w.same[1].recordedOnly === null && w.actual === null && !w.publishable)).toBe(true);
    expect(() => seatedWindows(t, "teaching", [sat, { ...sat, seconds: { quadLeft: 15 } }])).toThrow();
    expect(() => seatedWindows(t, "teaching", [{ ...sat, seconds: { quadLeft: 20, lunch: 900 } }])).toThrow();
  });
});
