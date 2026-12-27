import { expect, test, type Page } from "@playwright/test";
import { ASSESS_FORMAT } from "@yangxia/course-core";
import type { ScheduleResponse } from "../src/types.ts";
import { startLiveTestServer } from "./server.ts";
import { createByApi, createProfileByWizard, readNotice } from "./wizard.ts";
import { api } from "./api.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const day = (page: Page, n: number) => page.getByRole("button", { name: new RegExp("^2026-11-0" + n + " ") });

async function init(page: Page, srv: Awaited<ReturnType<typeof startLiveTestServer>>) {
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill("AdminPass123!");
  await page.locator('input[name="confirmPassword"]').fill("AdminPass123!");
  await button(page, "创建管理员并进入").click();
  await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
}

async function fixture(page: Page, srv: Awaited<ReturnType<typeof startLiveTestServer>>, startDate = "2026-11-02") {
  await init(page, srv);
  const answers = { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
  const intake = await api(page, "/api/intake/form", answers);
  const screening = Object.fromEntries((intake.form.screening.items as string[]).map(key => [key, "否"]));
  const created = await createByApi(page, api, "/api/profiles/from-intake", {
    input: { answers: { ...answers, screening, conditions: { 高血压: false } }, startDate, timezone: "Asia/Shanghai",
      wake: "07:00", code: "周历样例", birth: "1995-05", body: "不记", choices: ["table-row"] },
    initialAssessment: { schema: ASSESS_FORMAT, date: startDate, kind: "入门", base: 0,
      tests: [{ id: "pushup-test", level: 2, value: 8 }] },
  });
  const path = "/api/profiles/" + created.id;
  const read = () => api<ScheduleResponse>(page, path + "/schedule");
  return { path, read };
}

test("升级后批量添加散步只有活动，原课和另存草稿须先点当天核对", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { path, read } = await fixture(page, srv);
    const lesson = {kind:"formal", date:"2026-11-02", day:"A", start:"16:00", end:"18:00"};
    for (const action of ["publish","save"]) {
      const { templateHash, date, version } = await read();
      await api(page, path + "/calendar", { templateHash, date, action, expectedVersion:version, pilotRevision:1,
        entries:action === "save" ? [{...lesson, start:"15:00"}] : [lesson,{date:"2026-11-04",kind:"empty"}] });
    }
    srv.earlierTeenReadiness();
    await page.setViewportSize({width:360,height:760});
    await page.reload();
    const inspect = button(page,"核对 11 月 2 日");
    await expect(inspect).toBeVisible();
    const more = page.getByText("更多操作 · 批量添加或留空");
    await more.click();
    await page.getByLabel("批量选择恢复项目").selectOption("lunch");
    await expect(button(page,"补到适用日期（5 天）")).toBeEnabled();
    await more.click();
    await page.getByText("添加日常活动或保留时段", {exact:true}).click();
    const panel = page.locator(".week-daily").filter({ has:page.getByLabel("日常活动操作") });
    await panel.getByLabel("日常活动项目").selectOption("lunch");
    await panel.getByLabel("日常活动开始时间").fill("12:15");
    await panel.getByLabel("日常活动结束时间").fill("12:45");
    await button(page,"适用工作日").click();
    const monday = panel.getByRole("checkbox",{name:/11\/02/});
    await expect(monday).toBeDisabled();
    await expect(monday).not.toBeChecked();
    await expect(panel.getByRole("checkbox",{name:/11\/04/})).not.toBeChecked();
    await button(page,"填入预览（3 天）").click();
    await expect(day(page,2)).toContainText("待重核");
    await button(page,"发布本周安排").click();
    const confirm = page.getByRole("region",{name:"核对调整"});
    await expect(confirm).toContainText("0 节主课，3 项独立活动");
    await expect(confirm).not.toContainText("15:00–18:00");
    await confirm.getByRole("button",{name:"取消"}).click();
    await inspect.click();
    await button(page,"使用已存草稿").click();
    await expect(day(page,2)).toContainText("15:00–18:00");
    await expect(monday).toBeEnabled();
    expect((await read()).calendar?.staleDates).toContain(lesson.date);
  } finally { await srv.close(); }
});

test("换版后保存草稿分清原课已失效和仍保留的安排，未选日期不另存", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, read } = await fixture(page, srv);
    const lesson = { date: "2026-11-02", kind: "formal", day: "A", start: "16:00", end: "18:00" };
    const draft = { ...lesson, start: "15:00" };
    const old = { date: "2026-11-03", kind: "recovery", relaxId: "lunch", start: "12:00", end: "12:30" };
    const live = { ...old, date: "2026-11-04" };
    async function write(action: "save" | "publish", entries: (typeof lesson | typeof old)[]) {
      const { templateHash, date, version } = await read();
      await api(page, path + "/calendar", { templateHash, date, action, expectedVersion: version, pilotRevision: 1, entries });
    }
    await write("publish", [lesson, old]);
    await write("save", [draft]);
    srv.earlierTeenReadiness();
    await write("publish", [live]);
    const before = await read();
    await page.setViewportSize({ width: 320, height: 680 });
    await page.reload();
    await button(page, "核对 11 月 2 日").click();
    await button(page, "使用已存草稿").click();
    await day(page, 4).click();
    await page.getByLabel("午餐后散步结束时间", { exact: true }).fill("12:45");
    await button(page, "保存本周草稿").click();
    const confirm = page.getByRole("region", { name: "核对调整" });
    await expect(confirm).toContainText("只保存草稿，不会发布到手机");
    await expect(confirm).toContainText(/失效的安排不会恢复.*按日发布/);
    await expect(confirm).not.toContainText("手机仍按");
    await expect(confirm).toContainText(/11\/02.*原发布已失效.*16:00.*本次草稿.*15:00/);
    await expect(confirm).toContainText(/11\/04.*已发布安排不变.*12:30.*本次草稿.*12:45/);
    await expect(confirm).not.toContainText("11/03");
    await button(page, "确认保存草稿").click();
    await expect(page.getByText("已保存草稿，未发布到手机。")).toBeVisible();
    await expect(button(page, "核对 11 月 2 日")).toBeVisible();
    await expect(day(page, 2)).toContainText("待重核");
    const after = await read();
    expect(after.calendar?.stalePublished).toEqual(before.calendar?.stalePublished);
    expect(after.calendar?.staleDates).toEqual([lesson.date, old.date]);
    expect(after.calendar?.published).toEqual(before.calendar?.published);
    expect(after.calendar?.savedDraftDates).toEqual([lesson.date, live.date]);
    expect(after.calendar?.drafts.filter(row => row.date === live.date)).toEqual([{ ...live, end: "12:45" }]);
    expect(after.activeCourses).toEqual([]);
  } finally { await srv.close(); }
});

