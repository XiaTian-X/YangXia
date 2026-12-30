import { dayContext } from "../src/day-context.ts";
import { describe, expect, it } from "vitest";
import * as coreIndex from "../src/index.ts";
import {
  ASSESS_FORMAT,
  auditProfileBundle,
  courseIdFor,
  DECLARATION,
  DELIVERY_FORMAT,
  detectInvalidatedCourses,
  exportProfileCourse,
  generateProfileSheet,
  entryTestBlock,
  reviewedChanges,
  nextSegmentOptions,
  prepareSessionImport,
  PROFILE_FORMAT,
  SESSION_FORMAT,
  type ProfileBundle,
  type TemplateBundle,
} from "../src/index.ts";
import { loadTemplates, templatesDir } from "../src/node.ts";
import { fixtureManifest, fixtureMotions, fixturePlans, fixtureRules } from "./helpers.ts";

function fixtureTemplates(): TemplateBundle {
  return {
    manifest: fixtureManifest(),
    plans: fixturePlans(),
    rules: fixtureRules(),
    motions: fixtureMotions(),
    readProduct: () => null,
    templateHash: "fixture-hash",
    motionHashes: { squat: "h-squat", plank: "h-plank", "gym-farmer-walk": "h-walk" },
  };
}

function screeningAllNo(manifest: TemplateBundle["manifest"], age = "a18") {
  const items = manifest.intake.screening.find((s) => s.age === age)?.items ?? ["心脏病"];
  return { answers: items.map((item) => ({ item, answer: "否" as const })), doctorCleared: true, date: "2026-11-02", doctorDate: "2026-11-02" };
}

function baseProfile(manifest: TemplateBundle["manifest"], patch: Record<string, any> = {}) {
  return {
    schema: PROFILE_FORMAT,
    code: "eng-user",
    stage: "18–39 岁",
    age: "a18",
    venue: "home",
    product: "18-39岁-居家版",
    birth: "1995-05",
    body: "不记",
    timezone: "Asia/Shanghai",
    startDate: "2026-11-02",
    segments: [{ n: 1, type: "标准", week: 1, start: "2026-11-02", product: "18-39岁-居家版" }],
    screening: screeningAllNo(manifest, "a18"),
    conditions: { 高血压: false, 没地方跳: false },
    choices: ["table-row"],
    ...patch,
  };
}

