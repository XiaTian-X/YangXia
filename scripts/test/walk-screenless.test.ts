import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DAY_FORMAT, dayEventBlock, foldDay, validateDayEvent, type ReadinessEvent } from "../../packages/course-core/src/day.ts";
import { changeStage, checkWalk, type Observation, type WalkCase, type WalkReport } from "../../apps/server/test/walk-outcome.ts";

// 18–39 岁居家起始第 2 周，保留原周三反例，另设周五合成对照。无开练、保存、播音或排课出口。
// 同一次起步后，两次转段和最终结束都要能辨认。未分配时间、地点、速度或训练量。
const original = JSON.parse(readFileSync(new URL("../../contracts/fixtures/data/rules.json", import.meta.url), "utf8"))
  .readiness.byProduct["18-39岁-居家版"];
const date = "2026-11-04";
const lunch: ReadinessEvent = {
  schema: DAY_FORMAT, id: "lunch-event", date, symptoms: { pain: false, dizzy: false, chest: false },
  decision: "照常", recoveryAssignmentId: "noon",
};
type Boundary = "本人能独立辨明" | "路标" | "谈话感受" | "看屏幕" | "途中听提示" | "到点振动" | "估计" | "未知";
type Stage = "起步" | "中段" | "收尾";
type Fact = {
  at: "出发前" | "途中" | "停稳后";
  source: "原午餐后散步" | "步行情境";
  // 依次核对进入稳定段、开始收尾和结束。能认出一个位置不等于核实方法。
  boundaries: readonly Boundary[];
  routeVerified: boolean;
  exitVerified: boolean;
  methodVerified: boolean;
  audio: "未开" | "断音" | "正常";
  timer: "未计时" | "中断" | "到点";
  path: "连续走完" | "停走" | "离开步道" | "不清楚";
  covered: readonly Stage[];
  original: "齐全" | "缺证" | "矛盾";
  restricted: boolean;
};

function review(f: Fact) {
  // 限制优先，途中不弹窗。停稳后才核对，保留确知的部分，不用提示状态推算走了什么。
  const known = f.at === "停稳后" ? f.covered : [];
  const result = (reason: string) => ({ reason, known, motion: f.path, sound: f.audio });
  if (f.restricted) return result("沿用原停练与求助提示");
  if (f.at === "途中") return result("不要求看屏或操作");
  if (f.source === "原午餐后散步") return result("沿用原散步说明和原时段");
  if (f.original !== "齐全") return result("原件待核");
  const distinguishable = f.routeVerified && f.exitVerified && f.methodVerified && f.boundaries.length === 3 &&
    [0, 1, 2].every(i => f.boundaries[i] === "本人能独立辨明");
  if (f.at === "出发前") return result(distinguishable ? "仅合成情境可辨" : "只看说明，不能依赖途中提醒");
  if (f.path === "停走" || f.path === "离开步道") return result("只核对已走部分");
  if (!distinguishable || f.path !== "连续走完" || f.covered.length !== 3 ||
      f.covered[0] !== "起步" || f.covered[1] !== "中段" || f.covered[2] !== "收尾")
    return result("转段或实际经过待核");
  return result("待本人核对实际经过");
}

const example: Fact = {
  at: "停稳后", source: "步行情境", routeVerified: true, exitVerified: true, methodVerified: true,
  boundaries: ["本人能独立辨明", "本人能独立辨明", "本人能独立辨明"],
  audio: "未开", timer: "未计时", path: "连续走完", covered: ["起步", "中段", "收尾"],
  original: "齐全", restricted: false,
};

