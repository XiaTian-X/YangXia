// 真服务端和一次性合成档案。档案时间由服务端测试时钟控制，不修改浏览器或系统日期。
import { expect, test, type Page } from "@playwright/test";
import { ASSESS_FORMAT, DAY_FORMAT, DECLARATION, buildReviewRecord, buildSession, type ReviewForm } from "@yangxia/course-core";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createByApi, readNotice } from "./wizard.ts";
import type { ScheduleResponse } from "../src/types.ts";

type Server = Awaited<ReturnType<typeof startLiveTestServer>>;
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const calendar = (page: Page) => page.getByRole("region", { name: "按日期安排课程" });
const date = (page: Page, day: string) => calendar(page).getByRole("button", { name: new RegExp("^" + day + " ") });
const time = (page: Page, label: string) => calendar(page).getByLabel(label, { exact: true });
const formal = (page: Page) => calendar(page).getByRole("combobox", { name: "正式课", exact: true });
const more = (page: Page) => calendar(page).getByText("更多操作 · 批量添加或留空").click();
const refresh = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("online")));
async function reserve(page: Page, name: string, start: string, end: string) {
  await time(page, name + "开始时间").fill(start);
  await time(page, name + "结束时间").fill(end);
}
async function init(page: Page, srv: Server) {
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill("AdminPass123!");
  await page.locator('input[name="confirmPassword"]').fill("AdminPass123!");
  await button(page, "创建管理员并进入").click();
  await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
}
async function setup(page: Page, srv: Server) {
  await init(page, srv);
  const answers = { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
  const intake = await api(page, "/api/intake/form", answers);
  const screening = Object.fromEntries((intake.form.screening.items as string[]).map(key => [key, "否"]));
  const created = await createByApi(page, api, "/api/profiles/from-intake", {
    input: { answers: { ...answers, screening, conditions: { 高血压: false } }, startDate: "2026-11-02", timezone: "Asia/Shanghai",
      wake: "07:00", code: "周历甲", birth: "1995-05", body: "不记", choices: ["table-row"] },
    initialAssessment: { schema: "yangxia.assessment" + "/1", date: "2026-11-02", kind: "入门", base: 0,
      tests: [{ id: "pushup-test", level: 2, value: 8 }] },
  });
  return "/api/profiles/" + created.id;
}

test("服务端开窗自动刷新，跨日撤销旧预览，保留仍可编辑的原日期", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await page.setViewportSize({ width: 320, height: 800 });
    const path = await setup(page, srv);
    // 服务端给出约两秒的刷新倒计时。进入页面后拨到开窗点，不手动触发刷新。
    srv.setNow(new Date("2026-11-07T09:59:58Z"));
    await page.reload();
    await expect(date(page, "2026-11-07")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".week-cell")).toHaveCount(2);
    srv.setNow(new Date("2026-11-07T10:00:00Z"));
    await expect(page.locator(".week-cell")).toHaveCount(9);
    await date(page, "2026-11-09").click();
    await expect(button(page, "按日发布")).toBeDisabled();
    await button(page, "当天留空").click();
    await expect(calendar(page)).toContainText("当天留空可先存草稿");
    await expect(button(page, "发布下周安排")).toBeDisabled();
    await expect(button(page, "按日发布")).toBeDisabled();
    await expect(button(page, "保存下周草稿")).toBeEnabled();
    expect((await api<ScheduleResponse>(page, path + "/schedule")).calendar?.managed).toBe(false);
    await formal(page).selectOption("A");
    await expect(calendar(page)).toContainText("这一天所在的训练周尚未放行。可先存草稿");
    await reserve(page, "腿臀训练", "15:00", "16:45");
    await expect(button(page, "发布下周安排")).toBeDisabled();
    await expect(button(page, "按日发布")).toBeDisabled();
    await expect(button(page, "确认发布")).toHaveCount(0);
    await expect(page.getByText(/11\/09 尚未放行/)).toBeVisible();
    await button(page, "保存下周草稿").click();
    await expect(button(page, "确认保存草稿")).toBeEnabled();
    srv.setNow(new Date("2026-11-08T01:00:00Z"));
    await refresh(page);
    await expect(page.locator(".week-cell")).toHaveCount(8);
    await expect(button(page, "确认保存草稿")).toHaveCount(0);
    await date(page, "2026-11-09").click();
    await expect(time(page, "腿臀训练开始时间")).toHaveValue("15:00");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await button(page, "保存下周草稿").click();
    await button(page, "确认保存草稿").click();
    await expect(page.getByText("已保存草稿，未发布到手机。")).toBeVisible();
    srv.setNow(new Date("2026-11-08T16:00:00Z"));
    await page.reload();
    await expect(page.locator(".week-cell")).toHaveCount(7);
    await expect(date(page, "2026-11-09")).toHaveAttribute("aria-pressed", "true");
    await date(page, "2026-11-09").click();
    await expect(time(page, "腿臀训练开始时间")).toHaveValue("15:00");
    expect((await api<ScheduleResponse>(page, path + "/schedule")).calendar!.published).toEqual([]);
  } finally { await srv.close(); }
});

test("周日提前定下周重练，默认定位周一，前一天只存意向且不回头催复盘", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const path = await setup(page, srv);
    srv.setNow(new Date("2026-11-08T06:00:00Z"));
    await api(page, "/api/auth/login", {username:"admin",password:"AdminPass123!",kind:"web"});
    const {form,version} = await api(page, path + "/reviews/form", {symptoms:false});
    await api(page, path + "/reviews", {expectedVersion:version, startDate:form.start, week:1, next:"repeat",
      reviewJson:buildReviewRecord(form, {trainings:0,symptoms:false,"habits.散步":3,"habits.冥想":4}),
      reviewMd:DECLARATION+"\n\n本周未练"});
    await page.reload();
    await expect(date(page,"2026-11-09")).toHaveAttribute("aria-pressed","true");
    await button(page,"本周").click();
    await expect(calendar(page)).toContainText("可在「下周预排」选 11/09 提前安排");
    await expect(button(page,"查看复盘条件")).toHaveCount(0);
    await date(page,"2026-11-08").click();
    await expect(calendar(page)).toContainText("早于训练周起日");
    await expect(button(page,"按日发布")).toBeDisabled();
    await button(page,"下周预排").click();
    await expect(date(page,"2026-11-09")).toHaveAttribute("aria-pressed","true");
    await expect(page.getByText(/本训练周从 2026-11-09 开始/)).toBeVisible();
    await page.getByRole("button",{name:/发布第 1 周 腿臀训练课程/}).click();
    await expect(page.getByText(/已提前发布第 1 周.*2026-11-09 起回手机/)).toBeVisible();
  } finally { await srv.close(); }
});

