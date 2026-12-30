import { describe, expect, it } from "vitest";
import { DAY_FORMAT, type DayEvent } from "@yangxia/course-core";
import { checkFriday, missedSide, type FridayCase, type FridayReport, type FridayTrace } from "./friday-outcome.ts";

const origin: FridayCase["origin"] = {
  profileId: "sample", grantId: "owner", assignmentId: "friday", snapshot: "original",
  route: "wall-first-seated-v2", startId: "registered", date: "2026-11-06", zone: "Asia/Shanghai",
};
const start = Date.parse("2026-11-06T20:00:00+08:00");
const midnight = Date.parse("2026-11-07T00:00:00+08:00");
const lunch: DayEvent = { schema: DAY_FORMAT, date: origin.date, id: "noon-event", recoveryAssignmentId: "noon",
  symptoms: { pain: false, dizzy: false, chest: false }, decision: "照常" };
const evening: DayEvent = { ...lunch, id: "evening-event", recoveryAssignmentId: "evening" };
const stop: DayEvent = { schema: DAY_FORMAT, date: origin.date, id: "stop", decision: "今天不练",
  symptoms: { ...lunch.symptoms, pain: true } };

type Pair = FridayTrace["sides"]["quad"];
const pair = (state: Pair[number]["state"]): Pair => [{ leg: "right", state }, { leg: "left", state }];
const facts: FridayTrace = {
  preparation: "done",
  sides: {
    quad: pair("back"), calf: pair("back"), hipFlexor: pair("back"),
    glute: [{ leg: "right", state: "back", hands: "ankle-knee-free" }, { leg: "left", state: "back", hands: "ankle-knee-free" }],
    hamstring: pair("back"),
  },
  transfers: ["done", "done", { behind: "done", inFront: "done", seated: "done" }, "done"],
  ending: "done", interrupted: false,
};
const none: FridayTrace = {
  preparation: "none",
  sides: { quad: pair("none"), calf: pair("none"), hipFlexor: pair("none"), glute: pair("none"), hamstring: pair("none") },
  transfers: ["none", "none", { behind: "none", inFront: "none", seated: "none" }, "none"],
  ending: "none", interrupted: false,
};
const sample: FridayCase = { origin, registeredAt: start, observed: facts, atOpen: [lunch, evening] };
// 合成时间只作先后对照，不是整课实耗或用量。
const report: FridayReport = { origin, id: "close", replaces: null, endedAt: start + 1_000_000,
  facts, exit: "finished", confirmed: true };
const early: FridayReport = { ...report, exit: "early", confirmed: false };
function check(row: FridayReport, observed: FridayTrace | null = row.facts) {
  return checkFriday({ ...sample, observed }, [row], [row], midnight).outcome;
}