test("周六改到周日遇到已排的下周一，改期和手选都说清日期、可用空日和跳过", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    srv.setNow(new Date("2026-11-04T03:00:00Z"));
    const { path, read } = await fixture(page, srv, "2026-11-04");
    srv.setNow(new Date("2026-11-07T11:00:00Z"));
    const data = await read();
    await api(page, path + "/calendar", { expectedVersion: data.version, templateHash: data.templateHash, date: data.date,
      action: "publish", pilotRevision: 1, entries: [
        { date: "2026-11-07", kind: "formal", day: "D", start: "19:30", end: "22:00" },
        { date: "2026-11-09", kind: "formal", day: "A", start: "15:00", end: "18:00" },
      ] });
    const before = (await read()).calendar!.published;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.locator("#day-overview")).toContainText(/跨周也要看.*全身循环.*不能挪到周日/);
    await button(page, "今天的课改日期").click();
    const move = page.getByRole("region", { name: "改正式课日期" });
    await expect(move.getByRole("button", { name: /11\/08/ })).toHaveCount(0);
    const issue = /2026-11-08.*2026-11-09.*需要间隔.*空日.*跳过/;
    await expect(move).toContainText(issue);
    await button(page, "保留原课表").click();
    await day(page, 7).click();
    await button(page, "当天留空").click();
    await day(page, 8).click();
    await page.getByRole("combobox", { name: "正式课", exact: true }).selectOption("D");
    await expect(page.getByRole("region", { name: "当天安排" })).toContainText(issue);
    await expect(button(page, "发布本周安排")).toBeDisabled();
    await expect(page.getByText("让模型按偏好再排一版")).toHaveCount(0);
    expect((await read()).calendar!.published).toEqual(before);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  } finally { await srv.close(); }
});

test("青少年正式课预览及已发版本标出天热少一组，网页没有练前代答", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await button(page, "家庭与档案").click();
    await createProfileByWizard(page, {
      code: "青少年样例", stage: "初中", product: "13-17岁-纯徒手版",
      conditions: [["家长能不能在旁边", "否"], ["能跳的地方", "否"]], gear: ["门框划船"],
      school: { stage: "初中", entry: "2025" }, startDate: "2026-11-02",
      entry: async pg => {
        await pg.getByRole("group", { name: "最近 3 个月平均每周几天力量练习" })
          .getByRole("button", { name: "2 天及以上" }).click();
      },
    });
    for (const kind of ["健康信息", "风险告知"]) {
      const row = page.locator(`[data-consent="${kind}-本人-训练"]`);
      await row.getByRole("button", { name: "本人在场，一起看" }).click();
      await readNotice(page, kind === "健康信息" ? /健康信息告知全文/ : /安全须知全文/);
      await page.getByRole("dialog").getByRole("button", { name: "确认", exact: true }).click();
      await expect(row).toContainText("网页当面确认");
    }
    await button(page, "排课中心").click();
    await day(page, 3).click();
    await page.getByRole("combobox", { name: "正式课", exact: true }).selectOption("A");
    const preview = page.getByRole("region", { name: "手机跟练预览" });
    await preview.getByRole("button", { name: "正式训练" }).click();
    await expect(preview).toContainText("天热少一组");
    await page.getByLabel("A 日开始时间").fill("15:00");
    await page.getByLabel("A 日结束时间").fill("18:00");
    await button(page, "按日发布").click();
    await button(page, "确认发布").click();
    await expect(page.locator(".card-soft .tag").filter({ hasText: /A 日.*天热少一组/ })).toBeVisible();
    await expect(page.getByRole("checkbox", { name: /撞过头|撞头后|今天天热/ })).toHaveCount(0);
  } finally { await srv.close(); }
});