test("首次发布留空提示核对日期，不声称撤回了原安排", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await setup(page, srv);
    await page.reload();
    await date(page, "2026-11-02").click();
    await button(page, "当天留空").click();
    await button(page, "按日发布").click();
    await button(page, "确认发布").click();
    const result = page.getByRole("status").filter({hasText:"本次仅发布留空"});
    await expect(result).toContainText("核对留空日期");
    await expect(result).not.toContainText("撤回");
  } finally { await srv.close(); }
});

test("缺训练周边界时，留空不承诺保存或撤回，保留锁定和已发布事实并指向真实入口", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await setup(page, srv);
    await page.route("**/schedule", async route => {
      const response = await route.fetch();
      const json = await response.json();
      delete json.calendar.weekEnd;
      json.calendar.locked = ["2026-11-03"];
      json.calendar.clearedDates = ["2026-11-04"];
      json.calendar.withdrawableDates = ["2026-11-05"];
      await route.fulfill({ response, json });
    });
    await page.reload();
    const preview = calendar(page).getByRole("region", { name: "手机跟练预览" });
    await date(page, "2026-11-02").click();
    await button(page, "当天留空").click();
    await expect(preview).toContainText("请先点周课表上方的“核对档案与成品”");
    await expect(calendar(page)).not.toContainText(/留空可先存草稿|仅存草稿|含未放行日期|尚未放行/);
    await date(page, "2026-11-03").click();
    await expect(preview).toContainText("当天已锁定");
    await date(page, "2026-11-04").click();
    await expect(preview).toContainText("当天已发布留空");
    await date(page, "2026-11-05").click();
    await button(page, "当天留空").click();
    await expect(preview).toContainText("暂时无法核对训练周");
    for (const label of ["按日发布", "保存本周草稿", "发布本周安排"]) await expect(button(page,label)).toBeDisabled();
    await expect(button(page, "暂停计划")).toBeEnabled();
    await expect(calendar(page)).toContainText("当前无法保存或发布");
    await expect(calendar(page)).not.toContainText("离开前请先保存");
    await expect(calendar(page)).not.toContainText(/可留空撤回旧安排|发布留空后才撤回/);
    await button(page, "核对档案与成品").click();
    await expect(page.getByRole("heading", { name: "家庭与档案", exact: true })).toBeVisible();
  } finally { await srv.close(); }
});

test("同日正式课、午餐和晚餐后散步按预留时间排序，原子发布，暂停与恢复保留进度", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = await setup(page, srv);
    await page.reload();
    const read = () => api<ScheduleResponse>(page, path + "/schedule");
    await expect(page.locator(".week-cell")).toHaveCount(7);
    await date(page, "2026-11-02").click();
    await formal(page).selectOption("A");
    await calendar(page).getByRole("checkbox", { name: "晚餐后散步", exact: true }).check();
    await calendar(page).getByRole("checkbox", { name: "午餐后散步", exact: true }).check();
    await expect(calendar(page).getByRole("checkbox", { name: /正念/ })).toBeDisabled();
    await reserve(page, "晚餐后散步", "19:00", "19:30");
    await reserve(page, "午餐后散步", "12:30", "13:00");
    await reserve(page, "腿臀训练", "12:45", "15:00");
    await expect(calendar(page)).toContainText("时段不可重叠。到点不自动播放");
    await button(page, "保存本周草稿").click();
    await expect(button(page, "确认保存草稿")).toBeDisabled();
    await expect(page.getByRole("region", { name: "核对调整" })).toContainText("重叠");
    await time(page, "腿臀训练开始时间").fill("13:00");
    await expect(button(page, "确认保存草稿")).toHaveCount(0);
    await date(page, "2026-11-03").click();
    await formal(page).selectOption("B");
    await reserve(page, "胸肩与核心", "16:00", "18:00");
    await button(page, "保存本周草稿").click();
    await button(page, "确认保存草稿").click();
    await expect(page.getByText("已保存草稿，未发布到手机。")).toBeVisible();
    const draft = (await read()).calendar!;
    expect(draft.drafts.map(d => d.start)).toEqual(["12:30", "13:00", "19:00", "16:00"]);
    expect(draft.published).toEqual([]);
    await date(page, "2026-11-02").click();
    await button(page, "按日发布").click();
    await expect(page.getByRole("region", { name: "核对调整" })).toContainText("不能再直接发布无日期的课程。请将手机端更新到支持周课表的版本");
    await button(page, "确认发布").click();
    await expect(page.getByText(/已发布日期安排/)).toBeVisible();
    const original = await read();
    expect(original.calendar!.published.map(e => e.kind)).toEqual(["recovery", "formal", "recovery"]);
    expect(original.calendar!.drafts.map(e => e.day)).toEqual(["B"]);
    await expect(page.getByRole("button", { name: /发布第 1 周 .*课程/ })).toHaveCount(0);
    await button(page, "暂停计划").click();
    await expect(page.getByRole("region", { name: "核对调整" })).toContainText("19:00–19:30");
    await expect(page.getByRole("region", { name: "核对调整" })).toContainText("保留进度、记录及安全限制");
    await expect(page.getByRole("region", { name: "核对调整" })).toContainText("离线的手机无法立即收到暂停通知");
    await button(page, "确认暂停").click();
    await expect(page.getByRole("heading", { name: "计划已暂停" })).toBeVisible();
    await expect(button(page, "发布本周安排")).toHaveCount(0);
    await expect(button(page, "生成 / 更新本周计划单")).toBeDisabled();
    await button(page, "评估与复盘").click();
    await expect(page.getByText("训练计划已暂停", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /推到第 2 周/ })).toHaveCount(0);
    await expect(page.getByLabel("这一周练了几次")).toHaveValue("0");
    await button(page, "到排课中心核对恢复条件").click();
    await button(page, "恢复计划").click();
    await button(page, "确认恢复").click();
    await expect(page.getByText(/已恢复计划/)).toBeVisible();
    const restored = await read();
    expect(restored.calendar!.paused).toBe(false);
    expect(restored.calendar!.published).toHaveLength(0);
    expect(restored.currentSegment).toEqual(original.currentSegment);
    await more(page);
    await button(page, "本周留空").click();
    await button(page, "应用到草稿").click();
    await expect(calendar(page)).toContainText("留空 7 天");
    await date(page, "2026-11-02").click();
    await formal(page).selectOption("A");
    await formal(page).selectOption("");
    await expect(calendar(page)).toContainText("留空 7 天");
    await expect(calendar(page)).toContainText("未安排 0 天");
    await button(page, "发布本周安排").click();
    await expect(button(page, "确认发布")).toBeDisabled();
    await expect(calendar(page)).toContainText("这些日期另有不同的草稿");
    await calendar(page).getByRole("checkbox", { name: /放弃以上旧草稿/ }).check();
    await button(page, "确认发布").click();
    await expect(page.getByText(/已发布日期安排/)).toBeVisible();
    expect((await read()).activeCourses).toHaveLength(0);
  } finally { await srv.close(); }
});

