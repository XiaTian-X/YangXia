import { api } from "./api.ts";
// 阶段 9-0b：开下一段（设计稿"养夏 · 培训期与开下一段设计"）。第 4 周复盘 → 段末评估 → 网页上开第 2 段：
// 选项不预选、本人要答的培训期一问必答、开了以后能发第 2 段第 1 周的课（带培训期）；65 岁以上"先看医生"不给任何选项。
// 前面几周用接口走（表单由服务端给、记录照核心库组装），开段这一步在网页上点。
import { expect, test, type Page } from "@playwright/test";
import { ASSESS_FORMAT, buildAssessmentRecord, buildReviewRecord, DECLARATION, fieldVisible, PROFILE_FORMAT } from "@yangxia/course-core";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";

type Obj = Record<string, any>;
const PASS = "AdminPass123!";
const CLI = /npm run|档案\.json|course (export|assess|plan)|\{\}/;
const day = (n: number) => new Date(Date.UTC(2026, 10, 2 + n)).toISOString().slice(0, 10);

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
  const f = await api(page, "/api/intake/form", {...answers, conditions:undefined});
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
    const pid = await homeThroughEnd(page, srv);
    await page.reload();
    // 档案页提示能开下一段，点过去
    await page.getByRole("button", { name: "家庭与档案" }).click();
    await expect(page.getByText("第 1 段练完了（段末评估：添装备）")).toBeVisible();
    await page.getByRole("button", { name: '去"评估与复盘"' }).click();
    const card = page.locator("section.ns-card");
    await expect(card.getByRole("heading", { name: "第 1 段练完了，开第 2 段" })).toBeVisible();
    await expect(card.locator(".verdict")).toHaveText("可选器材");
    await expect(card.getByText(/无需为开段购买器材/)).toBeVisible();
    await expect(card.getByText(/成品依据 · 原文「添装备」/)).toBeVisible();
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
    const sp = (await createByApi(page, api, "/api/profiles/from-intake", { input: senior, isManaged: true })).id as string;
    await assess(page, sp, "入门", day(0), {
      companion: true, doctorCleared: true, doctorDate: day(0), "tests.chair-stand-30s.value": 10, "tests.chair-stand-30s.hands": "扶椅子", "tests.chair-stand-30s.done": true,
      "fallRisk.askedOn": day(0), "fallRisk.general.fell": false, "fallRisk.general.unsteady": false, "fallRisk.general.fear": false, "fallRisk.needsSupport": false, "fallRisk.hardToStand": false, "fallRisk.dizzy": false,
      "fallRisk.walk4m": { seconds: 3.5, cane: false, siteOk: true, testedOn: day(0) }, "fallRisk.tug": { seconds: 9, cane: false, siteOk: true, chairOk: true, testedOn: day(0) },
    });
    // 长者固定日上午的提示靠近时段，预留时段本身不作新的开练限制。
    await page.reload();
    await page.getByLabel("切换当前档案").selectOption(sp);
    const week = page.getByRole("region", { name: "按日期安排课程" });
    const morning = "请按成品在指定日上午训练。时段仅用于预留。";
    await expect(week.getByRole("region", { name: "按建议安排" })).toContainText(morning);
    await week.getByLabel("正式课统一开始时间").fill("13:00");
    await week.getByLabel("正式课统一结束时间").fill("16:00");
    await week.getByRole("button", { name: "按建议安排" }).click();
    await week.getByRole("button", { name: /^2026-11-02 / }).click();
    await expect(week.getByRole("region", { name: "当天时间线" })).toContainText(morning);
    await expect(week.getByLabel("A 日开始时间")).toHaveValue("13:00");
    await at(page, srv, `${day(6)}T10:00:00.000Z`);
    await assess(page, sp, "培训", day(6), { companion: true, "tests.covered.value": true, "tests.breath.value": true, "tests.form.value": true, "tests.force.value": true });
    for (let w = 1; w <= 4; w++) {
      await at(page, srv, `${day(7 * w)}T02:00:00.000Z`);
      await review(page, sp, w, w < 4 ? "advance" : "end", { trainings: 3, falls: 0, nearFalls: w === 4 ? 1 : 0, dizzy: 0 });
    }
    // 段末结论是"先看医生"：服务端要档案记的医生同意晚于这件事才收这份评估——照实先记看过医生的那天
    const sd = await api(page, `/api/profiles/${sp}`);
    await api(page, `/api/profiles/${sp}`, { expectedVersion: sd.version, patch: { screening: { ...sd.profile.screening, doctorDate: day(28) } } }, "PATCH");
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