test("首周只排第一练，丢失回执重读核对后才指向本档绑定，不能自动生成绑定码", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const {read} = await fixture(page, srv);
    await page.setViewportSize({ width: 320, height: 720 });
    let writes=0, codes=0;
    page.on("request", request => {
      if (request.url().endsWith("/pairing-code")) codes++;
    });
    await page.route("**/calendar", async route => {
      writes++;
      const res = await route.fetch();
      expect(res.ok()).toBe(true);
      await route.abort();
    });
    await page.reload();
    const starter = page.getByRole("region",{name:"安排第一练"});
    await expect(starter).toContainText("腿臀训练");
    await button(page,"只排今天").click();
    await expect(page.getByRole("combobox",{name:"正式课",exact:true})).toHaveValue("A");
    await expect(page.getByRole("region", { name: "手机跟练预览" })).toContainText(/猫牛式.*跪着膝盖还是疼.*换站姿版/);
    await expect(page.getByText(/天热少一组/)).toHaveCount(0);
    await expect(page.getByLabel("腿臀训练开始时间")).toHaveValue("");
    await page.getByLabel("腿臀训练开始时间").fill("23:59");
    await expect(page.getByText("当天剩余时间不够，请把开始时间提前。")).toBeVisible();
    await page.getByLabel("腿臀训练开始时间").fill("15:00");
    await page.getByRole("button",{name:/填入结束时间/}).click();
    await expect(page.getByLabel("腿臀训练结束时间")).toHaveValue(/^\d\d:\d\d$/);
    await page.getByLabel("腿臀训练结束时间").fill("17:00");
    await button(page,"按日发布").click();
    const confirm = page.getByRole("region",{name:"核对调整"});
    await expect(confirm).toContainText("正式课 1 节 · 独立活动 0 项");
    await expect(confirm).toContainText("15:00–17:00");
    expect(writes).toBe(0);
    await button(page,"确认发布").click();
    await expect(page.getByText("尚未确认操作结果")).toBeVisible();
    await expect(page.getByText("手机还没连接")).toHaveCount(0);
    await button(page,"重新读取并检查").click();
    await expect(page.getByText("已发布日期安排")).toBeVisible();
    await expect(page.getByText(/核对代号「周历样例」和时段 · 2026-11-02 15:00–17:00 腿臀训练/)).toBeVisible();
    expect(writes).toBe(1);
    expect((await read()).calendar!.published).toHaveLength(1);
    await page.getByText("手机还没连接").click();
    await expect(page.getByText(/一次性码 5 分钟内有效/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await button(page,"去本档案的手机绑定入口").click();
    await expect(page.locator(".task-focus")).toContainText("周历样例");
    await expect(button(page,"手机扫码绑定")).toBeVisible();
    expect(codes).toBe(0);
    await button(page,"手机扫码绑定").click();
    await expect(page.getByRole("dialog")).toContainText("同一台手机可复制下方绑定码");
    expect(codes).toBe(1);
  } finally { await srv.close(); }
});

test("今天无建议先看下次日期，无建议时可手选，预约只在用户操作后填入", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { read } = await fixture(page,srv);
    srv.setNow(new Date("2026-11-04T03:00:00Z"));
    await page.reload();
    const starter = page.getByRole("region",{name:"安排第一练"});
    await expect(starter).toContainText("今天没有建议的正式课");
    await expect(starter).toContainText("2026-11-05");
    await expect(button(page,"只排今天")).toHaveCount(0);
    await button(page,"只排 11/05").click();
    await expect(page.getByRole("region",{name:"当天安排"})).toContainText("2026-11-05");
    await expect(day(page,4)).toContainText("未安排");
    await expect(day(page,5)).toContainText("背部与手臂");
    await page.route("**/schedule", async route => {
      const response=await route.fetch();
      const json=await response.json();
      json.calendar.suggestions=[];
      await route.fulfill({response,json});
    });
    await page.reload();
    await expect(starter).toContainText("点日期，在“正式课”里手选");
    await button(page,"查看 11/04 的选项").click();
    await expect(page.getByRole("combobox",{name:"正式课",exact:true})).toHaveValue("");
    expect((await read()).calendar!.drafts).toEqual([]);
    expect((await read()).calendar!.published).toEqual([]);
  } finally { await srv.close(); }
});

test("工作日午间与晚间各排一次，之后叠加主课，保留时段不会写入周历", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { read } = await fixture(page, srv);
    await page.setViewportSize({ width: 320, height: 840 });
    await page.reload();
    await page.getByText("添加日常活动或保留时段", { exact: true }).click();
    const panel = page.locator(".week-daily");
    await panel.getByLabel("日常活动操作").selectOption("reserve");
    await panel.getByLabel("保留时段开始时间").fill("09:00");
    await panel.getByLabel("保留时段结束时间").fill("10:00");
    await button(page, "适用工作日").click();
    await button(page, "保留时段（5 天）").click();
    await panel.getByLabel("日常活动操作").selectOption("add");
    for (const [id, start, end] of [["lunch", "12:30", "13:00"], ["walk", "20:00", "20:30"]]) {
      await panel.getByLabel("日常活动项目").selectOption(id);
      await panel.getByLabel("日常活动开始时间").fill(start);
      await panel.getByLabel("日常活动结束时间").fill(end);
      await button(page, "适用工作日").click();
      await button(page, "填入预览（5 天）").click();
    }
    await expect(day(page, 2)).toContainText("午餐后散步");
    await expect(day(page, 2)).toContainText("晚餐后散步");
    await page.getByRole("checkbox", { name: /建议日已有日常活动时，也可加正式课，保留原活动/ }).check();
    const training = page.getByRole("checkbox", { name: /安排正式课 · 建议/ });
    await training.uncheck();
    await expect(page.getByText("要加正式课，请勾选“安排正式课”。")).toBeVisible();
    await training.check();
    await page.getByText("调整建议日或周末时间").click();
    const monday = page.getByRole("checkbox", { name: "11/02 · 腿臀训练" });
    await monday.uncheck();
    await expect(page.getByText(/未选的建议日暂不排正式课，原活动和训练目标不变/)).toBeVisible();
    await monday.check();
    await page.getByLabel("正式课统一开始时间").fill("09:30");
    await page.getByLabel("正式课统一结束时间").fill("11:30");
    await expect(button(page, "按建议安排")).toBeDisabled();
    await page.getByLabel("正式课统一开始时间").fill("16:00");
    await page.getByLabel("正式课统一结束时间").fill("18:00");
    await button(page, "按建议安排").click();
    await expect(day(page, 2)).toContainText("腿臀训练");
    await expect(day(page, 7)).toContainText("单车有氧");
    await expect(page.locator(".week-totals")).toContainText("独立恢复 10 项");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await button(page, "发布本周安排").click();
    await button(page, "确认发布").click();
    await expect(page.getByText(/已发布日期安排/)).toBeVisible();
    const saved = (await read()).calendar!.published;
    expect(saved).toHaveLength(14);
    expect(saved.filter(e => e.date === "2026-11-02").map(e => e.relaxId ?? e.day)).toEqual(["lunch","A","walk"]);
    expect(saved.some(e => e.start === "09:00")).toBe(false);
  } finally { await srv.close(); }
});

