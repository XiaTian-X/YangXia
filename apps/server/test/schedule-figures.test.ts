// 合成档案，只核网页预览的原件、分段和授予范围。图示不进入课程或保存请求。
import { afterEach, describe, expect, it } from "vitest";
import { ASSESS_FORMAT, exportCourse, positionedFollow, readinessFor, type Course } from "@yangxia/course-core";
import type { DayPreview, ScheduleResponse } from "../src/api/contracts.ts";
import { verifiedDayFigures } from "../src/domain/friday-recovery.ts";
import { createTestServer, extractSessionCookie, makeA18HomeProfile, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";

const date = "2026-11-02";
const home = "18-39岁-居家版", bw = "18-39岁-纯徒手版";
let server: TestServerHandle;
afterEach(() => server?.cleanup());

async function setup() {
  const s = server = await createTestServer({ now: new Date(date + "T06:00:00Z") });
  const headers = { "Content-Type": "application/json" };
  const cookie = extractSessionCookie(await s.req("/api/setup/init", {
    method: "POST", headers, body: JSON.stringify({ username: "admin", password: "AdminPassword123", setupCode: TEST_SETUP_CODE }),
  }));
  const request = async (path: string, body?: object, status = 200) => {
    const result = await s.req(path, { method: body ? "POST" : "GET", headers, body: JSON.stringify(body),
      cookie, prepareAdultFixture: true, csrf: true, origin: "http://localhost" });
    const data = await result.json();
    expect(result.status, path + " " + (data.message ?? data.code ?? "")).toBe(status);
    return data;
  };
  const t = s.ctx.templates.current();
  const profile = makeA18HomeProfile(t.manifest);
  const created = await request("/api/profiles", { profile,
    initialAssessment: { schema: ASSESS_FORMAT, date, kind: "入门", base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }] },
  }, 201);
  const path = "/api/profiles/" + created.id + "/schedule";
  const read = (): Promise<ScheduleResponse> => request(path);
  const half = async (day: string): Promise<DayPreview> => (await request(path + "/preview", { day, half: true })).preview;
  const pause = (expectedVersion: number) => request("/api/profiles/" + created.id + "/calendar", {
    action: "pause", expectedVersion, templateHash: t.templateHash, date, confirmReplace: true,
  });
  return { t, read, half, pause };
}