test("七天快排保留已选项目，整批预览后提交，回执缺失先回读，撤回只改选定日", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = await setup(page, srv);
    await page.reload();
    const read = () => api<ScheduleResponse>(page, path + "/schedule");
    await more(page);
    await button(page, "按模板填入正式课").click();
    await reserve(page, "统一", "16:00", "18:00");
    await button(page, "应用到草稿").click();
    const scheduled = await read();
    const count = scheduled.calendar!.suggestions.filter(s => s.kind === "formal").length;
    expect(count).toBeGreaterThan(0);
    await expect(calendar(page)).toContainText(`正式课 ${count} 节`);
    await date(page, "2026-11-02").click();
    await expect(calendar(page).getByText("按当天状态、场地和版本核对")).toBeVisible();
    await button(page, "练后整理").click();
    await expect(calendar(page)).toContainText("先保存完成量和不适");
    await calendar(page).getByLabel("批量选择恢复项目").selectOption("lunch");
    await button(page, "补到适用日期（7 天）").click();
    await reserve(page, "统一", "12:20", "12:40");
    await button(page, "应用到草稿").click();
    await expect(calendar(page)).toContainText("独立恢复 7 项");
    await expect(calendar(page)).toContainText(`正式课 ${count} 节`);
    await expect(calendar(page)).toContainText("留空 0 天");
    let submitted = 0;
    await page.route("**/calendar", async route => {
      submitted++;
      const res = await route.fetch();
      expect(await res.text()).toContain('"ok":true');
      await route.abort();
    }, { times: 1 });
    await button(page, "发布本周安排").click();
    await expect(page.getByRole("region", { name: "核对调整" })).toContainText("其他日期不变。任一项未通过，本次全部不发布");
    await button(page, "确认发布").click();
    await expect(page.getByText("尚未确认操作结果")).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "尚未确认操作结果" }))
      .toContainText("请勿重复提交。联网后点“重新读取并检查”，核对计划状态、草稿和已发布的日期");
    // 回执丢失后等待使用者主动重读，页面不会自动重发。
    await expect(button(page, "发布本周安排")).toBeDisabled({ timeout: 15000 });
    await button(page, "重新读取并检查").click();
    await date(page, "2026-11-02").click();
    await expect(calendar(page)).toContainText("已发布 · 12:20–12:40");
    await expect(button(page, "发布本周安排")).toBeDisabled();
    const published = (await read()).calendar!.published;
    expect(published).toHaveLength(7 + count);
    expect(submitted).toEqual(1);
    await date(page, "2026-11-08").click();
    await calendar(page).getByRole("region", { name: "当天时间线" }).getByRole("button", { name: "午餐后散步" }).click();
    await calendar(page).getByRole("button", { name: "完成记录", exact: true }).click();
    await expect(calendar(page)).toContainText("恢复课单独记录，不计正式训练次数，不重置中断。有不适先停下并记录。");
    await button(page, "当天留空").click();
    await expect(calendar(page)).toContainText("只存草稿不会撤回原安排。发布留空后才撤回");
    expect((await read()).calendar!.published).toEqual(published);
    await button(page, "按日发布").click();
    await expect(page.getByRole("region", { name: "核对调整" })).toContainText("撤回原安排及同批版本");
    await button(page, "确认发布").click();
    await expect(page.getByText(/已发布日期安排/)).toBeVisible();
    expect((await read()).calendar!.published).toEqual(published.filter(e => e.date !== "2026-11-08"));
    const lunch = published.find(e => e.date === "2026-11-02" && e.relaxId === "lunch")!;
    srv.setNow(new Date("2026-11-02T05:00:00Z"));
    await api(page, "/api/mobile/day-events", {
      profileId: scheduled.profileId,
      event: { schema: DAY_FORMAT, id: "lunch", date: lunch.date, decision: "照常", recoveryAssignmentId: lunch.id,
        symptoms: { pain: false, dizzy: false, chest: false } },
    });
    await page.reload();
    await date(page, "2026-11-02").click();
    await expect(calendar(page)).toContainText("午餐后散步已记录");
    await expect(calendar(page)).toContainText("这一天已锁定");
    await expect(formal(page)).toBeDisabled();
    await expect(button(page, "按日发布")).toBeDisabled();
    await expect(time(page, "腿臀训练开始时间")).toHaveValue("16:00");
    await date(page, "2026-11-03").click();
    await expect(formal(page)).toBeEnabled();
  } finally { await srv.close(); }
});

for (const paused of [false, true]) test(`跨周恢复不预选进度，迟到不适只撤回未练安排，保留前七天原复盘（再次暂停 ${paused}）`, async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = await setup(page, srv);
    const profile = await api<ScheduleResponse>(page, path + "/schedule");
    srv.setNow(new Date("2026-11-07T03:00:00Z"));
    await api(page, path + "/calendar", {
      action: "pause", date: "2026-11-07", expectedVersion: profile.version, templateHash: profile.templateHash,
    });
    srv.setNow(new Date("2026-11-08T03:00:00Z"));
    const startDate = "2026-11-02";
    await api(page, path + "/assessments", { record: {
      schema: ASSESS_FORMAT, date: "2026-11-08", start: startDate, kind: "培训", segment: 1,
      tests: ["covered", "breath", "form", "force"].map(id => ({ id, value: 1 })),
    } });
    const { form } = await api<{form: ReviewForm}>(page, path + "/reviews/form", { symptoms: false });
    const habits = Object.fromEntries(form.sections.flatMap(s => s.fields).filter(f => f.key.startsWith("habits.")).map(f => [f.key, 1]));
    const reviewJson = buildReviewRecord(form, { ...habits, trainings: 2, symptoms: false });
    // 更正历史记录时保留旧标题、声明原文和空行。不能按新稿重排。
    const reviewMd = "# 原周复盘\n\n" + DECLARATION + "\n\n按原周记录";
    await api(page, path + "/reviews", { startDate, week: 1, reviewJson, reviewMd });
    srv.setNow(new Date("2026-11-12T03:00:00Z"));
    await api(page, "/api/auth/login", { username: "admin", password: "AdminPass123!", kind: "web" });
    await page.reload();
    await button(page, "恢复计划").click();
    await expect(button(page, "确认恢复")).toBeDisabled();
    await page.getByRole("radio", { name: /推到第 2 周/ }).check();
    await button(page, "确认恢复").click();
    await expect(page.getByText(/已恢复计划/)).toBeVisible();
    if (paused) {
      await button(page, "暂停计划").click();
      await button(page, "确认暂停").click();
      await expect(page.getByRole("heading", {name:"计划已暂停"})).toBeVisible();
    }
    await api(page, "/api/mobile/day-events", {
      profileId: profile.profileId, offline: true,
      event: { schema: DAY_FORMAT, id: "pause-late", date: "2026-11-09", decision: "今天不练",
        symptoms: { pain: true, dizzy: false, chest: false } },
    });
    await page.reload();
    await button(page, "评估与复盘").click();
    await page.getByLabel("核对哪一周").selectOption(startDate);
    await expect(page.getByText("暂停跨周后另有记录", { exact: true })).toBeVisible();
    await expect(page.getByLabel("这一周练了几次")).toHaveValue("2");
    await expect(page.locator("#rv-md")).toHaveValue(reviewMd);
    const repeat = page.getByRole("checkbox", { name: /后续尚未开练/ });
    await expect(repeat).not.toBeChecked();
    await repeat.check();
    await button(page, "预览更正").click();
    await button(page, "确认更正并保存").click();
    await expect(page.getByText(/已保存更正并撤回未练的安排/)).toBeVisible();
    const original = await api(page, path + "/reviews/form", { startDate });
    expect(original.saved.record).toMatchObject({ trainings: 2, symptoms: false });
    expect(original.saved.md).toBe(reviewMd);
    expect(original.calendar.paused).toBe(paused);
    expect(original.weeks.map((w: { week: number }) => w.week)).toEqual([1, 1]);
  } finally { await srv.close(); }
});