test("平板上先填主课时间再添加活动，清楚提示还要将主课填入预览", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { read } = await fixture(page, srv);
    await page.setViewportSize({ width: 820, height: 1050 });
    await page.reload();
    async function checkHeading(selector: string) {
      await expect.poll(() => page.locator(selector).evaluate(el =>
        el.getBoundingClientRect().top >= document.querySelector(".appbar")!.getBoundingClientRect().bottom)).toBe(true);
    }
    await button(page, "安排整周").click();
    await checkHeading("#week-settings h3");
    await page.getByLabel("正式课统一开始时间").fill("16:00");
    await page.getByRole("button", { name: /^填入结束时间/ }).click();
    await page.getByText("添加日常活动或保留时段", { exact: true }).click();
    await page.getByLabel("日常活动项目").selectOption({ label: "午间和晚间散步（两次）" });
    for (const [label, start, end] of [["午间", "12:30", "13:00"], ["晚间", "20:00", "20:30"]]) {
      await page.getByLabel(label + "散步开始时间").fill(start);
      await page.getByLabel(label + "散步结束时间").fill(end);
    }
    await button(page, "适用日期").click();
    await button(page, "填入预览（7 天）").click();
    const preview = page.locator("#week-preview");
    await expect(preview).toBeFocused();
    await checkHeading("#week-preview h3");
    await expect(preview).toContainText("正式课 0 节");
    await expect(preview).toContainText("预览里只有活动");
    await button(page, "发布本周安排").click();
    const confirm = page.getByRole("region", { name: "核对调整" });
    await expect(confirm).toContainText("这次发布的安排里没有正式课");
    await checkHeading(".week-confirm");
    await confirm.getByRole("button", { name: "取消" }).click();
    await button(page, "回到整周设置").click();
    await page.getByRole("checkbox", { name: /建议日已有日常活动时/ }).check();
    await expect(page.getByLabel("正式课统一开始时间")).toHaveValue("16:00");
    await button(page, "按建议安排").click();
    await expect(preview).toContainText("正式课 4 节");
    await expect(preview).toContainText("独立恢复 14 项");
    await expect(preview).not.toContainText("预览里只有活动");
    expect((await read()).calendar?.published).toHaveLength(0);
  } finally { await srv.close(); }
});

test("一次预览工作日午晚两次散步，保留主课、已有单项和明确留空日", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, read } = await fixture(page, srv);
    const data = await read();
    await api(page, path + "/calendar", { expectedVersion: data.version, action: "publish",
      templateHash: data.templateHash, date: data.date, pilotRevision: 1, entries: [
        { date: "2026-11-02", kind: "formal", day: "C", start: "15:00", end: "18:00" },
        { date: "2026-11-03", kind: "recovery", relaxId: "walk", start: "20:00", end: "20:30" },
        { date: "2026-11-04", kind: "empty" },
        { date: "2026-11-06", kind: "recovery", relaxId: "lunch", start: "12:20", end: "13:00" },
      ] });
    const before = (await read()).calendar!;
    await page.setViewportSize({ width: 320, height: 840 });
    await page.reload();
    await page.getByText("添加日常活动或保留时段", { exact: true }).click();
    const panel = page.locator(".week-daily");
    const project = panel.getByLabel("日常活动项目");
    const pair = "午间和晚间散步（两次）";
    await project.selectOption({ label: pair });
    await panel.getByLabel("午间散步开始时间").fill("12:30");
    await panel.getByLabel("午间散步结束时间").fill("13:00");
    await panel.getByLabel("晚间散步开始时间").fill("09:00");
    await expect(panel).toContainText("晚间时段比午间早");
    await panel.getByLabel("晚间散步开始时间").fill("20:00");
    await expect(panel).not.toContainText("晚间时段比午间早");
    await expect(button(page, "适用工作日")).toHaveCount(0);
    await panel.getByLabel("晚间散步结束时间").fill("20:30");
    await expect(panel.getByRole("checkbox", { name: /11\/03.*晚间散步.*已有/ })).toBeDisabled();
    await expect(panel.getByRole("checkbox", { name: /11\/04.*留空/ })).toBeDisabled();
    await expect(panel.getByRole("checkbox", { name: /11\/06.*午间散步.*已有/ })).toBeDisabled();
    await button(page, "适用工作日").click();
    const fill = button(page, "填入预览（2 天）");
    await expect(fill).toBeEnabled();
    await panel.getByLabel("晚间散步开始时间").fill("17:30");
    await expect(fill).toBeDisabled();
    await expect(panel.getByRole("checkbox", { name: /11\/02.*重叠/ })).toBeChecked();
    await expect(day(page, 2)).not.toContainText("午餐后散步");
    await panel.getByLabel("晚间散步开始时间").fill("20:00");
    await fill.click();
    await expect(day(page, 2)).toContainText(/午餐后散步.*15:00–18:00.*晚餐后散步/);
    await expect(day(page, 5)).toContainText(/午餐后散步.*晚餐后散步/);
    await expect(day(page, 4)).toContainText("已发留空");
    expect((await read()).calendar).toMatchObject({ published: before.published, drafts: [] });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await panel.getByLabel("日常活动操作").selectOption("change");
    await expect(project).toHaveValue("");
    await expect(project.getByRole("option", { name: pair })).toHaveCount(0);
    await button(page, "发布本周安排").click();
    await button(page, "确认发布").click();
    await expect(page.getByText(/已发布日期安排/)).toBeVisible();
    const after = (await read()).calendar!;
    expect(after.clearedDates).toEqual(before.clearedDates);
    expect(after.published).toEqual(expect.arrayContaining(before.published));
    const added = after.published.filter(row => !before.published.some(old => old.id === row.id));
    expect(added.map(r => [r.date, r.relaxId, r.start, r.end])).toEqual(["2026-11-02", "2026-11-05"].flatMap(d => [
      [d, "lunch", "12:30", "13:00"], [d, "walk", "20:00", "20:30"],
    ]));
  } finally { await srv.close(); }
});