describe("仅给当前网页课表附带原件确切的示意依据", () => {
  it("随课热身、整理分别保留原表，死虫式和另做项只在实收部分，半量跳过有氧时不能套整量整理", async () => {
    const { read, t, half } = await setup();
    const original = await read();
    const spec = readinessFor(t, home)!;
    for (const day of ["A", "B", "C", "D"]) {
      const p = original.dayPreview[day];
      expect(p.figures).toMatchObject({ templateHash: original.templateHash, product: home, day, week: 1, half: false });
      expect(p.figures!.warmup).toEqual(day === "D" ? undefined : spec.warmups![day]);
      expect(p.figures!.cooldown).toEqual(spec.stretches![day]);
      expect(p.figures!.examples?.map(x => x.exercise) ?? []).toEqual(day === "A" ? ["dead-bug"] : day === "C" ? ["ytw"] : []);
      for (const example of p.figures!.examples ?? []) {
        const part = (p.parts ?? [p])[example.part - 1];
        expect((example.exercise === "dead-bug" ? part.moves : part.follow)[example.index]).toBe(example.text);
      }
    }
    const a = await half("A");
    expect(a.figures?.half).toBe(true);
    expect(a.figures?.cooldown).toEqual(spec.stretches!.A);
    expect((await half("D")).figures).toBeUndefined();
    expect((await read()).version).toBe(original.version);
    expect((await read()).calendar!.published).toEqual([]);
  });

  it("暂停后初始页和选半量的预览同时撤去图示依据，保留旧文字路径", async () => {
    const { read, half, pause } = await setup();
    const before = await read();
    expect(before.dayPreview.A.figures?.warmup).toBeDefined();
    await pause(before.version);
    const after = await read();
    expect(after.calendar?.paused).toBe(true);
    expect(after.calendar?.stretchGuides).toBeUndefined();
    expect(after.dayPreview.A.figures).toBeUndefined();
    expect(after.dayPreview.A.warmup).toEqual(before.dayPreview.A.warmup);
    expect((await half("A")).figures).toBeUndefined();
  });

  it("同名步骤被改只撤对应整套，原文及其他已核项保留", async () => {
    const { t, read, half } = await setup();
    const spec = readinessFor(t, home)!;
    const old = spec.warmups!.A.steps[4].text;
    spec.warmups!.A.steps[4].text += "（已更改）";
    try {
      const p = (await read()).dayPreview.A;
      expect(p.warmup?.join("")).toContain("已更改");
      expect(p.figures?.warmup).toBeUndefined();
      expect((await half("A")).figures?.warmup).toBeUndefined();
      expect(p.figures?.cooldown).toEqual(spec.stretches!.A);
    } finally {
      spec.warmups!.A.steps[4].text = old;
    }
  });

  it("保留培训拆课，死虫式只在右腿先伸的实收部分出现。另一部分不得借用，错侧撤图", async () => {
    const { t } = await setup();
    const profile = makeA18HomeProfile(t.manifest, "石子", {
      segments: [{ n: 1, type: "标准", week: 3, start: date, product: home }],
    });
    const r = exportCourse({ plans: t.plans!, rules: t.rules!, manifest: t.manifest, profile,
      week: 3, day: "A", training: { keep: true, group: "training" } });
    expect(r.parts?.length, JSON.stringify(r.issues)).toBeGreaterThan(1);
    const preview: DayPreview = { moves: [], follow: [], training: true, minutes: 50,
      parts: r.parts!.map((c, i) => ({ n: i + 1, minutes: 25,
        moves: c.blocks.flatMap(b => b.items.map(x => x.name)), follow: [] })),
    };
    const verify = () => verifiedDayFigures(t.templateHash, t.plans!.products[home], readinessFor(t, home)!,
      r.course!, r.parts!, r.follow, preview);
    const part = preview.parts!.find(s => s.moves.includes("死虫式"))!;
    expect(verify()?.examples).toEqual([{ exercise: "dead-bug", part: part.n, index: part.moves.indexOf("死虫式"), text: "死虫式" }]);
    const item = r.parts![part.n - 1].blocks.flatMap(b => b.items).find(x => x.exercise === "dead-bug")!;
    item.alternate = { first: "leftLeg" };
    expect(verify()?.examples).toBeUndefined();
    expect(verify()?.cooldown).toBeDefined();
  });

  it.each([1, 2, 3])("纯徒手手动肩点第 %i 级按原卡核对，只有标准位可预览", async level => {
    const { t } = await setup();
    const profile = makeA18HomeProfile(t.manifest, "木子", {
      product: bw, venue: "bw", choices: ["no-row-support"],
      segments: [{ n: 1, type: "标准", week: 1, start: date, product: bw }],
      progress: { "shoulder-tap": { level } },
    });
    const r = exportCourse({ plans: t.plans!, rules: t.rules!, manifest: t.manifest, profile, week: 1, day: "B" });
    expect(r.course, JSON.stringify(r.issues)).not.toBeNull();
    const parts = r.parts ?? [r.course!];
    const section = (c: Course, i: number) => ({
      n: i + 1, moves: c.blocks.flatMap(b => b.items.map(x => x.name)), minutes: 1,
      follow: positionedFollow(r.follow, parts, i).map(f => (f.name === "shoulder-tap" ? "平板肩点" : f.name) + " · " + f.reason),
    });
    const preview: DayPreview = { ...section(r.course!, 0), training: false, parts: r.parts?.map(section) ?? null };
    const verify = () => verifiedDayFigures(t.templateHash, t.plans!.products[bw], readinessFor(t, bw)!,
      r.course!, r.parts ?? null, r.follow, preview);
    const part = parts.find(c => c.coaching?.manualAlternate)!;
    expect(part.coaching?.manualAlternate?.level).toBe(level);
    if (level !== 2) return expect(verify()).toBeUndefined();
    expect(verify()?.examples).toMatchObject([{ exercise: "shoulder-tap", part: parts.indexOf(part) + 1 }]);
    delete part.coaching!.manualAlternate;
    expect(verify()).toBeUndefined();
  });
});