async function homeThroughEnd(page: Page, srv: Awaited<ReturnType<typeof startLiveTestServer>>, trainings = 4) {
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill(PASS);
  await page.locator('input[name="confirmPassword"]').fill(PASS);
  await page.getByRole("button", { name: "创建管理员并进入" }).click();
  await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
  const rules = await api(page, "/api/intake/form", { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" });
  expect(rules.form.training).toBeTruthy();

  // 居家版、有基础（入门评估 base 2）。用每周实际次数走到不同的段末结论。
  const home = await intakeInput(page, { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版", conditions: { 高血压: false } },
    { code: "开段甲", birth: "1995-05", body: "不记", choices: ["table-row"] });
  const created = await createByApi(page, api, "/api/profiles/from-intake", {
    input: home,
    initialAssessment: { schema: ASSESS_FORMAT, date: day(0), kind: "入门", base: 2, tests: [{ id: "pushup-test", level: 2, value: 8 }] },
  });
  const pid = created.id as string;
  for (let w = 1; w <= 4; w++) {
    await at(page, srv, `${day(7 * w)}T02:00:00.000Z`);
    await review(page, pid, w, w < 4 ? "advance" : "end", { trainings });
  }
  await assess(page, pid, "段末", day(28));

  return pid;
}

test("周二开段，批量添加只选周二起的日期，周一意向仍可手选", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    await page.setViewportSize({ width:360, height:800 });
    const path = "/api/profiles/" + await homeThroughEnd(page,srv);
    const opts = await api(page,path+"/next-segment");
    await api(page,path+"/next-segment",{optionId:"repeat-standard",trainingChoice:true,start:day(29),expectedVersion:opts.version});
    await page.reload();
    await page.getByText("更多操作 · 批量添加或留空").click();
    await page.getByLabel("批量选择恢复项目").selectOption("lunch");
    await expect(page.getByRole("button",{name:"补到适用日期（6 天）"})).toBeEnabled();
    await page.getByText("添加日常活动或保留时段",{exact:true}).click();
    const panel=page.locator(".week-daily");
    await panel.getByLabel("日常活动项目").selectOption("lunch");
    await panel.getByLabel("日常活动开始时间").fill("12:30");
    await panel.getByLabel("日常活动结束时间").fill("13:00");
    const monday = panel.getByRole("checkbox",{name:/11\/30 .*仅存意向/});
    await monday.check();
    await panel.getByRole("button",{name:"适用工作日"}).click();
    await expect(monday).not.toBeChecked();
    await expect(panel.locator("input:checked")).toHaveCount(4);
    await panel.getByRole("button",{name:"适用日期",exact:true}).click();
    await expect(monday).not.toBeChecked();
    await expect(panel.locator("input:checked")).toHaveCount(6);
    await panel.getByRole("button",{name:"填入预览（6 天）"}).click();
    await expect(page.getByRole("button",{name:"发布本周安排",exact:true})).toBeEnabled();
  } finally { await srv.close(); }
});

test("减量段无建议日时可按日期选择正式课，不把可手选的日期说成已有安排", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const path = "/api/profiles/" + await homeThroughEnd(page, srv, 1);
    const { version } = await api(page, path + "/next-segment");
    await api(page, path + "/next-segment", {
      expectedVersion: version, optionId: "repeat-reduced", start: day(28), trainingChoice: false,
    });
    const { calendar, days } = await api(page, path + "/schedule");
    expect(calendar.policy.reduced).toBe(true);
    expect(calendar.policy.schedule.reduced).toEqual([]);
    expect(calendar.suggestions).toEqual([]);
    expect(days).toContain("B+C");
    await page.reload();
    const week = page.getByRole("region", { name: "按日期安排课程" });
    await expect(week).toContainText("本周未指定建议日。请点日期，在“正式课”中按本周训练单逐日选择。");
    await expect(week).not.toContainText("已有安排和留空日期均已保留");
    await expect(week.getByRole("button", { name: "按建议安排" })).toHaveCount(0);
    await week.getByRole("button", { name: new RegExp("^" + day(28)) }).click();
    const options = week.getByRole("combobox", { name: "正式课", exact: true });
    await expect(options.locator("option")).toHaveText([
      "不排正式课", "腿臀训练 · 力量 · 减量", "上肢推拉合练 · 力量 · 减量", "全身循环 · 综合 · 减量",
    ]);
    await options.selectOption({label:"上肢推拉合练 · 力量 · 减量"});
    await expect(week).toContainText("上肢推拉合练算一节主课");
    await expect(week).toContainText("正式课 1 节");
    await week.getByLabel("上肢推拉合练开始时间").fill("14:00");
    await week.getByLabel("上肢推拉合练结束时间").fill("17:00");
    await week.getByRole("button", { name: "按日发布" }).click();
    await week.getByRole("button", { name: "确认发布" }).click();
    await expect(page.getByText(/已发布日期安排/)).toBeVisible();
    expect((await api(page, path + "/schedule")).calendar.published).toMatchObject([{ date: day(28), day: "B+C" }]);
  } finally { await srv.close(); }
});