test("提前练的补传保留原记录，核对页不能勾选计入，也不要求确认当天没练", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    await setup(page, srv);
    await page.route("**/day-overview", async route => {
      const r = await route.fetch();
      await route.fulfill({response:r, json:{...await r.json(), conflicts:[{
        key:"early", date:"2026-11-02", options:[{id:"a", name:"腿臀训练", part:1, group:"g", availableFrom:"2026-11-03"}],
      }, {
        key:"awaiting", date:"2026-11-01", availableFrom:"2026-11-02", options:[],
      }]}});
    });
    await page.reload();
    const panel = page.locator("#day-conflict-2026-11-02");
    await expect(panel).toContainText("训练周从 2026-11-03 开始");
    await expect(panel.getByRole("checkbox")).toBeDisabled();
    await expect(panel.getByRole("button", {name:/均不计训练/})).toBeEnabled();
    await expect(panel).not.toContainText("当天没有实际训练");
    const waiting = page.locator("#day-conflict-2026-11-01");
    await expect(waiting).toContainText("尚未收到练习总结");
    await expect(waiting.getByRole("checkbox")).toHaveCount(0);
    await expect(waiting.getByRole("button", {name:/均不计训练/})).toBeEnabled();
  } finally {await srv.close();}
});

test("开练回执后未播放，先同步核实未练再恢复，保留回执且不补造训练", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = await setup(page, srv);
    const { profileId } = await api<ScheduleResponse>(page, path + "/schedule");
    const item = await api(page, path + "/courses/publish", { week: 1, day: "A" });
    await api(page, "/api/mobile/day-events", {
      profileId, event: {
        schema: DAY_FORMAT, id: "unplayed", date: "2026-11-02", decision: "照常",
        symptoms: { pain: false, dizzy: false, chest: false }, courseRecordId: item.id,
        batchId: item.batchId, half: false, variant: "", part: 1, parts: item.parts.length,
      },
    });
    srv.setNow(new Date("2026-11-03T03:00:00Z"));
    await page.reload();
    await button(page, "暂停计划").click();
    await button(page, "确认暂停").click();
    await expect(button(page, "恢复计划")).toBeDisabled();
    const day = page.locator("#day-conflict-2026-11-02");
    await expect(day).toContainText("尚未收到练习记录");
    await expect(day).toContainText("原手机查找这次练习记录");
    await expect(day).toContainText("到“今天”点“立即同步”");
    await expect(day).toContainText("原手机或记录丢失、无法核实时，请保持暂停，不要勾选“当天没有实际训练”");
    await expect(day.getByRole("checkbox")).not.toBeChecked();
    await calendar(page).getByRole("button", { name: "核对当天记录", exact: true }).click();
    await expect(page.locator("#day-overview")).toBeFocused();
    await expect(page.locator("#day-overview")).toBeInViewport();
    const confirm = button(page, "确认当天未练");
    await expect(confirm).toBeDisabled();
    await day.getByRole("checkbox", { name: /已同步所有设备并和本人核实/ }).check();
    await confirm.click();
    await expect(day).toHaveCount(0);
    await button(page, "恢复计划").click();
    await button(page, "确认恢复").click();
    await expect(page.getByText(/已恢复计划/)).toBeVisible();
    const restored = await api<ScheduleResponse>(page, path + "/schedule");
    expect(restored.calendar).toMatchObject({ paused: false, completed: 0, published: [] });
    expect(restored.recentSessions).toHaveLength(0);
    expect(restored.activeCourses).toHaveLength(0);
  } finally { await srv.close(); }
});

test("暂停后收紧条件，只列出超限动作，逐项减量后仍须恢复计划", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    srv.earlierStartingReps();
    const path = await setup(page, srv);
    const date = "2026-11-02";
    const patch = async (patch:object) => api(page, path, {
      expectedVersion:(await api(page,path)).version, patch,
    }, "PATCH");
    await patch({
      progress: { "wall-sit": {reps:46}, plank:{reps:31} },
      progressLog: [["wall-sit",46], ["plank",31]].map(([move,to])=>({move,field:"reps",rule:"建档",to,date})),
    });
    const before = await api(page,path + "/schedule");
    await api(page, path + "/calendar", {
      expectedVersion:before.version, date,templateHash:before.templateHash,action:"pause",
    });
    await patch({conditions:{}});
    await page.reload();
    await button(page,"评估与复盘").click();
    const progress = page.locator("section").filter({has:page.getByRole("heading",{name:"个人进度",exact:true})}).last();
    for (const remaining of [2,1]) {
      await expect(progress.getByRole("button",{name:"改",exact:true})).toHaveCount(remaining);
      await progress.getByRole("button",{name:"改",exact:true}).first().click();
      await expect(page.getByRole("group",{name:"照哪条规则改"}).getByRole("button")).toHaveCount(1);
      await progress.getByRole("button",{name:"减量",exact:true}).click();
      await page.locator("#pg-to").fill("30");
      await page.locator("#pg-date").fill(date);
      await button(page,"照规则核对后写入").click();
    }
    await expect(page.getByText(/计划仍暂停，请核对其余限制/)).toBeVisible();
    await expect(progress).toHaveCount(0);
    expect((await api(page,path+"/schedule")).calendar).toMatchObject({paused:true,resumeIssues:[]});
  } finally { await srv.close(); }
});