test("只移动已发主课，择日显示间隔冲突，取消无写入，发布保留两天的原活动编号", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, read } = await fixture(page, srv);
    const data = await read();
    const entries = [
      { date: "2026-11-02", kind: "recovery", relaxId: "lunch", start: "12:20", end: "13:00" },
      { date: "2026-11-02", kind: "formal", day: "C", start: "15:00", end: "18:00" },
      { date: "2026-11-03", kind: "recovery", relaxId: "walk", start: "20:00", end: "20:30" },
      { date: "2026-11-05", kind: "formal", day: "D", start: "14:00", end: "17:00" },
    ];
    await api(page, path + "/calendar", { expectedVersion: data.version, action: "publish",
      templateHash: data.templateHash, date: data.date, entries, pilotRevision: 1 });
    const before = (await read()).calendar!.published;
    await page.setViewportSize({ width: 820, height: 1050 });
    await page.reload();
    await button(page, "今天的课改日期").click();
    const preview = page.getByRole("region", { name: "改正式课日期" });
    await expect(preview).toBeFocused();
    await expect(preview).toContainText("背部与手臂 · 力量");
    expect(await preview.evaluate(el => el.getBoundingClientRect().top >= document.querySelector(".appbar")!.getBoundingClientRect().bottom)).toBe(true);
    await preview.getByText("哪些日期不能改？", { exact: true }).click();
    await expect(preview.getByText(/11\/04.*间隔/)).toBeVisible();
    await button(page, "11/03 周二").click();
    const half = preview.getByRole("checkbox", { name: /半量安排/ });
    await expect(half).not.toBeChecked();
    await page.route("**/schedule/check", async route => {
      const res = await route.fetch();
      const result = await res.json();
      await route.fulfill({ response: res, json: { ...result, publish: "blocked",
        items: [{ level: "stop", affects: ["publish"], code: "HALF_REQUIRED", role: "本人",
          target: "half", message: "请核对本次半量安排" }] } });
    }, { times: 1 });
    await button(page, "核对两天的安排").click();
    await page.getByRole("region", { name: "核对调整" }).getByRole("button", { name: /查看半量课选项/ }).click();
    await expect(half).toBeFocused();
    await expect(half).not.toBeChecked();
    await expect(preview).toBeVisible();
    await expect(button(page, "确认改这两天并发布")).toHaveCount(0);
    await button(page, "核对两天的安排").click();
    await expect(button(page, "确认改这两天并发布")).toBeEnabled();
    await button(page, "取消").click();
    expect((await read()).calendar!.published).toEqual(before);
    await button(page, "核对两天的安排").click();
    await button(page, "确认改这两天并发布").click();
    await expect(page.getByText(/已发布日期安排/)).toBeVisible();
    const after = (await read()).calendar!.published;
    expect(after.filter(e => e.day !== "C")).toEqual(before.filter(e => e.day !== "C"));
    expect(after.find(e => e.day === "C")?.date).toBe("2026-11-03");
  } finally { await srv.close(); }
});