test("同周无日期的最低可行卡保留动作名，并标出各自的主课", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = "/api/profiles/" + await homeThroughEnd(page, srv, 1);
    const { version } = await api(page, path + "/next-segment");
    await api(page, path + "/next-segment", {
      expectedVersion: version, optionId: "repeat-reduced", start: day(28), trainingChoice: false,
    });
    for (const day of ["A", "B+C"]) await api(page, path + "/courses/publish", { week: 1, day });
    const { activeCourses } = await api(page, path + "/schedule");
    await page.reload();
    for (const variant of ["minimum-push", "minimum-squat"]) {
      const cards = activeCourses.filter((record: Obj) => record.variant === variant);
      expect(cards).toHaveLength(2);
      const title = cards[0].envelope.course.blocks[0].items[0].name;
      expect(cards[1].envelope.course.blocks[0].items[0].name).toBe(title);
      const versions = page.locator(".card-soft").filter({ has: page.getByText(title, { exact: true }) });
      for (const main of ["腿臀训练", "上肢推拉合练"]) {
        const card = versions.filter({ hasText: "最低可行 · 对应主课「" + main + "」" });
        await expect(card.locator(".row-between > strong")).toHaveText(title);
        await expect(card.locator(".tag")).toContainText("第 1 周 · 减量");
      }
    }
  } finally { await srv.close(); }
});