test("一次填写两种时段，整周核对后直接发布。正式课和独立恢复分开，手机也能改一天", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = await setup(page, srv);
    const read = async () => (await api<ScheduleResponse>(page, path + "/schedule")).calendar!;
    const { target, suggestions } = await read();
    const count = suggestions.filter(e => e.kind === "formal").length;
    expect(count).toBe(target);
    expect(count).toBeLessThan(7);
    await page.reload();
    const plan = button(page, "按建议安排");
    await expect(plan).toBeDisabled();
    await expect(calendar(page)).toContainText(`正式训练最多 ${target} 次`);
    const preview = calendar(page).getByRole("group", { name: "本周预览" });
    await expect(preview).toContainText("未安排 7 天");
    await expect(preview).toContainText("留空 0 天");
    await more(page);
    await button(page, "本周留空").click();
    await expect(calendar(page).getByText("未安排 → 留空", { exact: true })).toHaveCount(7);
    await calendar(page).getByRole("region", { name: "核对调整" }).getByRole("button", { name: "取消" }).click();
    await more(page);
    await expect(date(page, suggestions[0].date)).toHaveAccessibleName(/未安排.*建议/);
    await date(page, suggestions[0].date).click();
    await expect(calendar(page)).toContainText("这天还没安排");
    await expect(button(page, "按日发布")).toBeDisabled();
    const lunch = calendar(page).getByRole("checkbox", { name: "午餐后散步", exact: true });
    await lunch.check();
    await lunch.uncheck();
    await expect(preview).toContainText("未安排 7 天");
    await expect(button(page, "按日发布")).toBeDisabled();
    await formal(page).selectOption("A");
    await formal(page).selectOption("");
    await expect(preview).toContainText("未安排 7 天");
    await expect(button(page, "发布本周安排")).toBeDisabled();
    await button(page, "当天留空").click();
    await expect(preview).toContainText("留空 1 天");
    await lunch.check();
    await time(page, "午餐后散步开始时间").fill("12:15");
    await lunch.uncheck();
    await expect(preview).toContainText("留空 1 天");
    await expect(preview).toContainText("未安排 6 天");
    await button(page, "放弃当天修改").click();
    await button(page, "返回整周预览").click();
    await expect(preview).toContainText("未安排 7 天");
    await expect(calendar(page)).toContainText("请填写正式课的起止时间");
    const start = time(page, "正式课统一开始时间");
    const end = time(page, "正式课统一结束时间");
    const fill = calendar(page).getByRole("button", { name: /^填入结束时间/ });
    await start.fill("23:59");
    await expect(calendar(page)).toContainText("当天剩余时间不够");
    await expect(fill).toHaveCount(0);
    await start.fill("16:00");
    await expect(end).toHaveValue("");
    await expect(calendar(page)).toContainText("结束时间不含全身循环另做的有氧");
    await expect(fill).toContainText("另做项目另计");
    const { dayPreview } = await api<ScheduleResponse>(page, path + "/schedule");
    const budget = Math.max(...suggestions.filter(e => e.kind === "formal").map(e => dayPreview[e.day!]!.budgetMinutes!));
    const until = [16 + Math.floor(budget / 60), budget % 60].map(n => String(n).padStart(2, "0")).join(":");
    await fill.click();
    await expect(end).toHaveValue(until);
    await expect(plan).toBeEnabled();
    await start.fill("15:50");
    await expect(fill).toHaveCount(0);
    await expect(end).toHaveValue(until);
    await reserve(page, "正式课统一", "16:00", "16:01");
    await expect(calendar(page)).toContainText("正式课时段太短");
    await expect(plan).toBeDisabled();
    await time(page, "正式课统一结束时间").fill("18:00");
    await time(page, "其余日期的独立恢复活动").selectOption("lunch");
    await expect(plan).toBeDisabled();
    // 同一轮连续填入起止时刻，不能让第二次更新把尚未渲染的开始时间覆盖掉。
    await calendar(page).locator('input[aria-label^="独立恢复统一"]').evaluateAll(fields => {
      fields.forEach((field, i) => {
        (field as HTMLInputElement).value = i === 0 ? "12:15" : "12:45";
        field.dispatchEvent(new Event("change", { bubbles: true }));
      });
    });
    await expect(time(page, "独立恢复统一开始时间")).toHaveValue("12:15");
    await expect(plan).toBeEnabled();
    const shots = process.env.YANGXIA_E2E_SHOTS;
    for (const width of [1280, 820, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      const layout = await calendar(page).locator(".week-layout").evaluate(node =>
        [...node.children].map(e => e.getBoundingClientRect().top));
      if (width === 1280) expect(layout[0]).toEqual(layout[1]);
      if (width <= 390) expect(layout[1]).toBeGreaterThan(layout[0]);
      if (shots) await calendar(page).screenshot({ path: `${shots}/schedule-${width}.png` });
    }
    await plan.click();
    await expect(calendar(page)).toContainText(`正式课 ${count} 节`);
    await expect(calendar(page)).toContainText(`独立恢复 ${7 - count} 项`);
    await expect(calendar(page)).toContainText("留空 0 天");
    await expect(date(page, "2026-11-02")).toContainText("16:00–18:00");
    await expect(date(page, "2026-11-08")).toContainText("12:15–12:45");
    await date(page, "2026-11-02").click();
    await time(page, "腿臀训练开始时间").fill("15:45");
    expect(await read()).toMatchObject({ drafts: [], published: [] });
    await button(page, "发布本周安排").click();
    await expect(page.getByRole("region", { name: "核对调整" })).toContainText("15:45–18:00");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await button(page, "确认发布").click();
    await expect(page.getByText(/已发布日期安排/)).toBeVisible();
    const published = (await read()).published;
    expect(new Set(published.map(e => e.date)).size).toBe(7);
    expect(published.filter(e => e.kind === "formal").map(e => e.day)).toEqual(suggestions.map(e => e.day));
    expect(published[0].start).toBe("15:45");
    expect(published.filter(e => e.kind === "recovery")).toHaveLength(7 - count);
    for (const entry of published.filter(e => e.kind === "recovery"))
      expect(entry).toMatchObject({ relaxId: "lunch", start: "12:15", end: "12:45" });
  } finally { await srv.close(); }
});