test("只预填勾选的两项到下周，按次改时保留其他日期和手工例外，不提前发布", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, read } = await fixture(page, srv);
    const lunch = { kind: "recovery", relaxId: "lunch", start: "12:00", end: "12:30" };
    const walk = { kind: "recovery", relaxId: "walk", start: "19:00", end: "19:30" };
    const data = await read();
    await api(page, path + "/calendar", { expectedVersion: data.version, action: "publish",
      templateHash: data.templateHash, date: data.date, pilotRevision: 1, entries: [
        { ...lunch, date: "2026-11-02" }, { ...lunch, date: "2026-11-03" }, { ...walk, date: "2026-11-03" },
      ] });
    expect((await read()).calendar?.currentWeekActivities).toBeUndefined();
    srv.setNow(new Date("2026-11-07T10:15:00Z"));
    const opened = await read();
    const manual = { ...lunch, date: "2026-11-09", start: "12:30", end: "13:00" };
    await api(page, path + "/calendar", { expectedVersion: opened.version, action: "save",
      templateHash: opened.templateHash, date: opened.date, pilotRevision: 1, entries: [manual] });
    await page.setViewportSize({ width: 320, height: 840 });
    await page.reload();
    await page.getByText("用本周活动预填下周", { exact: true }).click();
    await expect(page.getByRole("checkbox", { name: /11\/02 → 11\/09/ })).toBeDisabled();
    await page.getByRole("checkbox", { name: /11\/03 → 11\/10.*午餐后散步/ }).check();
    await page.getByRole("checkbox", { name: /11\/03 → 11\/10.*晚餐后散步/ }).check();
    await button(page, "查看下周预览（2 项）").click();
    await expect(button(page, "发布下周安排")).toBeDisabled();
    expect((await read()).calendar?.drafts).toEqual([manual]);
    await page.getByText("添加日常活动或保留时段", { exact: true }).click();
    await page.getByLabel("日常活动操作").selectOption("change");
    await page.getByLabel("日常活动项目").selectOption("lunch");
    await page.getByLabel("日常活动开始时间").fill("12:15");
    await page.getByLabel("日常活动结束时间").fill("12:45");
    await page.getByRole("checkbox", { name: /11\/10.*12:00/ }).check();
    await expect(page.getByRole("checkbox", { name: /11\/09.*12:30/ })).not.toBeChecked();
    await button(page, "填入预览（1 天）").click();
    await button(page, "保存下周草稿").click();
    const confirm = page.getByRole("region", { name: "核对调整" });
    await expect(confirm).toContainText("只保存草稿，不会发布到手机");
    await expect(confirm).not.toContainText(/失效|已发布安排不变|手机仍按/);
    await button(page, "确认保存草稿").click();
    await expect(page.getByText("已保存草稿，未发布到手机。")).toBeVisible();
    const saved = (await read()).calendar!;
    expect(saved.drafts).toEqual([manual, { ...lunch, date: "2026-11-10", start: "12:15", end: "12:45" },
      { ...walk, date: "2026-11-10" }]);
    expect(saved.published).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  } finally { await srv.close(); }
});

test("选课与读屏按中文名称区分四节主课，半量和缺项不沿用完整有氧提示", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { read } = await fixture(page, srv);
    await page.setViewportSize({ width: 320, height: 820 });
    await page.reload();
    const week = page.getByRole("region", { name: "按日期安排课程" });
    const selector = week.getByRole("combobox", { name: "正式课", exact: true });
    const phone = week.getByRole("region", { name: "手机跟练预览" });
    await day(page, 7).click();
    await expect(selector.locator("option")).toHaveText([
      "不排正式课", "腿臀训练 · 力量", "胸肩与核心 · 力量", "背部与手臂 · 力量", "全身循环 · 综合",
    ]);
    await selector.selectOption({label: "全身循环 · 综合"});
    await expect(selector).toHaveValue("D");
    await expect(day(page,7)).toHaveAccessibleName(/全身循环 · 综合/);
    await expect(week.getByLabel("全身循环开始时间", { exact:true })).toBeVisible();
    await expect(phone).toContainText("先另做单车有氧，再跟练全身循环");
    await expect(day(page,7)).toHaveAccessibleName(/先另做单车有氧/);
    await expect(phone).toContainText("有氧不在自动跟练里");
    await week.getByRole("checkbox", {name:/半量安排/}).check();
    await expect(phone).toContainText("本次半量跳过有氧，不补做");
    await expect(phone).not.toContainText("先另做单车有氧");
    await expect(day(page, 7)).toHaveAccessibleName(/全身循环 · 综合 · 半量/);
    await expect(week).not.toContainText(/(?:[ABCD]|B\+C) 日|稳态步行|灵活性训练/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.route("**/schedule", async route => {
      const response = await route.fetch();
      const json = await response.json();
      delete json.dayPreview.D.beforeCardio;
      await route.fulfill({response, json});
    });
    await page.reload();
    await day(page, 7).click();
    await selector.selectOption("D");
    await expect(phone).toContainText("未能核对另做项目，请查看原安排");
    await expect(phone).not.toContainText("先另做单车有氧");
    expect((await read()).calendar!.published).toEqual([]);
  } finally { await srv.close(); }
});

test("跨成品同键草稿不能套用新名称，重新选择前不能发布", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { read } = await fixture(page, srv);
    await page.route("**/schedule", async route => {
      const response = await route.fetch();
      const json = await response.json();
      const date = "2026-11-05";
      json.calendar.drafts = [
        {date, kind:"recovery", relaxId:"lunch", start:"12:15", end:"12:45"},
        {date, kind:"formal", day:"C", start:"15:00", end:"18:00"},
      ];
      json.calendar.unknownFormalDates = [date];
      json.calendar.savedDraftDates = [date];
      await route.fulfill({response, json});
    });
    await page.reload();
    await day(page,5).click();
    await expect(day(page,5)).toContainText("待核对的课程");
    await expect(day(page,5)).not.toContainText("背部与手臂");
    await expect(button(page,"发布本周安排")).toBeDisabled();
    await expect(button(page,"按日发布")).toBeDisabled();
    await expect(page.getByRole("region",{name:"手机跟练预览"})).toContainText("重新选择正式课");
    await page.getByRole("combobox",{name:"正式课",exact:true}).selectOption({ label:"背部与手臂 · 力量" });
    await expect(page.getByLabel("背部与手臂开始时间")).toHaveValue("15:00");
    await expect(page.getByLabel("午餐后散步结束时间")).toHaveValue("12:45");
    await button(page, "按日发布").click();
    const confirm = page.getByRole("region", {name:"核对调整"});
    await expect(confirm).toContainText("背部与手臂 · 力量");
    await expect(confirm).toContainText("待核对的课程");
    await expect(button(page,"确认发布")).toBeDisabled();
    await button(page, "取消").click();
    expect((await read()).calendar!.published).toEqual([]);
  } finally { await srv.close(); }
});