test("窄屏可登记减重同意，查看段末目标并换场地，另一标签页未保存的主课换版后须重选", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const pid = await homeThroughEnd(page, srv);
    await page.reload();
    await page.getByRole("button", { name: "档案", exact: true }).click();
    await page.getByRole("button", { name: "重新筛查", exact: true }).click();
    await page.getByLabel(/逐项重新核对全部答案/).check();
    await page.getByRole("button", { name: "保存本次筛查" }).click();
    await expect.poll(async () => (await api(page, "/api/profiles/" + pid)).profile.screening.date).toBe(day(28));
    const mgmt = page.getByRole("button", { name: "减重同意和专业饮食方案" });
    await mgmt.click();
    await page.getByLabel("要登记哪一项").selectOption("weightClear");
    await page.getByLabel("实际日期", { exact: true }).fill(day(28));
    await page.getByRole("button", { name: "追加记录" }).click();
    await expect.poll(async () => (await api(page, "/api/profiles/" + pid)).profile.weightClear).toEqual([{ date: day(28) }]);
    const draft = await page.context().newPage();
    await draft.goto(srv.baseUrl);
    const week = draft.getByRole("region", { name: "按日期安排课程" });
    const saturday = week.getByRole("button", { name: new RegExp("^" + day(33)) });
    const formal = week.getByRole("combobox", { name: "正式课", exact: true });
    const undo = week.getByRole("button", { name: "撤销上次调整" });
    await saturday.click();
    await formal.selectOption("D");
    await week.getByLabel("全身循环开始时间").fill("15:00");
    await week.getByLabel("全身循环结束时间").fill("18:00");
    for (const [name, start, end] of [["午餐后散步", "12:15", "12:45"], ["晚餐后散步", "20:00", "20:30"]]) {
      await week.getByRole("checkbox", { name }).check();
      await week.getByLabel(name + "开始时间").fill(start);
      await week.getByLabel(name + "结束时间").fill(end);
    }
    await draft.locator(".day-card").filter({ hasText: "全身循环" }).click();
    await expect(undo).toBeEnabled();
    await expect(saturday).toContainText("全身循环");
    await page.getByRole("button", { name: "评估复盘", exact: true }).click();
    await page.getByRole("tab", { name: "评估", exact: true }).click();
    await page.getByRole("tab", { name: "段末" }).click();
    await expect(page.getByText("进入稳定期时的目标", { exact: true }).first()).toBeVisible();
    const button = page.getByRole("button", { name: "换场地或年龄段", exact: true });
    const panel = page.locator("section").filter({ has: button }).last();
    await button.click();
    const product = "18-39岁-纯徒手版";
    await panel.getByLabel("准备换到哪份起始期成品").selectOption(product);
    await expect(panel.getByText("核对新成品条件").or(panel.getByRole("button", { name: "确认这一条" }))).toBeVisible();
    if (await panel.getByRole("button", { name: "确认这一条" }).count()) {
      await panel.locator(".consent-text").evaluate(el => { el.scrollTop = el.scrollHeight; });
      await panel.getByRole("checkbox").check();
      await panel.getByRole("button", { name: "确认这一条" }).click();
    }
    await panel.getByLabel("平时起床时间").fill("07:00");
    await expect(panel.getByRole("button", { name: "核对条件并查看评估项" })).toBeDisabled();
    await panel.getByRole("button", { name: /没有适用的桌子或门框/ }).click();
    await panel.getByRole("button", { name: "核对条件并查看评估项" }).click();
    const preview = panel.getByRole("button", { name: "预览换版" });
    const checked = panel.getByRole("button", { name: "已核对今天的要求，继续" });
    await expect(checked).toBeVisible();
    await expect(preview).toHaveCount(0);
    await panel.getByRole("button", { name: "暂不测试，返回条件" }).click();
    await panel.getByRole("button", { name: "核对条件并查看评估项" }).click();
    await checked.click();
    await expect(preview).toBeVisible();
    for (const input of await panel.locator('input[type="number"]').all()) await input.fill("8");
    for (const select of await panel.locator("fieldset select").all()) await select.selectOption({ index: 1 });
    await preview.click();
    const choice = panel.getByLabel("本人要培训期吗");
    const commit = panel.getByRole("button", { name: "确认换版并开段" });
    await expect(commit).toBeVisible();
    if (await choice.count()) await choice.selectOption("false");
    await commit.click();
    const current = async () => (await api(page, "/api/profiles/" + pid)).profile;
    await expect.poll(async () => (await current()).product).toBe(product);
    expect((await current()).choices).toEqual(["no-row-support"]);
    await draft.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(saturday).toContainText("待核对的课程");
    await expect(saturday).not.toContainText(/全身循环|徒手有氧|单车有氧/);
    await expect(undo).toBeDisabled();
    await expect(week.getByRole("button", { name: "发布本周安排" })).toBeDisabled();
    await expect(draft.locator(".day-card[aria-pressed=true]")).toHaveCount(0);
    await draft.getByRole("button", { name: "刷新", exact: true }).click();
    await saturday.click();
    await expect(formal).toHaveValue("unknown");
    await expect(week.getByRole("button", { name: "按日发布" })).toBeDisabled();
    await expect(draft.locator(".day-card[aria-pressed=true]")).toHaveCount(0);
    await formal.selectOption("D");
    await expect(week.getByLabel("全身循环开始时间")).toHaveValue("15:00");
    await expect(week.getByLabel("全身循环结束时间")).toHaveValue("18:00");
    await expect(week.getByLabel("午餐后散步结束时间")).toHaveValue("12:45");
    await expect(week.getByLabel("晚餐后散步开始时间")).toHaveValue("20:00");
    await expect(saturday).toContainText("徒手有氧");
    await undo.click();
    await expect(formal).toHaveValue("unknown");
    await formal.selectOption("D");
    await page.getByRole("button", { name: "档案", exact: true }).click();
    const gear = page.getByRole("group", { name: "能用的器材" });
    await gear.getByRole("button", { name: /没有适用的桌子或门框/ }).click();
    await gear.getByRole("button", { name: /门框划船.*能导出/ }).click();
    await page.getByRole("button", { name: "保存设置", exact: true }).click();
    await expect.poll(async () => (await current()).choices).toEqual(["door-row"]);
    // 同成品只更新了器材设置，重读仍保留重选过的课。
    await draft.getByRole("button", { name: "刷新", exact: true }).click();
    await saturday.click();
    await expect(formal).toHaveValue("D");
    await week.getByRole("button", { name: "按日发布" }).click();
    const confirm = week.getByRole("button", { name: "确认发布" });
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(draft.getByText(/已发布日期安排/)).toBeVisible();
    const published = (await api(page, "/api/profiles/" + pid + "/schedule")).calendar.published;
    expect(published.map((row: Obj) => row.day ?? row.relaxId)).toEqual(["lunch", "D", "walk"]);
    await draft.close();
  } finally { await srv.close(); }
});