test("已有活动缺时段时直达对应日期，工作日和周末可分别填入，缺时长不代填", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await setup(page, srv);
    await page.setViewportSize({ width: 320, height: 844 });
    await page.reload();
    await date(page, "2026-11-02").click();
    await calendar(page).getByRole("checkbox", { name: "午餐后散步", exact: true }).check();
    await button(page, "返回整周预览").click();
    await page.getByRole("checkbox", { name: /建议日已有日常活动时/ }).check();
    await page.getByText("调整建议日或周末时间").click();
    await page.getByRole("checkbox", { name: "周末用不同时间" }).check();
    const fill = calendar(page).getByRole("button", { name: /^填入结束时间/ });
    await time(page, "正式课统一开始时间").fill("15:00");
    await fill.click();
    await expect(calendar(page)).toContainText("请填写周末正式课");
    await time(page, "周末正式课开始时间").fill("16:00");
    await fill.click();
    await expect(button(page, "按建议安排")).toBeDisabled();
    await expect(calendar(page)).toContainText("请填写午餐后散步的起止时间");
    await page.setViewportSize({ width: 360, height: 720 });
    const open = button(page, "打开 11/02 当天时间线");
    await open.click();
    const start = time(page, "午餐后散步开始时间");
    await expect(start).toBeFocused();
    await expect(start).toBeInViewport({ ratio: 1 });
    await start.fill("12:30");
    await button(page, "返回整周设置，继续排课").click();
    await expect(page.locator("#week-settings")).toBeFocused();
    await open.click();
    const end = time(page, "午餐后散步结束时间");
    await expect(end).toBeFocused();
    await expect(end).toBeInViewport({ ratio: 1 });
    await end.fill("13:00");
    await button(page, "返回整周设置，继续排课").click();
    await expect(button(page, "按建议安排")).toBeEnabled();
    await button(page, "按建议安排").click();
    await expect(date(page, "2026-11-02")).toContainText("15:00–");
    await expect(date(page, "2026-11-07")).toContainText("16:00–");
    await page.route("**/schedule", async route => {
      const response = await route.fetch();
      const json = await response.json();
      delete json.dayPreview.A.budgetMinutes;
      await route.fulfill({ response, json });
    });
    await page.reload();
    await time(page, "正式课统一开始时间").fill("15:00");
    await expect(fill).toHaveCount(0);
    await expect(time(page, "正式课统一结束时间")).toHaveValue("");
  } finally { await srv.close(); }
});

test("周中保留已发布留空和手选训练日，先提示重复与间隔，不自动补额", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = await setup(page, srv);
    srv.setNow(new Date("2026-11-04T03:00:00Z"));
    await page.reload();
    await expect(page.locator(".week-cell")).toHaveCount(5);
    const read = async () => (await api<ScheduleResponse>(page, path + "/schedule")).calendar!;
    const { suggestions } = await read();
    const first = suggestions[0];
    expect(first.date).toBe("2026-11-05");
    expect(first.day).toBe("C");
    await date(page, "2026-11-08").click();
    await button(page, "当天留空").click();
    await button(page, "按日发布").click();
    await button(page, "确认发布").click();
    await expect(date(page, "2026-11-08")).toContainText("已发留空");
    await expect(calendar(page)).toContainText("留空 1 天");
    await expect(calendar(page)).toContainText("未安排 4 天");
    await date(page, "2026-11-08").click();
    await expect(calendar(page)).toContainText("当天已发布留空，不发课，也不提醒缺课。计划照常进行");
    await expect(button(page, "按日发布")).toBeDisabled();
    await calendar(page).getByRole("checkbox", { name: "午餐后散步", exact: true }).check();
    await reserve(page, "午餐后散步", "12:30", "13:00");
    await button(page, "按日发布").click();
    const confirm = calendar(page).getByRole("region", { name: "核对调整" });
    await expect(confirm).toContainText("留空 → 12:30–13:00 午餐后散步");
    await confirm.getByRole("button", { name: "取消" }).click();
    await button(page, "放弃当天修改").click();
    await date(page, "2026-11-04").click();
    await formal(page).selectOption(first.day!);
    await reserve(page, "背部与手臂", "14:10", "16:45");
    await expect(date(page, first.date)).toContainText(/已安排或已练过|需要间隔/);
    await date(page, first.date).click();
    await formal(page).selectOption(first.day!);
    await reserve(page, "背部与手臂", "15:00", "17:00");
    await expect(calendar(page).getByRole("alert")).toContainText(/已安排或已练过|需要间隔/);
    await expect(calendar(page).getByRole("alert")).not.toContainText("C 日");
    await expect(button(page, "发布本周安排")).toBeDisabled();
    await button(page, "放弃当天修改").click();
    if (await time(page, "正式课统一开始时间").isVisible()) await reserve(page, "正式课统一", "16:00", "18:00");
    await time(page, "其余日期的独立恢复活动").selectOption("lunch");
    await reserve(page, "独立恢复统一", "12:15", "12:45");
    await button(page, "按建议安排").click();
    await expect(date(page, first.date)).toContainText("午餐后散步");
    await expect(date(page, "2026-11-04")).toContainText("14:10–16:45");
    await expect(date(page, "2026-11-08")).toContainText("已发留空");
    await button(page, "发布本周安排").click();
    await button(page, "确认发布").click();
    await expect(page.getByText(/已发布日期安排/)).toBeVisible();
    const saved = await read();
    expect(saved.clearedDates).toContain("2026-11-08");
    expect(saved.published.filter(e => e.day === first.day)).toHaveLength(1);
    expect(saved.published.filter(e => e.date === "2026-11-08")).toHaveLength(0);
  } finally { await srv.close(); }
});