async function setWeekSlots(page: Page, omit: number[] = []) {
  const setup = page.getByRole("region", { name: "按建议安排", exact: true });
  if (omit.length) {
    await setup.getByText("调整建议日或周末时间").click();
    for (const date of omit) await setup.getByRole("checkbox", { name: new RegExp("11/0"+date) }).uncheck();
  }
  await setup.getByLabel("正式课统一开始时间").fill("16:00");
  await setup.getByLabel("正式课统一结束时间").fill("18:00");
  await setup.getByLabel("其余日期的独立恢复活动").selectOption("lunch");
  await setup.getByLabel("独立恢复统一开始时间").fill("12:15");
  await setup.getByLabel("独立恢复统一结束时间").fill("12:45");
  await button(page, "按建议安排").click();
}

test("七天预览按天计，取消建议课可不补、单选活动、再加一项或留空", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const {read} = await fixture(page, srv);
    await page.setViewportSize({width: 320, height: 760});
    await page.reload();
    const preview = page.getByRole("group", {name:"本周预览"});
    await setWeekSlots(page, [5]);
    await expect(preview).toContainText("6 天有安排，周四还没安排");
    await expect(preview).toContainText("正式课 3 节");
    await button(page, "周四选活动").click();
    await expect(page.getByLabel("补活动开始时间")).toHaveValue("12:15");
    await preview.getByRole("button", {name:"当天留空",exact:true}).click();
    await expect(preview).toContainText("主动留空 1 天");
    await expect(preview).toContainText("未安排 0 天");
    await expect(button(page,"周四选活动")).toHaveCount(0);
    await day(page,5).click();
    await button(page, "撤销本次留空").click();
    await button(page, "周四选活动").click();
    await button(page, "加入预览").click();
    await expect(preview).toContainText("7 天有安排");
    await expect(preview).toContainText("独立恢复 4 项");
    await expect(day(page,5)).toBeFocused();
    await day(page,5).click();
    await button(page,"再选活动").click();
    await page.getByLabel("要加入的活动").selectOption("walk");
    await page.getByLabel("补活动开始时间").fill("12:30");
    await page.getByLabel("补活动结束时间").fill("13:00");
    await expect(preview).toContainText("午餐后散步和晚餐后散步时间重叠");
    await expect(button(page,"加入预览")).toBeDisabled();
    await page.getByLabel("补活动开始时间").fill("19:10");
    await page.getByLabel("补活动结束时间").fill("19:25");
    await expect(preview).toContainText("至少预留 20 分钟");
    await page.getByLabel("补活动结束时间").fill("19:30");
    await button(page,"加入预览").click();
    await expect(preview).toContainText("7 天有安排");
    await expect(preview).toContainText("独立恢复 5 项");
    await day(page,5).click();
    await button(page, "恢复建议主课").click();
    await expect(day(page,5)).toContainText("16:00–18:00");
    await expect(preview).toContainText("正式课 4 节");
    await page.getByLabel("晚餐后散步结束时间", {exact:true}).fill("19:25");
    await button(page, "取消这节主课").click();
    await expect(day(page,5)).toContainText("至少预留 20 分钟");
    await button(page,"核对 11/05 的安排").click();
    await expect(page.getByLabel("晚餐后散步开始时间", {exact:true})).toBeFocused();
    await expect(preview).toContainText("独立恢复 5 项");
    await expect(preview).toContainText("正式课 3 节");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    expect((await read()).calendar!.published).toHaveLength(0);
  } finally { await srv.close(); }
});

test("仅填未安排的日期须逐日选择，保留主动留空且不补其他可选日", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    await fixture(page,srv);
    await page.reload();
    await setWeekSlots(page, [2,3,5]);
    await day(page,2).click();
    await button(page,"当天留空").click();
    await page.getByText("更多操作 · 批量添加或留空").click();
    await page.getByLabel("批量选择恢复项目").selectOption("lunch");
    await page.getByLabel("仅填未安排的日期").check();
    await button(page,"选择要补的日期（2 天）").click();
    const picker = page.getByRole("group", {name:"只给选中的空日加活动"});
    await expect(picker).toContainText("主动留空");
    await expect(picker.getByRole("checkbox")).toHaveCount(2);
    await expect(button(page, "加入预览")).toBeDisabled();
    await picker.getByRole("checkbox", {name:/11\/03/}).check();
    await button(page, "加入预览（1 天）").click();
    await expect(day(page,2)).toContainText("留空");
    await expect(day(page,3)).toContainText("12:15–12:45");
    await expect(day(page,5)).toContainText("未安排");
    await expect(page.locator("#week-preview")).toContainText("5 天有安排，周四还没安排");
  } finally { await srv.close(); }
});