test("成年交接双方分别操作，空账号能接收，换版前本人可以撤回", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await page.goto(srv.baseUrl);
    await page.locator('input[name="setupCode"]').fill(srv.setupCode);
    await page.locator('input[name="password"]').fill(PASS);
    await page.locator('input[name="confirmPassword"]').fill(PASS);
    await page.getByRole("button", { name: "创建管理员并进入" }).click();
    await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
    for (const username of ["guardian", "adult"]) await api(page, "/api/admin/users", { username, password: PASS, role: "member" });
    const login = async (username: string, password = PASS) => {
      await api(page, "/api/auth/login", { username, password, kind: "web" });
      await page.reload();
    };
    const when = (i: number) => new Date(Date.UTC(2026, 7, 4 + i)).toISOString().slice(0, 10);
    srv.setNow(new Date(when(0) + "T03:00Z"));
    await login("guardian");
    const product = "13-17岁-纯徒手版";
    const f = await api(page, "/api/intake/form", { stage: "高中", venue: "bw", product });
    const profile = {
      schema: PROFILE_FORMAT, code: "毕业甲", age: "a13", stage: "高中", school: { stage: "高中", entry: 2023 }, venue: "bw", product,
      timezone: "Asia/Shanghai", startDate: when(0), segments: [{ n: 1, week: 1, start: when(0), type: "标准", product }],
      screening: { date: when(0), answers: f.form.screening.items.map((item: string) => ({ item, answer: "否" })), doctorCleared: false }, progress: {}, progressLog: []
    };
    const { id } = await createByApi(page, api, "/api/profiles", { profile, initialAssessment: { schema: ASSESS_FORMAT, date: when(0), kind: "入门", base: 2, tests: [] } });
    for (let week = 1; week <= 4; week++) {
      srv.setNow(new Date(when(week * 7) + "T03:00Z"));
      await login("guardian");
      if (week < 4) await review(page, id, week, "advance", { trainings: 3 });
    }
    const section = page.locator("details").filter({ has: page.getByText("成年交接", { exact: true }) });
    const open = async (name: string) => {
      await page.getByRole("button", { name: "家庭与档案", exact: true }).click();
      if (name === "本人接收档案") await page.getByRole("button", { name: "退出建档" }).click();
      await section.locator("summary").click();
      await section.getByRole("button", { name }).click();
      await section.getByLabel("档案代号", { exact: true }).fill("毕业甲");
      for (const check of await section.getByRole("checkbox").all()) await check.check();
    };
    await open("发起或取消交接");
    await section.getByLabel("接收人的普通账号").fill("adult");
    await section.getByRole("button", { name: "生成交接编号" }).click();
    const invitation = await section.locator("strong").innerText();
    await login("adult");
    await open("本人接收档案");
    await section.getByLabel("当面取得的交接编号").fill(invitation);
    const password = "NewPrivatePass123!";
    await section.getByLabel(/本人单独设置新密码/).fill(password);
    await section.getByRole("button", { name: "确认接收并退出登录" }).click();
    await expect(page.locator('input[name="username"]')).toBeVisible();
    await login("adult", password);
    await page.getByRole("button", { name: "家庭与档案", exact: true }).click();
    await expect(page.getByRole("button", { name: "去换版" })).toBeVisible();
    await page.getByRole("button", { name: "撤回并删除…" }).click();
    await expect(page.locator("#wd-code")).toBeVisible();
  } finally { await srv.close(); }
});

// 只用接口铺到起始第 2 周。本人从复盘到新段第 1 周的日历发布均走页面。
const click = (page: Page, name: string) => page.getByRole("button", { name, exact:true }).click();

