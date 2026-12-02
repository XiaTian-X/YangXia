// 阶段 9-0b：开下一段（设计稿"养夏 · 培训期与开下一段设计"）。第 4 周复盘 → 段末评估 → 网页上开第 2 段：
// 选项不预选、本人要答的培训期一问必答、开了以后能发第 2 段第 1 周的课（带培训期）；65 岁以上"先看医生"不给任何选项。
// 前面几周用接口走（表单由服务端给、记录照核心库组装），开段这一步在网页上点。
import { expect, test, type Page } from "@playwright/test";
import { buildAssessmentRecord, buildReviewRecord, DECLARATION, fieldVisible } from "@yangxia/course-core";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";

type Obj = Record<string, any>;
const PASS = "AdminPass123!";
const CLI = /npm run|档案\.json|course (export|assess|plan)|\{\}/;
const day = (n: number) => new Date(Date.UTC(2026, 10, 2 + n)).toISOString().slice(0, 10);

async function api<T = any>(page: Page, path: string, body?: unknown): Promise<T> {
  return page.evaluate(async ([p, b]) => {
    const r = await fetch(p as string, {
      method: b === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-YangXia-CSRF": "1" },
      body: b === undefined ? undefined : JSON.stringify(b),
      credentials: "include",
    });
    const j = await r.json();
    if (!r.ok) throw new Error(`${p}: ${JSON.stringify(j)}`);
    return j;
  }, [path, body] as const) as Promise<T>;
}

/** 表单的必填项照给的值、没给的照最小值填（习惯每周 5 天达标）。 */
function fill(form: { sections: { fields: any[] }[] }, values: Obj): Obj {
  const out = { ...values };
  for (const f of form.sections.flatMap((x) => x.fields)) {
    if (!f.required || f.readonly || out[f.key] !== undefined || !fieldVisible(f, out)) continue;
    const inp = f.input as Obj;
    out[f.key] = f.key.startsWith("habits.") ? 5 : inp.type === "yesno" ? false : inp.type === "enum" ? inp.options[0].value : inp.min ?? 1;
  }
  return out;
}

async function intakeInput(page: Page, answers: Obj, extra: Obj) {
  const f = await api(page, "/api/intake/form", answers);
  const screening = Object.fromEntries((f.form.screening.items as string[]).map((x) => [x, "否"]));
  return { answers: { ...answers, screening }, startDate: day(0), timezone: "Asia/Shanghai", wake: "07:00", ...extra };
}

/** 拨钟以后重新登录（几周跨度会超过会话时长）。 */
async function at(page: Page, srv: { setNow: (d: Date) => void }, iso: string) {
  srv.setNow(new Date(iso));
  await page.evaluate(async (pw) => {
    await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json", "X-YangXia-CSRF": "1" }, credentials: "include", body: JSON.stringify({ username: "admin", password: pw, kind: "web" }) });
  }, PASS);
}

async function review(page: Page, pid: string, week: number, next: "advance" | "end", values: Obj) {
  const rf = (await api(page, `/api/profiles/${pid}/reviews/form`, { symptoms: false })).form;
  const reviewJson = buildReviewRecord(rf, fill(rf, { symptoms: false, ...values }));
  await api(page, `/api/profiles/${pid}/reviews`, { startDate: rf.start, week, reviewJson, reviewMd: `${DECLARATION}\n\n第 ${week} 周`, next });
}

async function assess(page: Page, pid: string, kind: string, date: string, values: Obj = {}) {
  const f = (await api(page, `/api/profiles/${pid}/assessments/form?kind=${encodeURIComponent(kind)}`)).form;
  const record = buildAssessmentRecord({ ...f, lines: [] }, fill(f, values), date);
  return api(page, `/api/profiles/${pid}/assessments`, { record });
}