describe("步行无屏情境 · 仅作隔离反例，不改变原课或计数", () => {
  it("原午间无中途操作，保留原活动与晚间安排，不用候选转段替换", () => {
    const item = (id: string) => original.relax.find((r: { id: string }) => r.id === id);
    expect(item("lunch").text).toContain("不边走边看手机");
    expect(item("lunch").text).toContain("能正常说话");
    expect(item("ride").label).toBe("慢骑");
    expect(original.schedule.exclusiveGroups).toContainEqual(["stretch", "ride"]);
    expect(original.schedule.standard).toEqual([1, 2, 4, 6]);
    expect(review({ ...example, source: "原午餐后散步", boundaries: [], timer: "到点" }).reason)
      .toBe("沿用原散步说明和原时段");
    expect(foldDay(date, [lunch]).starts).toEqual([]);
  });

  it("无屏时两次转段和实际结束缺任一处都只留说明，提示音、振动、估计和不明不能代替", () => {
    const before: Fact = { ...example, at: "出发前", covered: [], path: "不清楚" };
    expect(review(before).reason).toBe("仅合成情境可辨");
    for (const disputed of [{ routeVerified: false }, { methodVerified: false },
      { boundaries: [] }, { boundaries: before.boundaries.slice(0, 2) }, { boundaries: [...before.boundaries, ...before.boundaries] }])
      expect(review({ ...before, ...disputed }).reason).toBe("只看说明，不能依赖途中提醒");
    for (const boundary of ["看屏幕", "途中听提示", "到点振动", "估计", "未知"] as const) {
      for (const index of [0, 1, 2]) {
        const boundaries = before.boundaries.with(index, boundary);
        expect(review({ ...before, boundaries }).reason).toBe("只看说明，不能依赖途中提醒");
        expect(review({ ...example, boundaries, timer: "到点" }).reason).toBe("转段或实际经过待核");
      }
    }
  });

  it("途中断音、到点、离开步道都不催操作，已知停练优先于任何进度", () => {
    for (const path of ["连续走完", "停走", "离开步道", "不清楚"] as const) {
      const onPath: Fact = { ...example, path, at: "途中", timer: "到点", audio: "断音" };
      expect(review(onPath)).toMatchObject({ reason: "不要求看屏或操作", known: [] });
      for (const at of ["出发前", "途中", "停稳后"] as const)
        expect(review({ ...onPath, at, restricted: true }).reason).toBe("沿用原停练与求助提示");
    }
  });

  it("断音不等于停走，声音不断、计时到点也不能证实走完", () => {
    for (const audio of ["未开", "断音", "正常"] as const) {
      for (const timer of ["未计时", "中断", "到点"] as const) {
        const f = { ...example, audio, timer };
        expect(review(f)).toMatchObject({ reason: "待本人核对实际经过", motion: "连续走完", sound: audio });
        for (const path of ["停走", "离开步道"] as const) {
          expect(review({ ...f, path, covered: ["起步"] })).toMatchObject({
            reason: "只核对已走部分", motion: path, sound: audio, known: ["起步"],
          });
        }
        expect(review({ ...f, path: "不清楚", covered: [] }).reason).toBe("转段或实际经过待核");
      }
    }
  });

  it("缺证、矛盾和断点优先核原件，实际经过不齐或重复仍待核", () => {
    for (const original of ["缺证", "矛盾"] as const) {
      expect(review({ ...example, original, path: "停走" })).toMatchObject({
        reason: "原件待核", known: example.covered, motion: "停走",
      });
    }
    for (const covered of [[], ["起步", "收尾"], ["中段", "起步", "收尾"],
      ["起步", "中段", "中段"], [...example.covered, "收尾"]] as const)
      expect(review({ ...example, covered, timer: "到点" }).reason).toBe("转段或实际经过待核");
  });

  it("用现有当天校验拒收计时或试听结果，迟到停练保留，不能重开原午间", () => {
    expect(validateDayEvent(lunch)).toEqual([]);
    const receipt = review({ ...example, timer: "到点" });
    expect(validateDayEvent(receipt)).not.toEqual([]);
    expect(validateDayEvent({ ...lunch, ...receipt })).not.toEqual([]);
    const late: ReadinessEvent = {
      schema: DAY_FORMAT, date, id: "late", decision: "今天不练", symptoms: { ...lunch.symptoms, pain: true },
    };
    expect(validateDayEvent(late)).toEqual([]);
    const state = foldDay(date, [lunch, late]);
    expect(state.blocked).toBe(true);
    expect(dayEventBlock(state, { ...lunch, id: "try-again" })).not.toBeNull();
    expect(state.starts).toEqual([]);
  });
});