describe("三站两坐 v2 · 核实结构，不准入、不计课", () => {
  it("各项左右顺序独立。整份自述也只有原次核对结果，缺证和时钟到点不能代替实做", () => {
    for (let mask = 0; mask < 32; mask++) {
      const row = structuredClone(report);
      Object.values(row.facts.sides).forEach((p, i) => { if (mask & (1 << i)) p.reverse(); });
      expect(checkFriday({ ...sample, observed: row.facts }, [row], [row], midnight)).toEqual({
        date: origin.date, receipt: "matched", outcome: "reported", recheck: false,
      });
    }
    expect(check(report, null)).toBe("pending");
    expect(check(report, none)).toBe("pending");
    expect(check({ ...report, confirmed: false })).toBe("pending");
    expect(check({ ...report, facts: { ...facts, interrupted: true } })).toBe("pending");
    expect(check({ ...report, facts: { ...facts, ending: "unknown" } })).toBe("pending");
  });

  it("缺失同一来源字段或左右侧别不明，不能因为原件与回执相同就认定已核", () => {
    for (const key of Object.keys(origin)) {
      for (const empty of [undefined, null, " "]) {
        const source = { ...origin, [key]: empty };
        const row = { ...report, origin: source };
        expect(checkFriday({ ...sample, origin: source }, [row], [row], midnight))
          .toMatchObject({ receipt: "conflict", outcome: "pending" });
      }
    }
    for (const value of [undefined, null, 0, "false"]) {
      expect(check(Object.assign(structuredClone(report), { confirmed: value }))).toBe("pending");
      const damaged = structuredClone(report);
      Object.assign(damaged.facts, { interrupted: value });
      expect(check(damaged)).toBe("pending");
    }
    const row = structuredClone(report);
    Object.assign(row.facts.sides.glute[0], { leg: "unknown" });
    expect(check(row)).toBe("pending");
  });

  it("原件和观察同时缺绕椅转位或其中一段，保留待核，不补成提前结束", () => {
    for (const value of [undefined, null, {}, { behind: "done", inFront: "done" }]) {
      const row = structuredClone(report);
      Object.assign(row.facts.transfers, { 2: value });
      expect(check(row)).toBe("pending");
    }
    const incomplete = structuredClone(early);
    Object.assign(incomplete.facts, { ending: undefined });
    expect(check(incomplete)).toBe("pending");
    const truncated = structuredClone(report);
    truncated.facts.transfers.pop();
    expect(check(truncated)).toBe("pending");
  });

  it("两份记录都没有某一项的侧别数组或缺单侧对象，不当作漏做", () => {
    for (const value of [undefined, null, {}, [], [null, { leg: "left", state: "back" }]]) {
      const row = structuredClone(report);
      Object.assign(row.facts.sides, { glute: value });
      expect(check(row)).toBe("pending");
    }
    const noSides = structuredClone(early);
    Object.assign(noSides.facts, { sides: null });
    expect(check(noSides)).toBe("pending");
    expect(() => missedSide(noSides, "correction", "glute", "left")).toThrow("原侧别待核");
  });

  it("已登记未做、只做准备和单侧中断分别核对", () => {
    const unpracticed: FridayReport = { ...early, endedAt: start, exit: "unpracticed", facts: none };
    expect(check(unpracticed)).toBe("unpracticed");
    expect(check(unpracticed, null)).toBe("pending");
    expect(check({ ...early, facts: none })).toBe("pending");
    const stopped: FridayReport = { ...early, facts: { ...none, preparation: "partial" } };
    expect(check(stopped)).toBe("partial");
    expect(check({ ...stopped, endedAt: start })).toBe("pending");
    for (const state of ["back", "held", "partial", "unknown"] as const) {
      const trace = structuredClone(none);
      trace.preparation = "done";
      trace.sides.quad[0].state = state;
      expect(check({ ...early, facts: trace })).toBe(state === "unknown" ? "pending" : "partial");
      expect(check({ ...report, facts: trace })).toBe("pending");
    }
  });

  it("重复同侧、未回位却继续、四字手位不明或套用旧版均退回核对", () => {
    for (const move of Object.keys(facts.sides) as (keyof FridayTrace["sides"])[]) {
      const row = structuredClone(report);
      row.facts.sides[move][1].leg = "right";
      expect(check(row)).toBe("pending");
      row.facts.sides[move][1].leg = "left";
      row.facts.sides[move][0].state = "held";
      expect(check(row)).toBe("pending");
      expect(check({ ...early, facts: row.facts })).toBe("pending");
    }
    const contradictory = structuredClone(early);
    contradictory.facts.sides.glute[1].state = "none";
    expect(check(contradictory)).toBe("pending");
    delete contradictory.facts.sides.glute[1].hands;
    expect(check(contradictory)).toBe("partial");
    contradictory.facts.sides.glute = pair("none");
    expect(check(contradictory)).toBe("pending");
    for (const hands of ["v1", "unknown", undefined] as const) {
      const row = structuredClone(report);
      row.facts.sides.glute[1].hands = hands;
      expect(check(row)).toBe("pending");
    }
  });

  it("椅后、定位、落座缺一项均不能据后续动作判定。明确中止与是否坐下未知分开", () => {
    for (const position of ["behind", "inFront", "seated"] as const) {
      const row = structuredClone(report);
      row.facts.transfers[2][position] = "none";
      expect(check(row)).toBe("pending");
    }
    const row = structuredClone(early);
    row.facts.transfers[2].seated = "none";
    row.facts.transfers[3] = "none";
    row.facts.sides.glute = pair("none");
    row.facts.sides.hamstring = pair("none");
    row.facts.ending = "none";
    expect(check(row)).toBe("partial");
    row.facts.transfers[2].seated = "unknown";
    expect(check(row)).toBe("pending");
    expect(check({ ...row, exit: "stop" })).toBe("stop");
  });
});