describe("engine.ts 存储无关核心引擎", () => {
  it("身体变化不能只补条件或沿用上次筛查。同日再次变化要再次核对，随后仍按原题判断医生同意", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    const profile = baseProfile(t.manifest);
    const bundle: ProfileBundle = { profile, timeZone: "Asia/Shanghai", sessions: [], reviewData: {}, courses: [], docs: [],
      assessments: [{ name: "评估/2026-11-02-入门.json", raw: { schema: ASSESS_FORMAT, date: "2026-11-02", kind: "入门",
        base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }], conclusion: {} } }] };
    const date = "2026-11-04";
    const now = new Date(date + "T03:00:00Z");
    const course = () => exportProfileCourse(bundle, t, { week: 1, day: "A", now, offline: true });
    const plan = () => generateProfileSheet(bundle, t, { now });
    const append = (n: number) => bundle.assessments.push({ name: `评估/${date}-触发-${n}.json`,
      raw: { schema: ASSESS_FORMAT, date, kind: "触发", reasons: ["身体变化"], conclusion: {} } });
    // 既往已知、与原筛查相符的条件本身不代表出现新情况。
    profile.conditions.高血压 = true;
    expect(course().course).not.toBeNull();
    expect(plan().text).not.toBeNull();
    append(1);
    expect(auditProfileBundle(bundle, t, { now })).toContainEqual(expect.objectContaining({ requirement: "changeScreen" }));
    expect(course().course).toBeNull();
    expect(plan().text).toBeNull();
    expect(entryTestBlock(bundle, t, profile.product, now)).toContain("重筛");
    expect(coreIndex.assessmentForm(bundle, t, "段末", { now })).toMatchObject({ error: expect.stringContaining("重筛") });
    const trigger = coreIndex.assessmentForm(bundle, t, "触发", { now });
    expect("error" in trigger).toBe(false);
    if (!("error" in trigger)) expect(trigger.sections.map(s => s.id)).not.toContain("tests");
    const end = { name: "段末.json", raw: { schema: ASSESS_FORMAT, date, kind: "段末", segment: 1 } };
    expect(coreIndex.evaluateAssessment(bundle, t, "段末", end, { now }).error).toContain("重筛");
    expect(nextSegmentOptions(bundle, t, { now }).status).toBe("blocked");
    profile.screening.date = date;
    expect(course().course).toBeNull();
    Object.assign(profile.screening, { doctorCleared: false, reviewedChanges: reviewedChanges(bundle.assessments, date) });
    expect(plan().text).not.toBeNull();
    expect(course().course).not.toBeNull();
    append(2);
    expect(plan().text).toBeNull();
    Object.assign(profile.screening, { reviewedChanges: reviewedChanges(bundle.assessments, date) });
    Object.assign(profile.screening.answers[0], { answer: "是" });
    expect(course().course).toBeNull();
    expect(plan().text).toBeNull();
    Object.assign(profile.screening, { doctorCleared: true, doctorDate: date });
    expect(plan().text).not.toBeNull();
    expect(course().course).not.toBeNull();
  });
  it("index.ts 严禁导出 package.ts（保护课程包嵌入块唯一性）", () => {
    expect("packCourse" in coreIndex).toBe(false);
    expect("unpackCourse" in coreIndex).toBe(false);
    expect("packageInfo" in coreIndex).toBe(false);
    expect("PACKAGE_FORMAT" in coreIndex).toBe(false);
  });

  it("auditProfileBundle：拦截非法历史段号、缺 household 的菜单、历史计划单 legacyReadonly 免于 checkSheet", () => {
    const t = fixtureTemplates();
    const profile = baseProfile(t.manifest, {
      segments: [
        { n: 1, type: "标准", week: 1, start: "2026-11-02", product: "18-39岁-居家版" },
      ],
    });
    const bundle: ProfileBundle = {
      profile,
      timeZone: "Asia/Shanghai",
      sessions: [],
      reviewData: {},
      courses: [{ name: "历史/第1段/课程/x.json", raw: {}, archived: true, archivedSegment: 1 }],
      assessments: [],
      docs: [
        { name: "菜单/第1周.md", text: `${DECLARATION}\n\n周一：鸡胸肉配青菜`, kind: "menu" },
        // 旧版迁入的历史计划单（无生成标记，但标了 legacyReadonly）不触发 checkSheet 报错
        { name: "计划/第1段-第1周.md", text: `${DECLARATION}\n\n历史计划单归档`, kind: "plan", legacyReadonly: true },
      ],
    };
    const issues = auditProfileBundle(bundle, t, { now: new Date("2026-11-03T02:00:00Z") });
    expect(issues.some((i) => i.level === "error" && i.path.includes("历史/第1段") && /小于现在的第 1 段/.test(i.message))).toBe(true);
    expect(issues.some((i) => i.level === "error" && i.path === "菜单/第1周.md" && /household/.test(i.message))).toBe(true);
    expect(issues.some((i) => i.path === "计划/第1段-第1周.md" && /没有找到生成标记/.test(i.message))).toBe(false);

    // 去掉 legacyReadonly 后，手写计划单必被 checkSheet 拦下
    const strictBundle: ProfileBundle = {
      ...bundle,
      courses: [],
      docs: [{ name: "计划/第1段-第1周.md", text: `${DECLARATION}\n\n手写计划单`, kind: "plan" }],
    };
    const strictIssues = auditProfileBundle(strictBundle, t, { now: new Date("2026-11-03T02:00:00Z") });
    expect(strictIssues.some((i) => i.level === "error" && i.path === "计划/第1段-第1周.md" && /没有找到生成标记/.test(i.message))).toBe(true);
  });

  it("prepareSessionImport：覆盖去重、不可抹除症状/edited、CLOCK_SKEW_FUTURE 与时区校验", () => {
    const t = fixtureTemplates();
    const profile = baseProfile(t.manifest);
    const cid = courseIdFor("18-39岁-居家版", 1, "标准", 1, "A", false);
    const makeSession = (patch: Record<string, any> = {}) => ({
      schema: SESSION_FORMAT,
      course: {
        id: cid,
        name: "第 1 周 A 日",
        source: { plan: "yangxia.plans/1", product: "18-39岁-居家版", templates: "v1.0.0", segment: 1, type: "标准", week: 1, day: "A" },
      },
      startedAt: "2026-11-02T01:30:00.000Z", // 北京时间 09:30
      endedAt: "2026-11-02T01:55:00.000Z",
      items: [{ exercise: "squat", setsPlanned: 2, setsDone: 2 }],
      feeling: "正好",
      symptoms: { pain: false, dizzy: false, chest: false },
      ...patch,
    });
    const now = new Date("2026-11-02T02:00:00.000Z");
    const bundle: ProfileBundle = { profile, timeZone: "Asia/Shanghai", sessions: [], reviewData: {}, courses: [], assessments: [], docs: [] };

    // 正常接收
    const r1 = prepareSessionImport(bundle, makeSession(), { hosted: true, now });
    expect(r1.status).toBe("accepted");
    expect(r1.suggestedName).toBe("打卡/养夏_练习记录_2026-11-02_0930.json");

    // 未来超 5 分钟 → clock_skew_future
    const future = prepareSessionImport(bundle, makeSession({ startedAt: "2026-11-02T02:10:00.000Z", endedAt: "2026-11-02T02:30:00.000Z" }), { hosted: true, now });
    expect(future.status).toBe("clock_skew_future");
    expect(future.serverNow).toBe(now.toISOString());

    // 已有不适记录：--replace 不可将 pain 抹为 false
    const hurtSess = makeSession({ symptoms: { pain: true, dizzy: false, chest: false } });
    const withHurt: ProfileBundle = { ...bundle, sessions: [{ name: "打卡/s1.json", raw: hurtSess }] };
    const dup = prepareSessionImport(withHurt, hurtSess, { hosted: true, now });
    expect(dup.status).toBe("duplicate");
    const erasePain = prepareSessionImport(withHurt, makeSession(), { hosted: true, replace: true, now });
    expect(erasePain.status).toBe("rejected");
    expect(erasePain.reason).toContain("不能改成没有");

    // 已有 edited: true：--replace 不可抹除
    const editedSess = makeSession({ edited: true });
    const withEdited: ProfileBundle = { ...bundle, sessions: [{ name: "打卡/s2.json", raw: editedSess }] };
    const eraseEdited = prepareSessionImport(withEdited, makeSession(), { hosted: true, replace: true, now });
    expect(eraseEdited.status).toBe("rejected");
    expect(eraseEdited.reason).toContain("edited");
  });

  it("目录外项目不能按旧课认领或替换，已收原件仍可核对。合练、半量与拆分仍认原编号", () => {
    const profile = baseProfile(fixtureManifest());
    const bundle: ProfileBundle = { profile, timeZone: "Asia/Shanghai", sessions: [], reviewData: {}, courses: [], assessments: [], docs: [] };
    const now = new Date("2026-11-02T03:00Z");
    const make = (day: string, type = "标准", half = false, part?: { n: number; of: number }) => ({
      schema: SESSION_FORMAT,
      course: { name: "原名称", id: courseIdFor(profile.product, 1, type, 1, day, half, part),
        source: { plan: "yangxia.plans/1", product: profile.product, templates: "v1.0.0", segment: 1, type, week: 1, day,
          ...(half ? { half } : {}) } },
      startedAt: "2026-11-02T01:00:00.000Z", endedAt: "2026-11-02T01:15:00.000Z",
      items: [{ exercise: "squat", setsPlanned: 2, setsDone: 1 }],
      feeling: "吃力", symptoms: { pain: true, dizzy: false, chest: false },
    });
    const legacy = { legacyOwner: profile.code, now };
    const raw = make("flexibility");
    for (const variant of ["hot", "grip", "low-bar", "short", "minimum-push", "minimum-squat"]) {
      const original = make("A");
      const course = { ...original.course, source: { ...original.course.source, variant },
        id:courseIdFor(profile.product, 1, "标准", 1, "A", false, undefined, variant) };
      const supported = ["short", "minimum-push", "minimum-squat"].includes(variant);
      expect(prepareSessionImport(bundle, { ...original, course }, legacy).status, variant)
        .toBe(supported ? "accepted" : "rejected");
    }
    const rejection = prepareSessionImport(bundle, raw, legacy);
    expect(rejection).toMatchObject({ status: "rejected", reason: expect.stringContaining("不适也未同步") });
    expect(rejection.hurt).toHaveLength(1);
    const old = { ...bundle, sessions: [{ name: "打卡/原件.json", raw }] };
    expect(prepareSessionImport(old, raw, { now }).status).toBe("duplicate");
    expect(prepareSessionImport(old, { ...raw, feeling: "正好" }, { ...legacy, replace: true }).status).toBe("rejected");
    const claimed = { ...bundle, sessions: [{ name: "打卡/原件.json", raw: { ...raw, edited: true } }] };
    expect(prepareSessionImport(claimed, raw, legacy).status).toBe("duplicate");
    expect(prepareSessionImport(claimed, raw, { now }).status).toBe("rejected");
    expect(prepareSessionImport(claimed, raw, { hosted: true, replace: true, now }).status).toBe("rejected");
    for (const valid of [make("A", "标准", true), make("C", "标准", false, { n: 1, of: 2 })])
      expect(prepareSessionImport(bundle, valid, legacy).status).toBe("accepted");
    expect(prepareSessionImport(bundle, make("B+C"), legacy).status).toBe("rejected");
    profile.segments[0].type = "减量";
    expect(prepareSessionImport(bundle, make("B+C", "减量"), legacy).status).toBe("accepted");
    for (const key of ["B", "C"])
      expect(prepareSessionImport(bundle, make(key, "减量"), legacy).status).toBe("rejected");
  });

  it("真实模板：exportProfileCourse 输出完整交付信封、detectInvalidatedCourses 覆盖全部作废触发条件、node.ts 防路径穿越", async () => {
    if (!(await templatesDir())) return;
    const t = await loadTemplates();
    // 验证 node.ts 新增能力
    expect(t.templateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(t.motionHashes).length).toBeGreaterThan(0);
    expect(t.listDocs().length).toBeGreaterThan(0);
    expect(t.readDoc("全家餐饮模板")).toBeTruthy();
    expect(t.readDoc("../README")).toBeNull();
    expect(t.resolveImage("../manifest.json")).toBeNull();
    expect(t.resolveImage("nonexistent.svg")).toBeNull();

    const profile = baseProfile(t.manifest);
    const bundle: ProfileBundle = {
      profile,
      timeZone: "Asia/Shanghai",
      sessions: [],
      reviewData: {},
      courses: [],
      assessments: [
        {
          name: "评估/2026-11-02-入门.json",
          raw: {
            schema: ASSESS_FORMAT,
            date: "2026-11-02",
            kind: "入门",
            base: 0,
            tests: [{ id: "pushup-test", level: 2, value: 8 }],
            conclusion: {},
          },
        },
      ],
      docs: [],
    };
    const now = new Date("2026-11-02T03:00:00Z");
    const exp = exportProfileCourse(bundle, t, { week: 1, day: "A", now });
    expect(exp.issues.filter((i) => i.level === "error")).toEqual([]);
    expect(exp.envelope).not.toBeNull();
    expect(exp.envelope!.schema).toBe(DELIVERY_FORMAT);
    expect(exp.envelope!.declaration).toBe(DECLARATION);
    expect(exp.envelope!.templateHash).toBe(t.templateHash);
    expect(exp.envelope!.notes.length).toBeGreaterThan(0);

    // 计划单生成
    const sh = generateProfileSheet(bundle, t, { now });
    expect(sh.issues).toEqual([]);
    expect(sh.file).toBe("计划/第1段-第1周.md");
    expect(sh.text).toContain("未经专业审核");

    // 1. 正常状态不作废
    const active = [{ name: "课程/第1段-第1周-A日.json", raw: exp.course!, createdDate: "2026-11-02" }];
    expect(detectInvalidatedCourses(bundle, t, active, { now })).toEqual([]);

    // 同日先减量再发布，不应一取课就作废。发布后又减或旧库缺少依据仍拦。
    const down = { date: "2026-11-02", move: "pushup", field: "level", to: 1, rule: "减量" };
    const changed = { ...bundle, profile: { ...bundle.profile, progressLog: [down] } };
    const republished = [{ ...active[0], publishedProgressCount: 1 }];
    expect(detectInvalidatedCourses(changed, t, republished, { now })).toEqual([]);
    expect(detectInvalidatedCourses(changed, t, active, { now })).toHaveLength(1);
    changed.profile.progressLog.push(down);
    expect(detectInvalidatedCourses(changed, t, republished, { now })).toHaveLength(1);

    // 2. 导出后新增不适 → 强制作废
    const sickBundle: ProfileBundle = {
      ...bundle,
      sessions: [{
        name: "打卡/hurt.json",
        raw: {
          schema: SESSION_FORMAT,
          course: { id: exp.course!.id, name: exp.course!.name, source: exp.course!.source },
          startedAt: "2026-11-02T04:00:00.000Z",
          items: [{ exercise: exp.course!.blocks[0].items[0].exercise, setsPlanned: 2, setsDone: 1 }],
          feeling: "吃力",
          symptoms: { pain: true, dizzy: false, chest: false },
        },
      }],
    };
    const invSick = detectInvalidatedCourses(sickBundle, t, active, { now });
    expect(invSick).toHaveLength(1);
    expect(invSick[0].reason).toContain("疼痛、头晕或胸闷");

    // 3. 筛查改出"是"且无医生同意 → 强制作废
    const docBundle: ProfileBundle = {
      ...bundle,
      profile: baseProfile(t.manifest, {
        screening: {
          ...screeningAllNo(t.manifest, "a18"),
          answers: screeningAllNo(t.manifest, "a18").answers.map((a, i) => (i === 0 ? { ...a, answer: "是" } : a)),
          doctorCleared: false,
          doctorDate: undefined,
        },
      }),
    };
    const invDoc = detectInvalidatedCourses(docBundle, t, active, { now });
    expect(invDoc).toHaveLength(1);
    expect(invDoc[0].reason).toContain("医生同意");

    // 4. 推进到第 2 周 → 第 1 周旧课作废
    const nextWkBundle: ProfileBundle = {
      ...bundle,
      profile: baseProfile(t.manifest, {
        segments: [
          { n: 1, type: "标准", week: 1, start: "2026-11-02", product: "18-39岁-居家版" },
          { n: 1, type: "标准", week: 2, start: "2026-11-09", product: "18-39岁-居家版" },
        ],
      }),
    };
    const invNext = detectInvalidatedCourses(nextWkBundle, t, active, { now: new Date("2026-11-09T03:00:00Z") });
    expect(invNext).toHaveLength(1);
    expect(invNext[0].reason).toContain("第 1 段第 2 周");
  });
});