for (const concurrent of [false, true]) {
  test("开段请求未送达，重读不重发" + (concurrent ? "，另一页已选不同方向" : "，原段不变"), async ({ page }) => {
    const srv = await startLiveTestServer();
    try {
      await page.setViewportSize({ width: 360, height: 800 });
      const path = "/api/profiles/" + await homeThroughEnd(page, srv);
      const before = await api(page, path);
      await page.reload();
      await page.getByRole("button", { name: /^评估与?复盘$/ }).click();
      const options = page.getByRole("group", { name: "开法" });
      await options.getByRole("button", { name: /进稳定期/ }).click();
      let attempts = 0;
      await page.route("**" + path + "/next-segment", async route => {
        if (route.request().method() !== "POST") return route.continue();
        attempts++;
        // 不调用 route.fetch，原请求根本没有抵达服务端。
        return route.abort();
      });
      const open = "照规则核对后开第 2 段";
      await click(page, open);
      const pending = page.locator(".ns-uncertain");
      await expect(pending).toContainText("还没查到新段");
      await expect(page.getByRole("tab", { name: "评估", exact: true })).toBeDisabled();
      expect((await api(page, path)).version).toBe(before.version);

      if (concurrent) {
        const other = await page.context().newPage();
        try {
          await other.goto(srv.baseUrl);
          await other.getByRole("button", { name: /^评估与?复盘$/ }).click();
          await other.getByRole("group", { name: "开法" }).getByRole("button", { name: /再开一段标准段/ }).click();
          await other.getByRole("group", { name: "这一段第 1 周要不要培训期" }).getByRole("button", { name: /要培训期/ }).click();
          await click(other, open);
          await expect(other.locator(".ns-done")).toContainText("第 1 周是培训期");
        } finally { await other.close(); }
      }

      await pending.getByRole("button", { name: "核对保存结果" }).click();
      if (concurrent) {
        await expect(pending).toContainText("无法确认是这次操作");
        await pending.getByRole("button", { name: "查看当前段，不重新提交" }).click();
        await expect(page.getByText(/当前是第 2 段第 1 周.*18-39岁-居家版。未重复提交/)).toBeVisible();
      } else {
        await expect(page.locator(".ns-card")).toContainText("未见新段");
        await expect(options.locator('[aria-pressed="true"]')).toHaveCount(0);
        await expect(page.getByRole("button", { name: "先选一种开法" })).toBeDisabled();
      }
      await expect(page.getByRole("tab", { name: "评估", exact: true })).toBeEnabled();
      await expect(page.locator(".ns-done")).toHaveCount(0);
      const after = await api(page, path);
      expect(after.version).toBe(before.version + Number(concurrent));
      expect(after.profile.segments).toHaveLength(before.profile.segments.length + Number(concurrent));
      expect(after.profile.segments.at(-1)).toMatchObject(concurrent ?
        { n: 2, week: 1, start: day(28), training: true, product: "18-39岁-居家版" } :
        { n: 1, week: 4, start: day(21) });
      expect(attempts).toBe(1);
    } finally { await srv.close(); }
  });
}

