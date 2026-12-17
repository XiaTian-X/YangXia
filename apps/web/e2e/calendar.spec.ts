// 真服务端和一次性合成档案。档案时间由服务端测试时钟控制，不修改浏览器或系统日期。
import { expect, test, type Page } from "@playwright/test";
import { ASSESS_FORMAT, DAY_FORMAT, DECLARATION, buildReviewRecord, type ReviewForm } from "@yangxia/course-core";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";
import type { ScheduleResponse } from "../src/types.ts";

type Server = Awaited<ReturnType<typeof startLiveTestServer>>;
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const calendar = (page: Page) => page.getByRole("region", { name: "按日期安排课程" });
const date = (page: Page, day: string) => calendar(page).getByRole("button", { name: new RegExp("^" + day + " ") });
const time = (page: Page, label: string) => calendar(page).getByLabel(label, { exact: true });
const formal = (page: Page) => calendar(page).getByRole("combobox", { name: "正式课", exact: true });
const refresh = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("online")));
async function reserve(page: Page, name: string, start: string, end: string) {
  await time(page, name + "开始时间").fill(start);
  await time(page, name + "结束时间").fill(end);
}
async function setup(page: Page, srv: Server) {
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill("AdminPass123!");
  await page.locator('input[name="confirmPassword"]').fill("AdminPass123!");
  await button(page, "创建管理员并进入").click();
  await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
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
    await formal(page).selectOption("A");
    await reserve(page, "A 日", "15:00", "16:45");
    await button(page, "发布下周安排").click();
    await expect(button(page, "确认发布")).toBeDisabled();
    await expect(page.getByText(/11\/09 尚未放行/)).toBeVisible();
    await button(page, "取消").click();
    await button(page, "保存下周草稿").click();
    await expect(button(page, "确认保存草稿")).toBeEnabled();
    srv.setNow(new Date("2026-11-08T01:00:00Z"));
    await refresh(page);
    await expect(page.locator(".week-cell")).toHaveCount(8);
    await expect(button(page, "确认保存草稿")).toHaveCount(0);
    await date(page, "2026-11-09").click();
    await expect(time(page, "A 日开始时间")).toHaveValue("15:00");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await button(page, "保存下周草稿").click();
    await button(page, "确认保存草稿").click();
    await expect(page.getByText("已保存草稿，未发布到手机。")).toBeVisible();
    srv.setNow(new Date("2026-11-08T16:00:00Z"));
    await page.reload();
    await expect(page.locator(".week-cell")).toHaveCount(7);
    await expect(date(page, "2026-11-09")).toHaveAttribute("aria-pressed", "true");
    await expect(time(page, "A 日开始时间")).toHaveValue("15:00");
    expect((await api<ScheduleResponse>(page, path + "/schedule")).calendar!.published).toEqual([]);
  } finally { await srv.close(); }
});

test("同日正式课、午餐和晚餐后散步按预留时间排序，原子发布，暂停与恢复保留进度", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = await setup(page, srv);
    await page.reload();
    const read = () => api<ScheduleResponse>(page, path + "/schedule");
    await expect(page.locator(".week-cell")).toHaveCount(7);
    await formal(page).selectOption("A");
    await calendar(page).getByRole("checkbox", { name: "晚餐后散步", exact: true }).check();
    await calendar(page).getByRole("checkbox", { name: "午餐后散步", exact: true }).check();
    await expect(calendar(page).getByRole("checkbox", { name: /正念/ })).toBeDisabled();
    await reserve(page, "晚餐后散步", "19:00", "19:30");
    await reserve(page, "午餐后散步", "12:30", "13:00");
    await reserve(page, "A 日", "12:45", "15:00");
    await button(page, "保存本周草稿").click();
    await expect(button(page, "确认保存草稿")).toBeDisabled();
    await expect(page.getByRole("region", { name: "核对调整" })).toContainText("重叠");
    await time(page, "A 日开始时间").fill("13:00");
    await expect(button(page, "确认保存草稿")).toHaveCount(0);
    await date(page, "2026-11-03").click();
    await formal(page).selectOption("B");
    await reserve(page, "B 日", "16:00", "18:00");
    await button(page, "保存本周草稿").click();
    await button(page, "确认保存草稿").click();
    await expect(page.getByText("已保存草稿，未发布到手机。")).toBeVisible();
    const draft = (await read()).calendar!;
    expect(draft.drafts.map(d => d.start)).toEqual(["12:30", "13:00", "19:00", "16:00"]);
    expect(draft.published).toEqual([]);
    await date(page, "2026-11-02").click();
    await button(page, "按日发布").click();
    await button(page, "确认发布").click();
    await expect(page.getByText(/已发布日期安排/)).toBeVisible();
    const original = await read();
    expect(original.calendar!.published.map(e => e.kind)).toEqual(["recovery", "formal", "recovery"]);
    expect(original.calendar!.drafts.map(e => e.day)).toEqual(["B"]);
    await expect(page.getByRole("button", { name: /发布第 1 周 .* 日课程/ })).toHaveCount(0);
    await button(page, "暂停计划").click();
    await expect(page.getByRole("region", { name: "核对调整" })).toContainText("19:00–19:30");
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
    await button(page, "本周留空").click();
    await button(page, "应用到草稿").click();
    await expect(calendar(page)).toContainText("留空 7 天");
    await button(page, "发布本周安排").click();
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
    await button(page, "按模板填入正式课").click();
    await page.getByLabel("统一开始时间").fill("16:00");
    await page.getByLabel("统一结束时间").fill("18:00");
    await button(page, "应用到草稿").click();
    const scheduled = await read();
    const count = scheduled.calendar!.suggestions.filter(s => s.kind === "formal").length;
    expect(count).toBeGreaterThan(0);
    await expect(calendar(page)).toContainText(`正式课 ${count} 节`);
    await expect(calendar(page).getByText("按当天状态、场地和版本核对")).toBeVisible();
    await button(page, "练后整理").click();
    await expect(calendar(page)).toContainText("先保存完成量和不适");
    await calendar(page).getByLabel("批量选择恢复项目").selectOption("lunch");
    await button(page, "补到适用日期（7 天）").click();
    await page.getByLabel("统一开始时间").fill("12:20");
    await page.getByLabel("统一结束时间").fill("12:40");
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
    await button(page, "确认发布").click();
    await expect(page.getByText("尚未确认操作结果")).toBeVisible();
    // 回执丢失后自动读取新版档案，等待这次服务端回读，页面不会自动重发。
    await expect(button(page, "发布本周安排")).toBeDisabled({ timeout: 15000 });
    await button(page, "重新读取并检查").click();
    await expect(calendar(page)).toContainText("已发布 · 12:20–12:40");
    await expect(button(page, "发布本周安排")).toBeDisabled();
    const published = (await read()).calendar!.published;
    expect(published).toHaveLength(7 + count);
    expect(submitted).toEqual(1);
    await date(page, "2026-11-08").click();
    await button(page, "当天留空").click();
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
    await expect(calendar(page)).toContainText("午餐后散步已记录");
    await expect(calendar(page)).toContainText("这一天已锁定");
    await expect(formal(page)).toBeDisabled();
    await expect(button(page, "按日发布")).toBeDisabled();
    await expect(time(page, "A 日开始时间")).toHaveValue("16:00");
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
    const reviewMd = DECLARATION + "\n\n按原周记录";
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