describe("周五原件 · 补传、冲突与主动更正", () => {
  const amendment = missedSide(report, "amend", "glute", "left");
  const corrected = { ...sample, observed: amendment.facts };
  const history = [report, amendment];

  it("周六补传归周五。同号同文去重，不借补传时间证明原日实做", () => {
    expect(checkFriday(sample, [report], [report, structuredClone(report)], midnight + 1)).toEqual({
      date: origin.date, receipt: "matched", outcome: "reported", recheck: false,
    });
    expect(checkFriday(sample, [report], [report], start).outcome).toBe("pending");
    for (const registeredAt of [null, midnight, NaN])
      expect(checkFriday({ ...sample, registeredAt }, [report], [report], midnight).outcome).toBe("pending");
    for (const endedAt of [null, midnight, NaN, start, start - 1]) expect(check({ ...report, endedAt })).toBe("pending");
  });

  it("重复回执、异文、跨档、换版和未声明更正的另号均不互相覆盖", () => {
    for (const other of [
      ...Object.keys(origin).map(key => ({ ...report, origin: { ...origin, [key]: "other" } })),
      { ...report, confirmed: false }, { ...report, id: "other" },
      { ...report, id: "other", origin: { ...origin, startId: "different" } },
      { ...report, id: "other", origin: { ...origin, assignmentId: "different" } },
    ]) {
      for (const rows of [[other], [report, other], [other, report]])
        expect(checkFriday(sample, [report], rows, midnight)).toMatchObject({ receipt: "conflict", outcome: "pending" });
    }
    const separate = { ...report, id: "other", origin: { ...origin, profileId: "different" } };
    expect(checkFriday(sample, [report], [separate], midnight).receipt).toBe("missing");
    expect(checkFriday(sample, [report], [separate, report], midnight).outcome).toBe("reported");
  });

  it("更正第四项左侧保留右侧与第五项及收尾。更正另存，重核后续，不能用最后到的原件恢复", () => {
    const before = structuredClone({ history, corrected });
    expect(amendment).toMatchObject({ id: "amend", replaces: "close", exit: "early", confirmed: false });
    expect(amendment.facts.sides.glute.map(s => s.state)).toEqual(["back", "none"]);
    expect(amendment.facts.sides.hamstring).toEqual(facts.sides.hamstring);
    expect(amendment.facts.ending).toBe("done");
    expect(report.facts.sides.glute[1].state).toBe("back");
    expect(check({ ...report, facts: amendment.facts })).toBe("pending");
    expect(checkFriday(corrected, history, [amendment, report, report], midnight + 1)).toEqual({
      date: origin.date, receipt: "matched", outcome: "partial", recheck: true,
    });
    expect(checkFriday(sample, history, history, midnight).outcome).toBe("pending");
    expect({ history, corrected }).toEqual(before);
  });

  it("丢原件、丢更正、断链、重复使用编号和分支更正均不能据旧回执结案", () => {
    for (const received of [[], [report], [amendment]])
      expect(checkFriday(corrected, history, received, midnight)).toMatchObject({ receipt: "missing", outcome: "pending" });
    for (const rows of [
      [amendment], [report, { ...amendment, id: report.id }], [report, { ...amendment, replaces: "unknown" }],
      [report, { ...amendment, endedAt: start }], [...history, { ...amendment, id: "branch" }],
    ]) expect(checkFriday(corrected, rows, rows, midnight).receipt).toBe("conflict");
  });

  it("周五同日主课开练与已有调整优先。周六主课另行实做后，更正周五仍留已核部分", () => {
    const main: DayEvent = { schema: DAY_FORMAT, date: origin.date, id: "main", decision: "照常",
      symptoms: lunch.symptoms, courseRecordId: "circuit", batchId: "main-week", variant: "", part: 1, parts: 1 };
    for (const blocked of [main, { ...lunch, decision: "按非训练日过" as const }, { ...lunch, allowedVariants: [] }])
      expect(checkFriday(sample, [report], [report], midnight, [blocked]).outcome).toBe("stop");
    const events = [lunch, evening, { ...main, date: "2026-11-07" }];
    const original = structuredClone(events);
    expect(checkFriday(corrected, history, history, midnight + 1, events)).toEqual({
      date: origin.date, receipt: "matched", outcome: "partial", recheck: true,
    });
    expect(events).toEqual(original);
  });

  it("迟到的午晚活动、相邻实做和重复原件分开。迟到不适覆盖整节提示，收件不解除限制", () => {
    const same = [evening, lunch, evening];
    expect(checkFriday(sample, [report], [report], midnight, same).outcome).toBe("reported");
    const next = { ...lunch, date: "2026-11-07", id: "other" };
    for (const events of [[lunch], [evening], [...same, next]])
      expect(checkFriday(sample, [report], [report], midnight, events).outcome).toBe("pending");
    for (const events of [[stop], [...same, stop], [{ ...stop, date: next.date }]]) {
      expect(checkFriday(sample, [report], [], midnight, events)).toMatchObject({ receipt: "missing", outcome: "stop" });
      expect(checkFriday(corrected, history, history, midnight, events).outcome).toBe("stop");
    }
    expect(checkFriday({ ...sample, atOpen: [stop] }, [report], [report], midnight, same).outcome).toBe("stop");
    const stopped = { ...report, exit: "stop" as const };
    expect(checkFriday(corrected, [stopped, amendment], [stopped, amendment], midnight).outcome).toBe("stop");
  });
});