test("开下一段：第 4 周复盘 → 段末评估 → 网页上开第 2 段（本人答培训期）→ 能发第 2 段第 1 周的课；65 岁以上先看医生不给选项", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(srv.baseUrl);
    await page.locator('input[name="setupCode"]').fill(srv.setupCode);
    await page.locator('input[name="password"]').fill(PASS);
    await page.locator('input[name="confirmPassword"]').fill(PASS);
    await page.getByRole("button", { name: "创建管理员并进入" }).click();
    await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
    const rules = await api(page, "/api/intake/form", { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" });
    test.skip(!rules.form.training, "离线样例模板没有培训期");

    // 居家版、有基础（入门评估 base 2）：第 1 段没问培训期、按不要；4 周每周练 4 次
    const home = await intakeInput(page, { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版", conditions: { 高血压: false } },
      { code: "开段甲", birth: "1995-05", body: "不记", choices: ["table-row"] });
    const created = await createByApi(page, api, "/api/profiles/from-intake", {
      input: home,
      initialAssessment: { schema: "yangxia.assessment" + "/1", date: day(0), kind: "入门", base: 2, tests: [{ id: "pushup-test", level: 2, value: 8 }] },
    });
    const pid = created.id as string;
    for (let w = 1; w <= 4; w++) {
      await at(page, srv, `${day(7 * w)}T02:00:00.000Z`);
      await review(page, pid, w, w < 4 ? "advance" : "end", { trainings: 4 });
    }
    await assess(page, pid, "段末", day(28));

    await page.reload();
    // 档案页提示能开下一段，点过去
    await page.getByRole("button", { name: "家庭与档案" }).click();
    await expect(page.getByText("第 1 段练完了（段末评估：添装备）")).toBeVisible();
    await page.getByRole("button", { name: '去"评估与复盘"' }).click();
    const card = page.locator("section.ns-card");
    await expect(card.getByRole("heading", { name: "第 1 段练完了，开第 2 段" })).toBeVisible();
    await expect(card.locator(".verdict")).toHaveText("添装备");
    await expect(card.getByText("「完成 ≥ 14 练」")).toBeVisible();
    // 不预选；没选不能提交
    const opts = card.getByRole("group", { name: "开法" });
    await expect(opts.locator('[aria-pressed="true"]')).toHaveCount(0);
    await expect(card.getByRole("button", { name: "先选一种开法" })).toBeDisabled();
    await expect(opts.getByRole("button", { name: /进稳定期/ })).toBeVisible();
    await opts.getByRole("button", { name: /再开一段标准段/ }).click();
    // 本人要答的那一问：必答
    await expect(card.getByRole("heading", { name: "这一段第 1 周要不要培训期？" })).toBeVisible();
    await expect(card.getByRole("button", { name: "先答培训期那一问" })).toBeDisabled();
    await card.getByRole("group", { name: "这一段第 1 周要不要培训期" }).getByRole("button", { name: /要培训期/ }).click();
    await expect(card.getByRole("group", { name: "开始日期" }).locator('[aria-pressed="true"]')).toHaveCount(1);
    expect(await card.innerText()).not.toMatch(CLI);
    await card.getByRole("button", { name: "照规则核对后开第 2 段" }).click();
    const done = page.locator("section.ns-done");
    await expect(done.getByRole("heading", { name: "第 2 段开好了" })).toBeVisible();
    await expect(done.getByText("第 1 周是培训期")).toBeVisible();

    // 开了以后：档案多了第 2 段第 1 周（有培训期），能发第 1 周的课，课里带呼吸练习和讲解
    const detail = await api(page, `/api/profiles/${pid}`);
    expect(detail.profile.segments.at(-1)).toMatchObject({ n: 2, week: 1, start: day(28), training: true });
    await done.getByRole("button", { name: "去排课中心发第 1 周的课" }).click();
    await expect(page.getByText("排课中心").first()).toBeVisible();
    const pub = await api(page, `/api/profiles/${pid}/courses/publish`, { week: 1, day: "A" });
    expect(pub.envelope.course.coaching.training).toBe(true);
    expect(pub.envelope.course.coaching.breathing.text).toBeTruthy();

    // 65 岁以上：第 1 周培训期掌握了，后面照常；第 4 周差点摔倒一次 → 段末"先看医生"，卡上不给任何选项
    const senior = await intakeInput(page, { stage: "65 岁以上", product: "65岁以上-椅子辅助版" },
      { code: "开段老", birth: "1950-05", walkBase: 20, doctorCleared: true, doctorDate: day(0) });
    await at(page, srv, `${day(0)}T03:00:00.000Z`);
    const sp = (await createByApi(page, api, "/api/profiles/from-intake", { input: senior })).id as string;
    await assess(page, sp, "入门", day(0), {
      companion: true, doctorCleared: true, doctorDate: day(0), "tests.chair-stand-30s.value": 10, "tests.chair-stand-30s.hands": "扶椅子", "tests.chair-stand-30s.done": true,
      "fallRisk.askedOn": day(0), "fallRisk.general.fell": false, "fallRisk.general.unsteady": false, "fallRisk.general.fear": false, "fallRisk.needsSupport": false, "fallRisk.hardToStand": false, "fallRisk.dizzy": false,
      "fallRisk.walk4m": { seconds: 3.5, cane: false, siteOk: true, testedOn: day(0) }, "fallRisk.tug": { seconds: 9, cane: false, siteOk: true, chairOk: true, testedOn: day(0) },
    });
    await at(page, srv, `${day(6)}T10:00:00.000Z`);
    await assess(page, sp, "培训", day(6), { companion: true, "tests.covered.value": true, "tests.breath.value": true, "tests.form.value": true, "tests.force.value": true });
    for (let w = 1; w <= 4; w++) {
      await at(page, srv, `${day(7 * w)}T02:00:00.000Z`);
      await review(page, sp, w, w < 4 ? "advance" : "end", { trainings: 3, falls: 0, nearFalls: w === 4 ? 1 : 0, dizzy: 0 });
    }
    // 段末结论是"先看医生"：服务端要档案记的医生同意晚于这件事才收这份评估——照实先记看过医生的那天
    const sd = await api(page, `/api/profiles/${sp}`);
    await page.evaluate(async ([p, b]) => {
      const r = await fetch(p, { method: "PATCH", headers: { "Content-Type": "application/json", "X-YangXia-CSRF": "1" }, credentials: "include", body: b });
      if (!r.ok) throw new Error(await r.text());
    }, [`/api/profiles/${sp}`, JSON.stringify({ expectedVersion: sd.version, patch: { screening: { ...sd.profile.screening, doctorDate: day(28) } } })] as const);
    await assess(page, sp, "段末", day(28), { companion: true, doctorCleared: true, doctorDate: day(28), weightDrop: false, "tests.chair-stand-30s.value": 10, "tests.chair-stand-30s.hands": "扶椅子", "tests.chair-stand-30s.done": true });
    await page.reload();
    await page.getByLabel("切换当前档案").selectOption(sp);
    await page.getByRole("button", { name: "评估与复盘" }).click();
    const doctor = page.locator("section.ns-state.danger");
    await expect(doctor.getByText("先看医生", { exact: true }).first()).toBeVisible();
    await expect(doctor).toContainText("医生同意以后做触发评估");
    await expect(page.getByRole("group", { name: "开法" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /照规则核对后开/ })).toHaveCount(0);
    expect(await doctor.innerText()).not.toMatch(CLI);
  } finally {
    await srv.close();
  }
});