for (const mode of ["成功","回执丢失","回执和重读丢失","未送达","跨日拒绝","他端先撤回"] as const) {
  test("撤回开段只按最新段定位 · " + mode, async ({page}) => {
    const srv = await startLiveTestServer();
    try {
      await page.setViewportSize({ width: 360, height: 800 });
      const path = "/api/profiles/" + await homeThroughEnd(page, srv);
      if (mode === "跨日拒绝") await at(page, srv, day(28) + "T15:59:00Z");
      await page.reload();
      await page.getByRole("button", { name: /^评估与?复盘$/ }).click();
      const card = page.locator(".ns-card");
      const tomorrow = card.getByRole("button", {name:/明天/});
      if (mode === "成功") {
        // 选了培训期后再改日期，重新算候选期间仍停在日期附近。
        await card.getByRole("button", {name:/再开一段标准段/}).click();
        await card.getByRole("group", {name:"这一段第 1 周要不要培训期"}).getByRole("button",{name:/要培训期/}).click();
        await tomorrow.evaluate(el => el.scrollIntoView({block:"center"}));
        const y = (await tomorrow.boundingBox())!.y;
        await tomorrow.click();
        await expect(tomorrow).toHaveAttribute("aria-pressed","true");
        await expect(tomorrow).toBeInViewport();
        expect(Math.abs((await tomorrow.boundingBox())!.y - y)).toBeLessThan(8);
      } else await tomorrow.click();
      await card.getByRole("button", {name:/进稳定期/}).click();
      await click(page,"照规则核对后开第 2 段");
      const undo = page.getByRole("button", {name:"撤回这次开段"});
      await expect(undo).toBeEnabled();
      const segment = path + "/next-segment";
      const before = await api(page, segment);
      expect(before.current.last.start).toBe(day(29));
      await expect(page.getByRole("button", { name: "归档第 1 段" })).toHaveCount(0);
      await expect(page.getByText(/第 1 段先保留，.*新段开始后可归档/)).toBeVisible();
      if (mode === "跨日拒绝") srv.setNow(new Date(day(28) + "T16:01:00Z"));
      if (mode === "他端先撤回") await api(page, segment + "/undo", {expectedVersion:before.version});
      let attempts = 0;
      await page.route("**" + segment + "/undo", async route => {
        attempts++;
        if (mode === "未送达") return route.abort();
        if (mode.startsWith("回执")) {
          expect((await route.fetch()).status()).toBe(200);
          return route.abort();
        }
        return route.continue();
      });
      if (mode === "回执和重读丢失") await page.route("**" + segment, route => route.abort(), {times:1});
      await undo.click();
      if (mode === "回执和重读丢失" || mode === "未送达") {
        const pending = page.locator(".ns-uncertain");
        await expect(pending.getByRole("alert")).toContainText("先不要重复撤回或发课");
        await expect(page.locator(".ns-done")).toHaveCount(0);
        await expect(undo).toHaveCount(0);
        await expect(page.getByRole("button",{name:/去排课中心发/})).toHaveCount(0);
        await click(page,"核对撤回结果");
      }
      const retained = mode === "跨日拒绝" || mode === "未送达";
      if (retained) {
        await expect(page.getByText(/当前为第 2 段第 1 周/)).toContainText(mode === "未送达" ? "未查到撤回记录" : "不能撤回");
        await expect(undo).toHaveCount(mode === "未送达" ? 1 : 0);
      } else {
        await expect(card).toContainText("当前为第 1 段第 4 周");
        await expect(card).toContainText(mode === "他端先撤回" ? "本次撤回未执行" : "已撤回第 2 段");
        await expect(card.locator(".ns-opt[aria-pressed=true]")).toHaveCount(0);
        await expect(page.locator(".ns-done")).toHaveCount(0);
      }
      await expect(page.getByText("第 2 段开好了")).toHaveCount(0);
      const after = await api(page, segment);
      expect(after.current.last.n).toBe(retained ? 2 : 1);
      expect(after.version).toBe(before.version + Number(!retained));
      expect(attempts).toBe(1);
    } finally { await srv.close(); }
  });
}

async function reviewInBrowser(page: Page, w: number) {
  await page.getByRole("button",{name:/^评估与?复盘$/}).click();
  await expect(page.getByLabel("核对哪一周")).toHaveValue(day((w-1)*7));
  await page.locator("summary").filter({ hasText:"看记录或补充实际次数" }).click();
  await page.locator("#rv-tr").fill("4");
  await page.getByRole("group",{name:"有没有疼痛、头晕、胸闷"}).getByRole("button",{name:"没有"}).click();
  for(const habit of ["散步","冥想"])
    await page.getByRole("spinbutton",{name:new RegExp(habit+"：这一周达标几天")}).fill("5");
  const cardio = page.getByRole("group", {name:/这一周的稳态有氧/});
  if (w === 2) await cardio.getByRole("button", {name:"否"}).click();
  else await expect(cardio).toHaveCount(0);
  const choices = page.getByRole("group",{name:w===4 ? "本周保存后做什么" : "下一周怎么走"});
  if (w===4) await expect(choices.getByRole("button", { name:/只保存本周/ })).toBeEnabled();
  await choices.getByRole("button",{
    name:w===4 ? /保存并做段末评估/ : new RegExp("进入第 "+(w+1)+" 周")
  }).click();
  await click(page, w===4 ? "保存并做段末评估" : "保存并进入第 "+(w+1)+" 周");
  if (w<4) await expect(page.locator(".review-receipt")).toContainText("进入第 "+(w+1)+" 周");
}