for (const correct of [false, true]) test(correct ? "末次培训恢复后原周更正为零练，可以核对并撤回未练的推周"
  : "末次培训后另有练习，复盘只填原周，恢复须明确选择并保留培训提示", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    await page.setViewportSize({ width: 375, height: 812 });
    const path = await setup(page, srv);
    const at = async (day: string) => {
      srv.setNow(new Date(day + "T05:00:00Z"));
      await api(page, "/api/auth/login", { username: "admin", password: "AdminPass123!", kind: "web" });
    };
    const review = async (startDate: string, repeat = false) => {
      const {form} = await api<{form: ReviewForm}>(page, path + "/reviews/form", { symptoms: false });
      const habits = Object.fromEntries(form.sections.flatMap(s => s.fields).filter(f => f.key.startsWith("habits.")).map(f => [f.key, 1]));
      const reviewJson = buildReviewRecord(form, { ...habits, trainings: 1, symptoms: false });
      await api(page, path + "/reviews", { startDate, week: 1, reviewJson, reviewMd: DECLARATION, next: repeat ? "repeat" : undefined });
    };
    await at("2026-11-08");
    await review("2026-11-02", true);
    await at("2026-11-15");
    await review("2026-11-09", true);
    const pause = async (date: string) => {
      const current = await api<ScheduleResponse>(page, path + "/schedule");
      await api(page, path + "/calendar", { action: "pause", date, confirmReplace: true,
        expectedVersion: current.version, templateHash: current.templateHash });
    };
    if (correct) {
      await at("2026-11-21");
      await pause("2026-11-21");
      await at("2026-11-22");
      await review("2026-11-16");
      await at("2026-11-24");
      const current = await api<ScheduleResponse>(page, path + "/schedule");
      await api(page, path + "/calendar", { action: "resume", date: "2026-11-24", next: "advance",
        expectedVersion: current.version, templateHash: current.templateHash });
      await page.reload();
      await button(page, "评估复盘").click();
      await page.getByLabel("核对哪一周").selectOption("2026-11-16");
      await page.getByLabel("这一周练了几次").fill("0");
      await button(page, "预览更正").click();
      await button(page, "确认更正并保存").click();
      await expect(page.getByText(/已保存原周零练记录/)).toBeVisible();
      const repeat = page.getByRole("checkbox", {name:/后续尚未开练/});
      await expect(repeat).not.toBeChecked();
      await repeat.check();
      await button(page, "预览更正").click();
      await button(page, "确认更正并保存").click();
      await expect(page.getByText(/已保存更正并撤回未练的安排/)).toBeVisible();
      const state = await api(page, path);
      expect(state.profile.segments.at(-1)).toMatchObject({ week: 1, start: "2026-11-24" });
      expect(state.hasConflict).toBe(false);
      return;
    }
    await at("2026-11-23");
    const row = await api(page, path + "/courses/publish", { day: "A", week: 1 });
    const profileId = path.split("/").at(-1);
    const symptoms = { pain: false, dizzy: false, chest: false };
    await api(page, "/api/mobile/day-events", { profileId, event: {
      schema: DAY_FORMAT, id: "training-gap", date: "2026-11-23", decision: "照常", symptoms, courseRecordId: row.id,
      batchId: row.batchId, variant: "", half: false, part: 1, parts: row.parts.length,
    } });
    const session = buildSession(row.envelope.course, { startedAt: new Date("2026-11-23T02:00:00Z"),
      endedAt: new Date("2026-11-23T02:30:00Z"), feeling: "正好", symptoms, setsDone: { 0: 1 } });
    await api(page, "/api/mobile/sessions", { profileId, session, courseRecordId: row.id, startEventId: "training-gap",
      courseSnapshotHash: row.snapshotHash, idempotencyKey: "training-gap" });
    await at("2026-11-24");
    await pause("2026-11-24");
    await review("2026-11-16");
    await page.reload();
    await button(page, "评估复盘").click();
    await page.getByLabel("核对哪一周").selectOption("2026-11-16");
    await expect(page.getByText(/核对之后的练习。确认后进入第 2 周/)).toBeVisible();
    await expect(page.getByLabel("这一周练了几次")).toHaveValue("1");
    await button(page, "到排课中心核对恢复条件").click();
    await button(page, "恢复计划").click();
    await expect(button(page, "确认恢复")).toBeDisabled();
    await page.getByRole("radio", { name: /核对间隔练习后进第 2 周，保留培训提示/ }).check();
    await button(page, "确认恢复").click();
    await expect(page.getByText(/已恢复计划/)).toBeVisible();
    expect((await api(page, path)).profile.segments.at(-1)).toMatchObject({ week: 2, start: "2026-11-24" });
  } finally { await srv.close(); }
});

for (const managed of [false, true]) test(`病后整周核对逐日定位受拒的半量选项，不代选或误改其他日期（已启用周历 ${managed}）`, async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = await setup(page, srv);
    const read = () => api<ScheduleResponse>(page, path + "/schedule");
    const { profileId } = await read();
    await api(page, "/api/mobile/day-events", { profileId, event: {
      schema: DAY_FORMAT, id: "ill", date: "2026-11-02", decision: "生病停练", recovery: "adult",
      symptoms: { pain: false, dizzy: false, chest: false },
    } });
    if (managed) {
      const { date, version, templateHash } = await read();
      await api(page, path + "/calendar", { action: "publish", date, templateHash, expectedVersion: version, entries: [{ date, kind: "empty" }] });
    }
    srv.setNow(new Date("2026-11-05T03:00:00Z"));
    await page.setViewportSize({ width: 375, height: 812 });
    await page.reload();
    expect((await read()).calendar?.managed).toBe(managed);
    if (managed) {
      await expect(page.getByText(/整周预览 → 点要调整的日期/)).toBeVisible();
      await button(page, "查看半量课选项").click();
      await expect(calendar(page).getByRole("group", { name: "本周预览" })).toBeFocused();
    }
    await reserve(page, "正式课统一", "15:00", "18:00");
    await button(page, "按建议安排").click();
    await date(page, "2026-11-07").click();
    await time(page, "全身循环开始时间").fill("15:10");
    await button(page, "返回整周预览").click();
    for (const [d, day, start] of [["2026-11-05", "C", "15:00"], ["2026-11-07", "D", "15:10"]]) {
      await button(page, "发布本周安排").click();
      const confirmation = calendar(page).getByRole("region", { name: "核对调整" });
      await expect(confirmation).toContainText(d + " 的发布条件未通过");
      await expect(confirmation).toContainText("病后首次练习");
      await expect(button(page, "确认发布")).toBeDisabled();
      await confirmation.getByRole("button", { name: /查看半量课选项/ }).click();
      await expect(date(page, d)).toHaveAttribute("aria-pressed", "true");
      const half = calendar(page).getByRole("checkbox", { name: /半量安排/ });
      await expect(half).toBeFocused();
      await expect(half).toBeInViewport({ ratio: 1 });
      await expect(half).not.toBeChecked();
      await expect(formal(page)).toHaveValue(day);
      await expect(time(page, (day === "C" ? "背部与手臂" : "全身循环") + "开始时间")).toHaveValue(start);
      if (!managed) await expect(page.locator(".publish-card #option-half")).not.toBeChecked();
      await half.check();
      await expect(date(page, d)).toContainText("半量");
    }
    expect((await read()).calendar?.published).toHaveLength(0);
    await button(page, "发布本周安排").click();
    await button(page, "确认发布").click();
    await expect(page.getByText(/已发布日期安排/)).toBeVisible();
    expect((await read()).calendar?.published).toMatchObject([
      { date: "2026-11-05", day: "C", start: "15:00", half: true },
      { date: "2026-11-07", day: "D", start: "15:10", half: true },
    ]);
  } finally { await srv.close(); }
});