for (const clear of [false,true]) test("草稿留空与周四原发布分别核对，重读后" + (clear ? "撤回当天" : "保留原课"), async ({page})=>{
  const srv = await startLiveTestServer();
  try {
    const {read,path} = await fixture(page,srv);
    const date = "2026-11-05";
    for (const action of ["publish", "save"]) {
      const data = await read();
      await api(page,path + "/calendar",{ expectedVersion:data.version, templateHash:data.templateHash, date:data.date,
        action, pilotRevision:1, entries:[action === "publish" ?
          {date, kind:"formal", day:"C", start:"16:00", end:"18:00"} : {date,kind:"empty"}] });
    }
    const before = (await read()).calendar!.published;
    await page.reload();
    await setWeekSlots(page);
    await expect(day(page,5)).toContainText("手机当前发布");
    await expect(day(page,5)).toContainText("背部与手臂");
    await day(page,5).click();
    await button(page, "本次撤销草稿留空，保留原发布").click();
    const keep = button(page, "本次撤销草稿留空，保留原发布");
    const viewDraft = button(page, "重新查看草稿");
    await expect(viewDraft).toBeVisible();
    await button(page, "撤销上次调整").click();
    await expect(keep).toBeVisible();
    await expect(day(page,5)).toContainText("已存草稿");
    await keep.click();
    await viewDraft.click();
    await button(page, "撤销上次调整").click();
    await expect(viewDraft).toBeVisible();
    await button(page, "取消这节主课").click();
    await button(page, clear ? "改为留空" : "保留原课，只改其他天").click();
    await expect(day(page,5).getByText(/本次保留原发布/)).toHaveCount(clear ? 0 : 1);
    await expect(page.getByText(/已存草稿仍在，本次不发布这一天/)).toHaveCount(clear ? 0 : 1);
    await button(page,"发布本周安排").click();
    const confirm = page.getByRole("region",{name:"核对调整"});
    await expect(confirm).toContainText(clear ? "本次发布 7 个日期 · 发布后预计 6 天有安排" : "本次发布 6 个日期 · 发布后预计 7 天有安排");
    await expect(confirm).toContainText(clear ? "撤回原安排" : "保留原发布");
    let posts=0;
    await page.route("**/calendar", async route => {
      posts++;
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort();
    });
    await button(page,"确认发布").click();
    await expect(page.getByText("尚未确认操作结果")).toBeVisible();
    await button(page,"重新读取并检查").click();
    await expect(page.getByText("已发布日期安排")).toBeVisible();
    await expect(page.getByText(/服务器当前发布/)).toContainText((clear ? "6" : "7")+" 天有安排");
    expect(posts).toBe(1);
    const result = (await read()).calendar!;
    expect(result.published.filter(x=>x.date===date)).toEqual(clear ? [] : before);
    expect(result.drafts.filter(x=>x.date===date)).toHaveLength(clear ? 0 : 1);
    expect(result.clearedDates?.includes(date)).toBe(clear);
  } finally { await srv.close(); }
});

test("另一端改了同日发布，先核对原发布、最新安排和未存选择，其他日期可单独处理",async({page})=>{
  const srv = await startLiveTestServer();
  try {
    const {read,path} = await fixture(page,srv);
    await page.reload();
    await setWeekSlots(page);
    await button(page,"发布本周安排").click();
    await expect(button(page,"确认发布")).toBeEnabled();
    const data = await read();
    const item = {date:"2026-11-04",kind:"recovery",relaxId:"walk",start:"19:00",end:"19:30"};
    await api(page,path + "/calendar",{expectedVersion:data.version, templateHash:data.templateHash, date:data.date,
      action:"publish", pilotRevision:1, entries:[item]});
    await page.evaluate(()=>window.dispatchEvent(new Event("online")));
    await expect(button(page,"确认发布")).toHaveCount(0);
    await expect(day(page,4)).toContainText("编辑后原安排有变化");
    await button(page,"发布本周安排").click();
    const check = page.getByRole("region",{name:"核对调整"});
    await expect(check).toContainText("编辑前发布 · 未安排");
    await expect(check).toContainText("最新发布 · 19:00–19:30");
    await expect(check).toContainText("本次修改 · 12:15–12:45");
    await expect(button(page,"确认发布")).toBeDisabled();
    await check.getByRole("button",{name:"取消",exact:true}).click();
    await day(page,6).click();
    await button(page,"按日发布").click();
    await button(page,"确认发布").click();
    await expect(page.getByText("已发布日期安排")).toBeVisible();
    expect((await read()).calendar!.published.find(e => e.date === item.date)).toMatchObject(item);
    await expect(day(page,4)).toContainText("12:15–12:45");
  } finally { await srv.close(); }
});

test("重开六天草稿，周四只沿用同一活动的草稿时段，修改后仍须本人加入预览", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { read } = await fixture(page, srv);
    await page.setViewportSize({ width: 360, height: 720 });
    await page.reload();
    await setWeekSlots(page, [5]);
    await button(page,"保存本周草稿").click();
    await button(page,"确认保存草稿").click();
    await expect(page.getByText("已保存草稿，未发布到手机。")).toBeVisible();
    const saved = (await read()).calendar!;
    expect(saved.drafts).toHaveLength(6);
    await page.reload();
    await button(page,"周四选活动").click();
    const start = page.getByLabel("补活动开始时间");
    const end = page.getByLabel("补活动结束时间");
    const option = page.getByLabel("要加入的活动");
    await expect(option).toHaveValue("lunch");
    await expect(start).toHaveValue("12:15");
    await expect(end).toHaveValue("12:45");
    await expect(page.getByText(/沿用本周草稿的时段，可调整/)).toBeVisible();
    await option.selectOption("walk");
    await expect(start).toHaveValue("");
    await expect(end).toHaveValue("");
    await expect(button(page,"加入预览")).toBeDisabled();
    await option.selectOption("lunch");
    await start.fill("12:25");
    await option.selectOption("walk");
    await option.selectOption("lunch");
    await expect(start).toHaveValue("12:25");
    await expect(day(page,5)).toContainText("未安排");
    await button(page,"加入预览").click();
    await expect(day(page,5)).toContainText("12:25–12:45");
    await expect(page.locator("#week-preview")).toContainText("7 天有安排");
    const after = (await read()).calendar!;
    expect(after.drafts).toEqual(saved.drafts);
    expect(after.published).toEqual([]);
  } finally { await srv.close(); }
});