// 与周三分开。周五只放入已核对的午间原件。晚餐后时段仍为预排，不能提前变成事实。
describe("周五晚餐前 · 无屏辨认与停稳后自述分别核", () => {
  const friday = "2026-11-06";
  const noon = { ...lunch, date: friday };
  const origin = { date: friday, assignmentId: "paper", startId: "sample", profileId: "sample", snapshot: "review" };
  // 仅比较先后（合成毫秒），不借外部参考表分配任何实际课时。
  const base = Date.parse(friday + "T18:10:00+08:00");
  const mark = (kind: Observation["kind"], n: number): Observation => ({ kind, at: base + n });
  const stages = [mark("preparation", 2), mark("steady", 4), mark("ending", 7), mark("finished", 9)];
  const walk: WalkCase = { origin, zone: "Asia/Shanghai", startedAt: base, atOpen: [noon], observed: stages };
  const row: WalkReport = { origin, id: "review-only", endedAt: base + 10,
    answer: { reached: "finished", continuous: true, confirmed: true } };

  it("收起手机后原件、路线、独立退出、辨认方法缺一都不能依靠声音补齐", () => {
    const before: Fact = { ...example, at: "出发前", path: "不清楚", covered: [] };
    for (const missing of ["routeVerified", "exitVerified", "methodVerified"] as const)
      expect(review({ ...before, [missing]: false, audio: "正常" }).reason).toContain("只看说明");
    for (const cue of ["路标", "谈话感受", "到点振动", "看屏幕", "途中听提示", "估计", "未知"] as const) {
      for (const i of [0, 1, 2]) {
        const boundaries = before.boundaries.with(i, cue);
        expect(review({ ...before, boundaries }).reason).toContain("只看说明");
        expect(review({ ...before, at: "途中", audio: "断音", boundaries }).reason).toBe("不要求看屏或操作");
        expect(review({ ...example, boundaries, timer: "到点" }).reason).toContain("待核");
      }
    }
    expect(review({ ...before, original: "缺证" }).reason).toBe("原件待核");
  });

  it("进入某段与结案同刻不算已走该段，实际走完的结束时点可以与结案一致", () => {
    for (const [i, reached] of (["preparation", "steady", "ending"] as const).entries()) {
      const through = { ...walk, observed: stages.slice(0, i + 1) };
      const report = { ...row, endedAt: stages[i].at, answer: changeStage(row.answer, reached) };
      expect(checkWalk(through, report, [report], base + 11).outcome).toBe("pending");
      const later = { ...report, endedAt: stages[i].at + 1 };
      expect(checkWalk(through, later, [later], base + 11).outcome).toBe("partial");
    }
    const same = { ...row, endedAt: stages[3].at };
    expect(checkWalk(walk, same, [same], base + 11).outcome).toBe("reported");
    const noConfirmation = { ...same, answer: { ...same.answer, confirmed: false } };
    expect(checkWalk(walk, noConfirmation, [noConfirmation], base + 11).outcome).toBe("pending");
  });

  it("三处时点错序、同刻、跨次或缺失都不能用同一起止、路标或到点补回", () => {
    const inspect = (observed: Observation[]) => checkWalk({ ...walk, observed }, row, [row], base + 11);
    for (const i of [1, 2, 3]) {
      const before = stages[i - 1];
      expect(inspect(stages.with(i, { ...stages[i], at: before.at })).outcome).toBe("pending");
      expect(inspect(stages.with(i - 1, stages[i]).with(i, before)).outcome).toBe("pending");
      for (const kind of ["timer-ended", "screen-off", "audio-lost"] as const)
        expect(inspect(stages.with(i, { ...stages[i], kind })).outcome).toBe("pending");
    }
    // 同样的起步、路标与实际结束，内部边界可以不同。reported 只核自述，不能反推分段用量。
    const delayed = stages.with(1, mark("steady", 6));
    expect(inspect(stages).outcome).toBe("reported");
    expect(inspect(delayed).outcome).toBe("reported");
    expect(stages[2].at - stages[1].at).not.toBe(delayed[2].at - delayed[1].at);
    const other = { ...row, origin: { ...origin, startId: "different" } };
    expect(checkWalk(walk, row, [other], base + 11).outcome).toBe("pending");
  });

  it("断音可连续，未断音也可能实际停走。早停撤下原确认，不能回填周五或挪到周六", () => {
    const before = structuredClone({ walk, row });
    const tomorrow = Date.parse("2026-11-07T01:00:00+08:00");
    const lost = { ...walk, observed: stages.toSpliced(2, 0, mark("audio-lost", 5)) };
    const unsigned = { ...row, answer: { ...row.answer, confirmed: false } };
    expect(checkWalk(lost, unsigned, [unsigned], tomorrow).outcome).toBe("pending");
    expect(checkWalk(lost, row, [row, structuredClone(row)], tomorrow)).toMatchObject({
      date: friday, outcome: "reported", receipt: "matched",
    });
    for (const kind of ["stopped", "left-route"] as const) {
      const stopped = { ...walk, observed: stages.toSpliced(2, 0, mark(kind, 5)) };
      expect(checkWalk(stopped, row, [row], tomorrow).outcome).toBe("pending");
      const partial = { ...row, answer: { ...row.answer, confirmed: false, continuous: false } };
      expect(checkWalk(stopped, partial, [partial], tomorrow).outcome).toBe("partial");
    }
    const early = { ...row, answer: changeStage(row.answer, "steady") };
    expect(early.answer).toEqual({ reached: "steady", confirmed: false, continuous: null });
    expect(checkWalk({ ...walk, observed: stages.slice(0, 2) }, early, [early], tomorrow).outcome).toBe("partial");
    expect(checkWalk(walk, row, [row, early], tomorrow).outcome).toBe("pending");
    const late: ReadinessEvent = { ...noon, id: "late", recoveryAssignmentId: undefined,
      symptoms: { ...noon.symptoms, dizzy: true }, decision: "今天不练" };
    expect(checkWalk(walk, row, [row], tomorrow, [noon, late]).outcome).toBe("stop");
    expect({ walk, row }).toEqual(before);
    expect(validateDayEvent(row)).not.toEqual([]);
  });
});