test("未放行日期可撤回旧模板的已发布活动，不能连带发布新的空白日", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const path = await setup(page, srv);
    const original = "2026-11-09";
    srv.setNow(new Date("2026-11-07T10:00:00Z"));
    srv.staleActivity(path.split("/").at(-1)!, original);
    await page.reload();
    await date(page, original).click();
    await expect(button(page, "按日发布")).toBeDisabled();
    await expect(calendar(page)).toContainText("可留空撤回旧安排");
    await button(page, "当天留空").click();
    await expect(calendar(page)).toContainText("只存草稿不会撤回原安排。发布留空后才撤回");
    await expect(button(page, "发布下周安排")).toBeEnabled();
    await date(page, "2026-11-10").click();
    await button(page, "当天留空").click();
    await expect(button(page, "发布下周安排")).toBeDisabled();
    await expect(button(page, "按日发布")).toBeDisabled();
    await date(page, original).click();
    await button(page, "按日发布").click();
    await expect(calendar(page).getByRole("region", { name: "核对调整" })).toContainText("撤回原安排及同批版本");
    await button(page, "确认发布").click();
    await expect(page.getByText(/已发布日期安排/)).toBeVisible();
    const { calendar: saved } = await api<ScheduleResponse>(page, path + "/schedule");
    expect(saved?.clearedDates).toEqual([original]);
    expect(saved?.withdrawableDates).toEqual([]);
    await date(page, original).click();
    await expect(button(page, "按日发布")).toBeDisabled();
  } finally { await srv.close(); }
});

test("改日期入口先核对原账号与档案，既不自动选档也不在地址里传身份",async({page})=>{
  const srv = await startLiveTestServer();
  try {
    srv.setNow(new Date("2026-11-02T06:00:00Z"));
    await setup(page,srv);
    await page.goto(srv.baseUrl+"/#/reschedule");
    await expect(page.getByRole("heading",{name:"先核对网页账号"})).toBeVisible();
    await expect(calendar(page)).toHaveCount(0);
    await button(page,"用此账号继续").click();
    await expect(page.getByRole("heading",{name:"选择要核对的原档案"})).toBeVisible();
    await page.getByRole("button",{name:/周历甲/}).click();
    await expect(calendar(page)).toBeVisible();
    expect(new URL(page.url()).hash).toBe("");
    expect(new URL(page.url()).search).toBe("");
  }finally{await srv.close()}
});

for (const lost of [false, true]) test("旧青少年模板撤回已失效的 A 日时保留同日的 B 日草稿" + (lost ? "，丢失回执后只读核对" : ""), async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    const answers = { stage: "初中", product: "13-17岁-纯徒手版" };
    const { form } = await api(page, "/api/intake/form", answers);
    const screening = Object.fromEntries(form.screening.items.map((item: string) => [item, "否"]));
    const { id } = await createByApi(page, api, "/api/profiles/from-intake", {
      isManaged: true, input: {
        code: "周历少年", school: { stage: "初中", entry: 2025 }, choices: ["door-row"],
        timezone: "Asia/Shanghai", startDate: "2026-11-02", wake: "07:00",
        answers: { ...answers, screening, conditions: { 家长在旁边: false, 没地方跳: true } },
      }, initialAssessment: { schema: ASSESS_FORMAT, date: "2026-11-02", kind: "入门", base: 0, tests: [] },
    });
    await page.reload();
    await button(page, "家庭与档案").click();
    for (const kind of ["健康信息", "风险告知"]) {
      const row = page.locator(`[data-consent="${kind}-本人-训练"]`);
      await row.getByRole("button", { name: "本人在场，一起看" }).click();
      await readNotice(page, kind === "健康信息" ? /健康信息告知全文/ : /安全须知全文/);
      await page.getByRole("dialog").getByRole("button", { name: "确认", exact: true }).click();
      await expect(row).toContainText("网页当面确认");
    }
    const read = () => api<ScheduleResponse>(page, "/api/profiles/" + id + "/schedule");
    const entry = { date: "2026-11-03", kind: "formal", day: "A", start: "15:00", end: "18:00" };
    const draft = { ...entry, day: "B", start: "14:00" };
    for (const action of ["publish", "save"]) {
      const { templateHash, date, version } = await read();
      await api(page, "/api/profiles/" + id + "/calendar", {
        action, expectedVersion: version, templateHash, date, entries: [action === "publish" ? entry : draft],
      });
    }
    const confirmation = calendar(page).getByRole("region", { name: "核对调整" });
    if (!lost) {
      // 同一份发布和草稿在正常模板下按整天替换，先核对提示，不实际清除。
      await page.reload();
      await date(page, entry.date).click();
      await button(page, "当天留空").click();
      await button(page, "按日发布").click();
      await expect(confirmation).toContainText("发布留空会替换整天的安排，如有同日草稿，也会一并清除。");
      await expect(confirmation).not.toContainText("保留草稿");
      await confirmation.getByRole("button", { name: "取消" }).click();
      await button(page, "放弃当天修改").click();
    }
    srv.earlierTeenReadiness();
    if (!lost) {
      // 仅模拟已锁定的查询结果。下一次重读同一日期时验证可撤回状态。
      await page.route("**/schedule", async route => {
        const response = await route.fetch();
        const body = await response.json();
        body.calendar.locked = [entry.date];
        await route.fulfill({ response, json: body });
      }, { times: 1 });
      await page.reload();
      await expect(button(page, "撤回 11/03 的安排")).toBeDisabled();
      await expect(calendar(page)).toContainText("当天已有记录，已锁定，无法撤回。请用原手机联网同步后核对。");
    }
    await page.reload();
    await expect(calendar(page)).toContainText("原发布已失效 · 15:00–18:00 A 日");
    await expect(calendar(page)).toContainText("已存草稿 · 14:00–18:00 B 日 · 未发布");
    await expect(calendar(page)).not.toContainText("已锁定，无法撤回");
    await button(page, "撤回 11/03 的安排").click();
    await expect(confirmation).toContainText("保留草稿 · 14:00–18:00 B 日");
    await expect(confirmation).not.toContainText("一并清除");
    let writes = 0;
    if (lost) await page.route("**/calendar", async route => {
      writes++;
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    });
    await button(page, "确认撤回").click();
    if (lost) {
      await expect(page.getByText("尚未确认操作结果")).toBeVisible();
      await page.route("**/schedule", async route => {
        const response = await route.fetch();
        const body = await response.json();
        body.calendar.drafts = [];
        await route.fulfill({ response, json: body });
      }, { times: 1 });
      await button(page, "重新读取并检查").click();
      await expect(page.getByText(/重读后仍不能核实撤回结果/)).toBeVisible();
      await button(page, "重新读取并检查").click();
    }
    await expect(page.getByText("已撤回原安排，同日草稿不受影响。请让手机联网同步。")).toBeVisible();
    if (lost) expect(writes).toBe(1);
    await expect(calendar(page)).toContainText("已存草稿 · 14:00–18:00 B 日 · 未发布");
    expect((await read()).calendar).toMatchObject({ published: [], withdrawableDates: [], drafts: [draft] });
  } finally { await srv.close(); }
});