for (const older of [false,true]) for (const home of [true,false]) for (const stable of [true,false]) {
  const age = older ? "40-64" : "18-39";
  const product = age+"岁-"+(home?"居家版":"纯徒手版");
  test("连续办理 · "+product+(stable?" 转稳定":" 重开起始")+"并按日发布", async ({page}) => {
    const srv = await startLiveTestServer();
    try {
      await page.setViewportSize({width:360,height:800});
      await page.goto(srv.baseUrl);
      for (const [key,val] of [["setupCode",srv.setupCode!],["password",PASS],["confirmPassword",PASS]])
        await page.locator('input[name="'+key+'"]').fill(val);
      await click(page,"创建管理员并进入");
      await expect(page.getByRole("heading",{name:"尚未建立或选择档案"})).toBeVisible();
      const input=await intakeInput(page,{stage:older?"40–64 岁":"18–39 岁",venue:home?"home":"bw",product,conditions:{高血压:false}},
        {code:"青禾",birth:older?"1980-05":"1995-05",body:"不记",choices:[home?"table-row":"no-row-support"]});
      const {id}=await createByApi(page,api,"/api/profiles/from-intake",{
        input,initialAssessment:{schema:ASSESS_FORMAT,date:day(0),kind:"入门",base:2,
          ...(older?{prereqs:{checkup:true,bpOk:true}}:{}),
          tests:[{id:"pushup-test",level:2,value:8},...home?[]:[{id:"wallsit-test",value:20}]]},
      });
      await at(page,srv,day(7)+"T02:00:00Z");
      await review(page,id,1,"advance",{trainings:4});
      for (const w of [2,3,4]) {
        await at(page,srv,day(7*w-1)+"T08:00:00Z");
        await page.reload();
        await reviewInBrowser(page,w);
      }
      await page.locator("#f-tests-pushup-test-level").selectOption("2");
      await page.locator("#f-tests-pushup-test-value").fill("8");
      if(home) await click(page,"稳态分钟");
      await page.locator(home?"#f-tests-bike-test-value":"#f-tests-wallsit-test-value").fill("20");
      await click(page,"保存段末评估");
      await expect(page.getByRole("heading",{name:"段末评估已保存"})).toBeVisible();
      await click(page,"查看下一段安排");
      const card=page.locator("section.ns-card");
      const options=card.getByRole("group",{name:"开法"});
      await expect(options.locator('[aria-pressed="true"]')).toHaveCount(0);
      await options.getByRole("button",{name:stable?/进稳定期/:/再开一段标准段/}).click();
      await expect(options).toContainText("本周期目标 · 保持");
      if(stable) await expect(card.getByRole("group",{name:/要不要培训/})).toHaveCount(0);
      else await card.getByRole("group",{name:/要不要培训/}).getByRole("button",{name:"要培训期"}).click();
      await expect(card.getByRole("group",{name:"开始日期"}).locator("button")).toHaveCount(1);
      let opened=0;
      await page.route("**/profiles/"+id+"/next-segment",async route=>{
        if (route.request().method()!=="POST") return route.continue();
        opened++;
        if(!stable) return route.continue();
        const res = await route.fetch();
        expect(res.status()).toBe(201);
        await route.abort();
      });
      await click(page,"照规则核对后开第 2 段");
      await expect(page.locator(".ns-done")).toContainText(stable?"稳定期":"第 1 周是培训期");
      if (stable) await expect(page.locator(".ns-done")).toContainText("本周期目标 · 保持");
      await click(page,"去排课中心发第 1 周的课");
      const suggest = page.getByRole("region",{name:"安排下一练"});
      await expect(suggest).toContainText(day(28));
      await click(page,"将建议加入预览");
      await page.getByLabel("腿臀训练开始时间").fill("15:00");
      await page.getByLabel("腿臀训练结束时间").fill("18:00");
      await page.getByRole("checkbox",{name:"午餐后散步"}).check();
      await page.getByLabel("午餐后散步开始时间").fill("12:30");
      await page.getByLabel("午餐后散步结束时间").fill("12:45");
      await click(page,"按日发布");
      await page.getByRole("region",{name:"核对调整"}).getByRole("button",{name:/确认发布/}).click();
      await expect(page.getByText(/首项 · .*午餐后散步/)).toBeVisible();
      await expect(page.getByText(/第一节正式课 · .*腿臀训练/)).toBeVisible();
      const read=await api(page,"/api/profiles/"+id+"/schedule");
      expect(read.currentSegment).toMatchObject({n:2,week:1,phase:stable?"稳定":"起始",product:product+(stable?"（稳定期）":"")});
      expect(read.calendar.published.map((r:Obj)=>r.kind).sort()).toEqual(["formal","recovery"]);
      expect(!!read.activeCourses.find((c:Obj)=>!c.variant).envelope.course.coaching?.training).toBe(!stable);
      expect(opened).toBe(1);
    } finally {await srv.close();}
  });
}