describe("零完成仍保留安全依据", () => {
  it("按次轮换只接着最近一次实际做过的选择，首周、跳过、手改都不推进", () => {
    const t = fixtureTemplates();
    const profile = baseProfile(t.manifest);
    const row = (day:number, move:string, done:number, edited=false) => ({
      name:String(day),raw:{startedAt:`2026-11-0${day}T08:00:00Z`,edited,
        course:{source:{segment:1,day:"A",week:2,picks:move ? {A6A7:move} : {}}},
        items:[{exercise:move || "plank",setsDone:done}]}
    });
    const b:ProfileBundle={profile, sessions:[row(4,"dead-bug",0),row(2,"dead-bug",2),row(1,"",2),row(5,"dead-bug",1,true),row(3,"plank",1)],
      reviewData:{}, assessments:[], courses:[],docs:[]};
    expect(dayContext(coreIndex.buildAssessContext(b,t,{now:new Date("2026-11-06")}),2,"A").lastRotation).toEqual({A6A7:"plank"});
  });

  it("全跳过、空清单和零组不算训练，旧记录缺字段沿用原口径", () => {
    const raw = [{ items: [] }, { items: [{ setsDone: 0 }] }, { items: [{ skipped: true }] }, { items: [{ setsDone: 0 }, { setsDone: 1 }] }, { items: [{}] }, {}];
    expect(raw.map(coreIndex.hasTraining)).toEqual([false, false, false, true, true, true]);
    expect(coreIndex.trainingCount(raw.map(r => ({ raw: r, date: "2026-11-02" })))).toBe(3);
  });

  it("最低可行和精简版全跳过也不遮盖中断、不推进轮换，胸闷仍占当天并跨日拦住 CLI", () => {
    const t = fixtureTemplates(), date = "2026-11-02", next = "2026-11-03";
    const profile = baseProfile(t.manifest);
    const sessions = ["minimum-push", "short"].map((variant, i) => ({
      name: "记录" + i, raw: {
        startedAt: date + "T08:00:00Z", course: { source: { day: "A", segment: 1, week: 1, variant } },
        items: [{ setsDone: 0, skipped: true }], symptoms: { pain: false, dizzy: false, chest: true }
      }
    }));
    const b: ProfileBundle = { profile, sessions, reviewData: {}, assessments: [], courses: [], docs: [] };
    expect(coreIndex.trainingDates([], sessions, {}, next, "UTC")).toEqual([]);
    expect(coreIndex.weekDaySummary(b, date)).toMatchObject({ minimumTrainings: 0, shortTrainings: 0, symptoms: { chest: true } });
    expect(coreIndex.profileDayState(b, t, date).blocked).toBe(true);
    expect(coreIndex.profileDayState(b, t, next).medicalIds).toEqual(["legacy-chest-" + date]);
    expect(coreIndex.preExportErrors(b, t, { now: new Date(next) }).some(e => e.message.includes("本次限制"))).toBe(true);
    expect(coreIndex.profileDayState({ ...b, clearedMedicalIds: [] }, t, next).medicalIds).toEqual([]);
    const form = coreIndex.reviewForm(b, t, { now: new Date(next) });
    if ("error" in form) throw Error(form.error);
    expect(form.minTrainings).toBe(0);
    expect(form.symptomsLocked).toBe(true);
    expect(dayContext(coreIndex.buildAssessContext(b, t, { now: new Date(next) }), 1, "A").sessionsDone).toBe(0);
  });
});
