import { expect, test, type Page } from "@playwright/test";
import { ASSESS_FORMAT, buildAssessmentRecord, buildReviewRecord, DECLARATION } from "@yangxia/course-core";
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

async function fixture(page: Page, srv: Awaited<ReturnType<typeof startLiveTestServer>>, startDate = "2026-11-02", isManaged = false) {
  await init(page, srv);
  const answers = { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
  const intake = await api(page, "/api/intake/form", answers);
  const screening = Object.fromEntries((intake.form.screening.items as string[]).map(key => [key, "否"]));
  const created = await createByApi(page, api, "/api/profiles/from-intake", {
    isManaged,
    input: { answers: { ...answers, screening, conditions: { 高血压: false } }, startDate, timezone: "Asia/Shanghai",
      wake: "07:00", code: "周历样例", birth: "1995-05", body: "不记", choices: ["table-row"] },
    initialAssessment: { schema: ASSESS_FORMAT, date: startDate, kind: "入门", base: 0,
      tests: [{ id: "pushup-test", level: 2, value: 8 }] },
  });
  const path = "/api/profiles/" + created.id;
  const read = () => api<ScheduleResponse>(page, path + "/schedule");
  return { path, read };
}

test("周三只加活动 · 保留午间，换选晚间，保留时段冲突，按日仅存草稿再发布", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const {path,read} = await fixture(page,srv);
    const start = await read(), date = "2026-11-04";
    await api(page,path+"/calendar",{action:"publish",date:start.date,expectedVersion:start.version,
      templateHash:start.templateHash,pilotRevision:1,entries:[
        {date,kind:"recovery",relaxId:"lunch",start:"12:40",end:"12:55"},
        {date,kind:"recovery",relaxId:"walk",start:"20:00",end:"20:20"},
      ]});
    const published=(await read()).calendar!.published;
    await page.setViewportSize({width:320,height:750});
    await page.reload();
    await day(page,4).click();
    const detail=page.getByRole("region",{name:"当天安排"});
    await expect(detail).toContainText("没有主课");
    await expect(detail).toContainText("再加时段");
    await expect(button(page,"添加午餐后散步")).toHaveCount(0);
    await button(page,"换选正念散步").click();
    const picker=page.getByRole("group",{name:/周三 · 选活动/});
    await expect(picker).toContainText("午餐后散步保留");
    await expect(picker).toContainText("晚餐后散步将换下");
    await expect(page.getByLabel("补活动开始时间")).toHaveValue("20:00");
    await button(page,"取消选择").click();
    await expect(day(page,4)).not.toContainText("正念");
    await day(page,4).click();
    await button(page,"换选正念散步").click();
    await button(page,"确认换选，加入预览").click();
    await day(page,4).click();
    await button(page,"添加全身拉伸").click();
    await page.getByLabel("补活动开始时间").fill("20:15");
    await page.getByLabel("补活动结束时间").fill("20:29");
    await expect(picker).toContainText("正念散步和全身拉伸时间重叠");
    await expect(button(page,"加入预览")).toBeDisabled();
    await page.getByLabel("补活动开始时间").fill("20:35");
    await page.getByLabel("补活动结束时间").fill("20:47");
    await button(page,"加入预览").click();
    await day(page,4).click();
    await button(page,"换选慢骑").click();
    await expect(picker).toContainText("至少预留 20 分钟");
    await button(page,"取消选择").click();
    await day(page,4).click();
    await button(page,"全身拉伸改时").click();
    await expect(page.getByLabel("全身拉伸开始时间",{exact:true})).toBeFocused();
    await button(page,"只保存当天草稿").click();
    await button(page,"确认保存草稿").click();
    await expect(page.getByText("已保存草稿，未发布到手机。")).toBeVisible();
    expect((await read()).calendar!.published).toEqual(published);
    await day(page,4).click();
    await expect(detail).toContainText("已存草稿 · 尚未发布");
    await button(page,"按日发布").click();
    const confirm=page.getByRole("region",{name:"核对调整"});
    await expect(confirm).toContainText("原样保留 · 12:40–12:55 午餐后散步");
    await expect(confirm).toContainText("撤下原时段 · 20:00–20:20 晚餐后散步");
    await expect(confirm).toContainText("本次新增 · 20:00–20:20 正念散步、20:35–20:47 全身拉伸");
    await button(page,"确认发布").click();
    await expect(page.getByText("已发布日期安排")).toBeVisible();
    const pickup=page.getByRole("status").filter({hasText:"已发布日期安排"});
    await expect(pickup).toContainText("本次撤下 · 2026-11-04 20:00–20:20 晚餐后散步");
    await expect(pickup).toContainText(/本次调整 · 2026-11-04 20:00–20:20 .*正念散步/);
    await expect(pickup).toContainText("本次调整 · 2026-11-04 20:35–20:47 全身拉伸");
    await expect(pickup).toContainText("原样保留 · 2026-11-04 12:40–12:55 午餐后散步");
    const result=(await read()).calendar!;
    expect(result.published).toContainEqual(published.find(e=>e.relaxId==="lunch"));
    expect(result.published.map(e=>e.relaxId).sort()).toEqual(["lunch","mindful","stretch"]);
    expect(result.drafts).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth+1)).toBe(true);
  } finally { await srv.close(); }
});

for (const mode of ["发布成功", "丢回执后只读核对", "代管发布"]) test("只撤下周三晚间散步，保留午间 · " + mode, async ({ page }) => {
  const managed = mode === "代管发布", lost = mode === "丢回执后只读核对";
  const srv = await startLiveTestServer();
  try {
    const { path, read } = await fixture(page, srv, undefined, managed);
    const start = await read(), date = "2026-11-04";
    const lunch = { date, kind: "recovery", relaxId: "lunch", start: "12:40", end: "12:55" };
    const evening = { date, kind: "recovery", relaxId: "walk", start: "20:00", end: "20:20" };
    await api(page, path + "/calendar", { action: "publish", date: start.date, expectedVersion: start.version,
      templateHash: start.templateHash, pilotRevision: 1, entries: [lunch, evening, { ...evening, date: "2026-11-05" }] });
    const before = await read();
    await page.reload();
    await day(page, 4).click();
    const detail = page.getByRole("region", { name: "当天安排" });
    await detail.getByRole("checkbox", { name: "晚餐后散步", exact: true }).uncheck();
    await expect(detail.getByRole("checkbox", { name: "午餐后散步", exact: true })).toBeChecked();
    await button(page, "按日发布").click();
    const confirm = page.getByRole("region", { name: "核对调整" });
    await expect(confirm).toContainText("撤下原时段 · 20:00–20:20 晚餐后散步");
    await expect(confirm).toContainText("原样保留 · 12:40–12:55 午餐后散步");
    let requests = 0;
    await page.route("**" + path + "/calendar", async route => {
      requests++;
      if (!lost) return route.continue();
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    });
    await button(page, "确认发布").click();
    const pickup = page.getByRole("status").filter({ hasText: "已发布日期安排" });
    if (lost) {
      await expect(page.getByText(/发布待核对 · 2026-11-04/)).toBeVisible();
      await expect(pickup).toHaveCount(0);
      await button(page, "重新读取并检查").click();
      await expect(pickup).toContainText("不能确认是否由上次提交产生");
    }
    await expect(pickup.getByText("本次撤下 · 2026-11-04 20:00–20:20 晚餐后散步", { exact: true })).toBeVisible();
    await expect(pickup).toContainText("原样保留 · 2026-11-04 12:40–12:55 午餐后散步");
    await expect(pickup).not.toContainText(/本次调整 ·|本次撤下 · 2026-11-04 12:40|2026-11-05 20:00/);
    await expect(pickup).toContainText(/查看后续安排.*到当天再刷新/);
    if (managed) {
      await expect(pickup).toContainText("还要在原手机取回");
      await expect(pickup).not.toContainText("手机还没连接");
      await expect(pickup.getByRole("button", { name: "去本档案的手机绑定入口" })).toHaveCount(0);
    }
    expect(requests).toBe(1);
    const after = await read();
    expect(after.version).toBe(before.version + 1);
    expect(after.calendar!.published).toEqual(before.calendar!.published.filter(item => item.date !== date || item.relaxId !== "walk"));
  } finally { await srv.close(); }
});

test("代管只发布今天或只撤下未来安排，回执不引导查看不存在的后续", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, read } = await fixture(page, srv, undefined, true);
    const start = await read(), date = "2026-11-04";
    await api(page, path + "/calendar", { action: "publish", date: start.date, expectedVersion: start.version,
      templateHash: start.templateHash, pilotRevision: 1, entries: [
        { date, kind: "recovery", relaxId: "walk", start: "20:00", end: "20:20" },
      ] });
    await page.reload();
    const pickup = page.getByRole("status").filter({ hasText: "已发布日期安排" });
    await day(page, 2).click();
    await button(page, "添加午餐后散步").click();
    await page.getByLabel("补活动开始时间").fill("12:40");
    await page.getByLabel("补活动结束时间").fill("12:55");
    await button(page, "加入预览").click();
    await day(page, 2).click();
    await button(page, "按日发布").click();
    await button(page, "确认发布").click();
    await expect(pickup).toContainText("2026-11-02 12:40–12:55 午餐后散步");
    await expect(pickup).not.toContainText(/查看后续安排|到当天再刷新|手机还没连接|手机绑定入口/);
    await day(page, 4).click();
    await button(page, "当天留空").click();
    await button(page, "按日发布").click();
    await button(page, "确认发布").click();
    await expect(pickup).toContainText("本次撤下 · 2026-11-04 20:00–20:20 晚餐后散步");
    await expect(pickup).not.toContainText(/查看后续安排|到当天再刷新|手机还没连接|手机绑定入口/);
    expect((await read()).calendar!.published.map(item => item.date)).toEqual([start.date]);
  } finally { await srv.close(); }
});

test("按日发布失联 · 切日只读，断网结束核对仍保留原请求，主动结束不自动重发",async({page})=>{
  const srv=await startLiveTestServer();
  try {
    const {path,read}=await fixture(page,srv);
    await page.reload();
    await day(page,4).click();
    await button(page,"添加午餐后散步").click();
    await page.getByLabel("补活动开始时间").fill("12:40");
    await page.getByLabel("补活动结束时间").fill("12:55");
    await button(page,"加入预览").click();
    await day(page,4).click();
    let requests=0;
    await page.route("**"+path+"/calendar",route=>{requests++;return route.abort();});
    await button(page,"按日发布").click();
    await button(page,"确认发布").click();
    await expect(page.getByText(/发布待核对 · 2026-11-04/)).toBeVisible();
    let warning="";
    page.once("dialog",dlg=>{warning=dlg.message();return dlg.dismiss();});
    await button(page,"家庭与档案").click();
    expect(warning).toContain("离开会丢失本页核对信息");
    page.once("dialog",dlg=>{warning=dlg.message();return dlg.dismiss();});
    await button(page,"退出").click();
    expect(warning).toContain("退出登录");
    await expect(page.getByText(/发布待核对 · 2026-11-04/)).toBeVisible();
    const wouldWarn=()=>page.evaluate(()=>!window.dispatchEvent(new Event("beforeunload",{cancelable:true})));
    expect(await wouldWarn()).toBe(true);
    await day(page,5).click();
    const pending=page.getByRole("group",{name:"核对原请求"});
    await expect(pending).toContainText("还有其他日期待核对 · 2026-11-04");
    await expect(button(page,"按日发布")).toBeDisabled();
    await day(page,4).click();
    await expect(pending).toContainText("原请求 · 12:40–12:55 午餐后散步");
    await button(page,"只核对原请求").click();
    await expect(page.getByText(/重读后仍不能核实上一次发布/)).toBeVisible();
    await page.route("**"+path+"/schedule",route=>route.abort(),{times:1});
    page.once("dialog",dlg=>dlg.accept());
    await button(page,"结束本次核对").click();
    await expect(page.getByText(/本周课程未能读取/)).toBeVisible();
    await expect(page.getByText(/发布待核对 · 2026-11-04/)).toBeVisible();
    page.once("dialog",dlg=>dlg.accept());
    await button(page,"结束本次核对").click();
    await expect(page.getByText(/已结束本次核对，仍未确认/)).toBeVisible();
    // 结束核对仍有未保存预览，离开或关页前要再次提醒。切日查看不丢失时间。
    expect(await wouldWarn()).toBe(true);
    page.once("dialog",dlg=>{warning=dlg.message();return dlg.dismiss();});
    await button(page,"家庭与档案").click();
    expect(warning).toContain("周课表有未保存的修改");
    await day(page,5).click();
    await day(page,4).click();
    await expect(page.getByLabel("午餐后散步开始时间",{exact:true})).toHaveValue("12:40");
    expect(requests).toBe(1);
    expect((await read()).calendar!.published).toEqual([]);
    await page.unroute("**"+path+"/calendar");
    await button(page,"只保存当天草稿").click();
    await button(page,"确认保存草稿").click();
    await expect(page.getByText("已保存草稿，未发布到手机。")).toBeVisible();
    expect((await read()).calendar!.drafts).toEqual([
      {date:"2026-11-04",kind:"recovery",relaxId:"lunch",start:"12:40",end:"12:55"},
    ]);
    expect(await wouldWarn()).toBe(false);
    await button(page,"家庭与档案").click();
    await expect(button(page,"家庭与档案")).toHaveAttribute("aria-current","page");
  } finally {await srv.close();}
});

for (const outcome of ["原发布未到", "草稿已存", "失去权限", "授权更新", "登录失效", "等待超时", "服务不可达"]) {
  test("周课表丢回执后切回原标签 · " + outcome + "，重新核权不重发", async ({page}) => {
    const srv = await startLiveTestServer();
    try {
      if (outcome === "等待超时") await page.clock.install();
      const {path} = await fixture(page, srv);
      await page.reload();
      const stored = () => page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
      const before = await stored();
      await day(page, 5).click();
      await button(page, "当天留空").click();
      await day(page, 4).click();
      await button(page, "添加午餐后散步").click();
      await page.getByLabel("补活动开始时间").fill("12:40");
      await page.getByLabel("补活动结束时间").fill("12:55");
      await button(page, "加入预览").click();
      await day(page, 4).click();
      const save = outcome === "草稿已存" || outcome === "服务不可达";
      let writes = 0;
      await page.route("**" + path + "/calendar", async route => {
        writes++;
        if (save) expect((await route.fetch()).ok()).toBe(true);
        await route.abort("internetdisconnected");
      });
      await button(page, save ? "只保存当天草稿" : "按日发布").click();
      await button(page, save ? "确认保存草稿" : "确认发布").click();
      await expect(page.getByText(/(草稿|发布)待核对 · 2026-11-04/)).toBeVisible();
      const shell = page.locator(".app-shell");
      const blockedReads: string[] = [];
      let checked = false;
      page.on("request", req => {
        if (!checked && req.url().includes(path + "/")) blockedReads.push(req.url());
      });
      if (outcome !== "服务不可达") await page.context().setOffline(true);
      else await page.route("**/api/profiles", route => route.abort("connectionfailed"), {times: 1});
      await page.evaluate(() => {
        window.dispatchEvent(new Event("blur"));
        window.dispatchEvent(new Event("focus"));
      });
      if (outcome !== "服务不可达") {
        await expect(page.getByText(/页面已遮挡/)).toBeVisible();
        await expect(shell).toBeHidden();
        await expect(button(page, "重新读取并检查")).toBeHidden();
        expect(await page.locator("body").innerText()).not.toMatch(/周历样例|2026-11-04|12:40/);
        expect(await stored()).toBe(before);
        if (outcome === "失去权限") srv.retainHistory(path.split("/").at(-1)!);
        if (outcome === "授权更新") await page.route("**/api/profiles", async route => {
          const response = await route.fetch(), json = await response.json();
          json.profiles[0].grantId = "new-grant";
          await route.fulfill({ response, json });
        }, { times: 1 });
        if (outcome === "登录失效") await page.context().clearCookies();
        if (outcome === "等待超时") await page.clock.fastForward(31000);
        else {
          page.on("response", res => {
            if (res.url().endsWith("/api/profiles") && res.ok()) checked = true;
          });
          await page.context().setOffline(false);
        }
      }
      if (outcome === "草稿已存" || outcome === "原发布未到") {
        await expect(shell).toBeVisible();
        await expect(day(page, 5)).toContainText("未保存");
        if (save) {
          await expect(page.getByText("已核对草稿，未发布到手机。")).toBeVisible();
          await expect(day(page, 4)).toContainText("已存草稿");
        } else {
          await expect(page.getByText(/重读后仍不能核实上一次发布/)).toBeVisible();
          await day(page, 4).click();
          await expect(page.getByRole("group", {name:"核对原请求"})).toContainText("原请求 · 12:40–12:55 午餐后散步");
          await expect(button(page, "按日发布")).toBeDisabled();
        }
      } else {
        await expect(button(page, "重新进入")).toBeVisible();
        await expect(shell).toHaveCount(0);
        const alert = page.getByRole("alert");
        await expect(alert).toContainText(/未保存的修改.*可能丢失.*排课中心 → 周课表.*已发布的安排和已存草稿.*请勿重复提交/);
        if (outcome === "授权更新") {
          // 同一次换权可经广播和存储事件再次通知，不能冲掉原页关闭时的通用核对路径。
          await page.evaluate(() => {
            window.dispatchEvent(new StorageEvent("storage", { key: "yangxia-identity-change" }));
            window.dispatchEvent(new Event("yangxia-identity-change"));
          });
          await expect(alert).toContainText("登录状态已变，请重新核实。");
          await expect(alert).toContainText(/未保存的修改.*可能丢失.*排课中心 → 周课表.*请勿重复提交/);
          await expect(shell).toHaveCount(0);
        }
        await expect(alert).not.toContainText(/周历样例|2026-11-04|12:40/);
        if (outcome === "服务不可达") {
          checked = true;
          await button(page, "重新进入").click();
          await expect(day(page, 4)).toContainText("已存草稿");
          await expect(day(page, 5)).not.toContainText("未保存");
        }
      }
      expect(blockedReads).toEqual([]);
      expect(writes).toBe(1);
      expect(await stored()).toBe(before);
    } finally { await srv.close(); }
  });
}

test("跨自然周再次点正念散步 · 保留显式选择，不带上周时段",async({page})=>{
  const srv=await startLiveTestServer();
  try {
    // 周二开周。周六、周日和下周一都在同一已放行的训练周。
    srv.setNow(new Date("2026-11-03T03:00:00Z"));
    const {read}=await fixture(page,srv,"2026-11-03");
    srv.setNow(new Date("2026-11-07T10:15:00Z"));
    await page.reload();
    const option=page.getByLabel("要加入的活动");
    const start=page.getByLabel("补活动开始时间"),end=page.getByLabel("补活动结束时间");
    await day(page,7).click();
    await button(page,"添加正念散步").click();
    await expect(option).toHaveValue("mindful");
    await start.fill("20:00");
    await end.fill("20:20");
    await button(page,"加入预览").click();
    await day(page,8).click();
    await button(page,"添加正念散步").click();
    await expect(option).toHaveValue("mindful");
    await expect(start).toHaveValue("20:00");
    await expect(end).toHaveValue("20:20");
    await button(page,"取消选择").click();
    await day(page,9).click();
    await button(page,"添加正念散步").click();
    await expect(option).toHaveValue("mindful");
    await expect(start).toHaveValue("");
    await expect(end).toHaveValue("");
    await expect(button(page,"加入预览")).toBeDisabled();
    await start.fill("19:30");
    await end.fill("19:50");
    await button(page,"加入预览").click();
    await expect(day(page,9)).toContainText("正念散步");
    expect((await read()).calendar!.published).toEqual([]);
  } finally {await srv.close();}
});

for (const action of ["存草稿","发布","改期"]) test("跨日核对原请求 · "+action+"失联后仍展示原时段，不移到今天",async({page})=>{
  const srv=await startLiveTestServer();
  try {
    srv.setNow(new Date("2026-11-02T15:30:00Z"));
    const {path,read}=await fixture(page,srv);
    const first=await read(),date="2026-11-02";
    if (action==="改期") {
      await api(page,path+"/calendar",{action:"publish",expectedVersion:first.version,date,
        templateHash:first.templateHash,pilotRevision:1,entries:[
          {date,kind:"recovery",relaxId:"lunch",start:"12:40",end:"12:55"},
          {date,kind:"formal",day:"C",start:"15:00",end:"18:00"},
        ]});
    }
    await page.reload();
    let requests=0;
    await page.route("**"+path+"/calendar",route=>{requests++;return route.abort();});
    if (action==="改期") {
      await button(page,"今天的课改日期").click();
      await button(page,"11/03 周二").click();
      let warning="";
      page.once("dialog",dlg=>{warning=dlg.message();return dlg.dismiss();});
      await button(page,"家庭与档案").click();
      expect(warning).toContain("周课表有未保存的修改");
      await button(page,"核对两天的安排").click();
      await button(page,"确认改这两天并发布").click();
    } else {
      await day(page,2).click();
      await button(page,"添加午餐后散步").click();
      await page.getByLabel("补活动开始时间").fill("12:40");
      await page.getByLabel("补活动结束时间").fill("12:55");
      await button(page,"加入预览").click();
      await day(page,2).click();
      await button(page,action==="存草稿" ? "只保存当天草稿" : "按日发布").click();
      await button(page,action==="存草稿" ? "确认保存草稿" : "确认发布").click();
    }
    await expect(page.getByText("尚未确认操作结果")).toBeVisible();
    await day(page,2).click();
    await expect(page.getByRole("group",{name:"核对原请求"})).toContainText("12:40–12:55 午餐后散步");
    srv.setNow(new Date("2026-11-02T16:05:00Z"));
    await button(page,"重新读取并检查").click();
    const original=page.getByRole("group",{name:"原日期与请求内容"});
    await expect(original).toContainText("2026-11-02 · 12:40–12:55 午餐后散步");
    await expect(original).toContainText("旧日安排不会自动改到今天");
    await expect(day(page,2)).toHaveCount(0);
    await expect(page.getByText(/可点日期查看/)).toHaveCount(0);
    if (action==="改期") await expect(original).toContainText("2026-11-03 · 15:00–18:00 背部与手臂");
    if (action==="存草稿") {
      await expect(original).toContainText("草稿不会发到手机，请在本页点「重新读取并检查」");
      await expect(original).not.toContainText("请在原手机核对");
    } else await expect(original).toContainText("请在原手机核对已取回的安排或历史记录");
    page.once("dialog",dlg=>dlg.accept());
    await button(page,"结束本次核对").click();
    await expect(page.getByText(/已结束本次核对，仍未确认/)).toBeVisible();
    await expect(original).toHaveCount(0);
    await expect(day(page,3)).not.toContainText("午餐后散步");
    expect(requests).toBe(1);
    const after=(await read()).calendar!;
    expect(after.drafts).toEqual([]);
    expect(after.published.filter(e=>e.date==="2026-11-03")).toEqual([]);
  } finally {await srv.close();}
});

test("原机已办午间活动 · 保留原时段，旧草稿不覆盖，限时只改剩余项",async({page,request})=>{
  const srv=await startLiveTestServer();
  try {
    const {path,read}=await fixture(page,srv);
    const first=await read(),date=first.date!,profileId=first.profileId;
    const lunch={date,kind:"recovery",relaxId:"lunch",start:"12:40",end:"12:55"};
    const walk={date,kind:"recovery",relaxId:"walk",start:"20:00",end:"20:20"};
    await api(page,path+"/calendar",{action:"publish",expectedVersion:first.version,date,
      templateHash:first.templateHash,pilotRevision:1,entries:[lunch,walk]});
    const before=await read();
    await api(page,path+"/calendar",{action:"save",expectedVersion:before.version,date,
      templateHash:before.templateHash,pilotRevision:1,entries:[{...walk,start:"19:45"}]});
    const [noon,later]=before.calendar!.published;
    await page.reload();
    await day(page,2).click();
    await expect(page.getByRole("region",{name:"当天安排"})).toContainText("已存草稿 · 尚未发布");
    const headers={"X-YangXia-Identity":"1","X-YangXia-Calendar":"1","X-YangXia-Course":"4","X-YangXia-Activities":"1",
      "X-YangXia-Client":"android/3","Content-Type":"application/json"};
    const login=await request.post(srv.baseUrl+"/api/auth/login",
      {headers,data:{username:"admin",password:"AdminPass123!",kind:"mobile_account"}});
    expect(login.ok()).toBe(true);
    const {profiles}=await api(page,"/api/profiles");
    const grant=profiles.find((p:{id:string})=>p.id===profileId).grantId;
    const phone={...headers,"X-YangXia-Grant":grant,Authorization:"Bearer "+(await login.json()).token};
    async function action(assignmentId:string,action:string){
      const res=await request.post(srv.baseUrl+"/api/mobile/day-events",{ headers:phone,
        data:{profileId,activityAction:{date,assignmentId,action,expectedVersion:(await read()).version}} });
      expect(res.status()).toBe(200);
    }
    await action(noon.id,"skip");
    await action(later.id,"handoff");
    await button(page,"刷新").click();
    await expect(day(page,2)).toContainText("原时段已有记录，旧选择未采用");
    await day(page,2).click();
    await expect(button(page,"按日发布")).toBeDisabled();
    await expect(button(page,"发布本周安排")).toBeDisabled();
    const conflict=page.getByRole("group",{name:"已处理项目与旧选择冲突"});
    await expect(conflict).toContainText("12:40–12:55 午餐后散步");
    await expect(conflict).toContainText("19:45–20:20 晚餐后散步");
    await button(page,"保留原发布，重新核对剩余项").click();
    await expect(page.getByLabel("午餐后散步开始时间",{exact:true})).toBeDisabled();
    await expect(page.getByLabel("晚餐后散步开始时间",{exact:true})).toHaveValue("20:00");
    await page.getByLabel("晚餐后散步开始时间",{exact:true}).fill("19:55");
    await button(page,"按日发布").click();
    const confirm=page.getByRole("region",{name:"核对调整"});
    await expect(confirm).toContainText("原样保留 · 12:40–12:55 午餐后散步");
    await expect(button(page,"确认发布")).toBeDisabled();
    await confirm.getByRole("checkbox",{name:/放弃以上旧草稿/}).check();
    srv.setNow(new Date(date+"T03:10:00Z"));
    await button(page,"确认发布").click();
    await expect(day(page,2)).toContainText("已锁定");
    await day(page,2).click();
    await expect(button(page,"按日发布")).toBeDisabled();
    await expect(page.getByLabel("午餐后散步开始时间",{exact:true})).toHaveValue("12:40");
    const after=(await read()).calendar!;
    expect(after.published).toEqual([{...noon,activityState:"skipped"},later]);
    expect(after.drafts).toEqual([{...walk,start:"19:45"}]);
    // 重新从原手机交给网页。写入成功但响应丢失，即使再次超时也要能只读核对。
    await action(later.id,"handoff");
    await button(page,"刷新").click();
    await day(page,2).click();
    await expect(page.getByLabel("晚餐后散步开始时间",{exact:true})).toHaveValue("19:55");
    await button(page,"按日发布").click();
    await confirm.getByRole("checkbox",{name:/放弃以上旧草稿/}).check();
    let requests=0;
    await page.route("**"+path+"/calendar",async route=>{
      requests++;
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    });
    await button(page,"确认发布").click();
    await expect(page.getByText(/发布待核对 · 2026-11-02/)).toBeVisible();
    srv.setNow(new Date(date+"T03:20:00Z"));
    await button(page,"重新读取并检查").click();
    await expect(page.getByText(/已核对目前已发布的安排，不能确认是否由上次提交产生/)).toBeVisible();
    const pickup = page.getByRole("status").filter({hasText:"已发布日期安排"});
    await expect(pickup).toContainText("本次撤下 · 2026-11-02 20:00–20:20 晚餐后散步");
    await expect(pickup).toContainText("本次调整 · 2026-11-02 19:55–20:20 晚餐后散步");
    await expect(pickup).toContainText("原样保留 · 2026-11-02 12:40–12:55 午餐后散步 · 已结束，未记完成");
    await expect(pickup).not.toContainText(/首项 · .*午餐后散步/);
    expect(requests).toBe(1);
    const current=(await read()).calendar!;
    expect(current.published[0]).toEqual({...noon,activityState:"skipped"});
    expect(current.published[1]).toMatchObject({...walk,start:"19:55"});
    expect(current.published[1].id).not.toBe(later.id);
    expect(current.drafts).toEqual([]);
    expect(current.locked).toContain(date);
  } finally {await srv.close();}
});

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
    const pickup = page.getByRole("status").filter({ hasText: "已发布日期安排" });
    await expect(pickup).toContainText(/查看后续安排.*到当天再刷新/);
    await expect(pickup).toContainText("请登记监护人取码");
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
    await expect(page.getByRole("status").filter({ hasText: "已发布日期安排" })).not.toContainText(/查看后续安排|到当天再刷新/);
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

async function weekTwo(page: Page, srv: Awaited<ReturnType<typeof startLiveTestServer>>) {
  srv.setNow(new Date("2026-10-26T03:00:00Z"));
  const { path, read } = await fixture(page, srv, "2026-10-26");
  srv.setNow(new Date("2026-11-02T03:00:00Z"));
  await api(page, "/api/auth/login", { username: "admin", password: "AdminPass123!", kind: "web" });
  const mastery = await api(page, path + "/assessments/form?kind=" + encodeURIComponent("培训"));
  const answers = { "tests.covered.value": true, "tests.breath.value": true, "tests.form.value": true, "tests.force.value": true };
  await api(page, path + "/assessments", { record: buildAssessmentRecord(mastery.form, answers, "2026-11-01") });
  const { form } = await api(page, path + "/reviews/form", { symptoms: false });
  await api(page, path + "/reviews", { startDate: form.start, week: 1, next: "advance", reviewMd: DECLARATION + "\n\n第 1 周",
    reviewJson: buildReviewRecord(form, { "habits.散步": 5, "habits.冥想": 5, trainings: 4, symptoms: false }) });
  return { path, read };
}

const rising = "有高血压（包括吃药控制住的）时，做完趴着、躺着的动作，先侧身坐起来，停两三口气再站起来。";

test("拉伸预览 · 第 2 周周三可先看整轮，保留午间和整套原记录，腿臀整理只随主课", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, read } = await weekTwo(page, srv);
    const start = await read(), date = "2026-11-04";
    expect(start.currentSegment?.week).toBe(2);
    await api(page, path + "/calendar", { action: "publish", expectedVersion: start.version, templateHash: start.templateHash,
      pilotRevision: 1, date: start.date, entries: [
        { date, kind: "recovery", relaxId: "lunch", start: "12:40", end: "12:55" },
        { date, kind: "recovery", relaxId: "stretch", start: "20:00", end: "20:20" },
      ] });
    const before = await read();
    await page.setViewportSize({ width: 320, height: 820 });
    await page.reload();
    const week = page.getByRole("region", { name: "按日期安排课程" });
    await expect(day(page, 4)).toContainText("主动恢复 · 动作计时约 12 分钟");
    await day(page, 4).click();
    const detail = week.getByRole("region", { name: "当天安排" });
    await detail.getByText("查看动作和示意图", { exact: true }).click();
    const guide = detail.locator(".stretch-details");
    await expect(guide.getByText(rising, { exact: true })).toBeVisible();
    await expect(guide.getByRole("button", { name: "查看原文的替代做法" })).toBeVisible();
    await expect(guide).toContainText("只做一部分不记整套");
    await expect(guide).toContainText("换站姿版");
    const chapters = guide.locator(".stretch-chapter > summary");
    await expect(chapters).toHaveText([/下肢灵活性 · 5 分钟/, /背部与手臂 · 3 分钟.*婴儿式/, /放松整理 · 两项共用 · 4 分钟.*猫牛式和婴儿式/]);
    await chapters.first().click();
    await expect(guide.getByText("股四头肌 · 每侧 30 秒")).toBeVisible();
    await expect(guide.getByText("先照文字做，再把左右对调。").first()).toBeVisible();
    await chapters.last().click();
    await expect(guide.getByText(/两项合计 4 分钟，自行换项/)).toBeVisible();
    await expect(guide).not.toContainText("收尾深呼吸");
    await expect(guide.getByRole("figure", { name: "股四头肌动作示意" })).toBeVisible();
    const closing = guide.locator(".stretch-chapter").last();
    await expect(closing.getByRole("figure", { name: "猫牛式动作示意" })).toBeVisible();
    await expect(closing.locator("strong")).toHaveText("猫牛式");
    await expect(closing).toContainText("四足跪姿");
    await expect(closing).toContainText("吸气塌腰抬头、呼气弓背低头");
    await closing.getByRole("button", { name: "看示范" }).click();
    await closing.getByRole("button", { name: "婴儿式", exact: true }).click();
    await expect(closing.getByRole("figure", { name: "婴儿式动作示意" })).toBeVisible();
    await expect(closing.locator("strong")).toHaveText("婴儿式");
    await expect(closing).toContainText("跪坐，上身趴下双臂前伸");
    await expect(closing).toContainText("拉进去时呼气，停住时慢慢自然呼吸");
    await expect(closing).not.toContainText(/四足跪姿|照上一项|吸气塌腰|30 秒/);
    await expect(closing.getByRole("button", { name: "看示范" })).toBeVisible();
    await guide.getByRole("button", { name: "查看原文的替代做法" }).click();
    await expect(guide.getByRole("figure", { name: /跪姿|^猫牛式|婴儿式/ })).toHaveCount(0);
    await expect(guide.getByRole("figure", { name: "站姿猫牛式动作示意" })).toBeVisible();
    await expect(closing.locator("strong")).toHaveText("站姿猫牛式");
    await expect(closing).toContainText("双手扶长凳或桌沿、站着弯腰做");
    await expect(closing).toContainText("吸气塌腰抬头、呼气弓背低头");
    await expect(closing).not.toContainText(/四足跪姿|齐腰高的固定物|30 秒/);
    await guide.getByRole("button", { name: "背阔肌拉伸", exact: true }).click();
    await expect(closing.locator("strong")).toHaveText("背阔肌拉伸");
    await expect(closing).toContainText("双手抓住齐腰高的固定物");
    await expect(closing).toContainText("拉进去时呼气，停住时慢慢自然呼吸");
    await expect(closing).not.toContainText(/双手扶长凳|吸气塌腰|30 秒/);
    await expect(guide.getByRole("figure", { name: "背阔肌动作示意" })).toBeVisible();
    await expect(guide.getByRole("figure", { name: "站姿猫牛式动作示意" })).toHaveCount(0);
    await expect(guide).toContainText("站姿弓步");
    await chapters.nth(1).click();
    const middle = guide.locator(".stretch-chapter").nth(1);
    await expect(middle.getByText("背阔肌拉伸（替代） · 30 秒", { exact: true })).toBeVisible();
    await expect(middle.getByText("站姿穿针 · 每侧 30 秒", { exact: true })).toBeVisible();
    await expect(closing).not.toContainText("30 秒");
    await guide.getByRole("button", { name: "返回原动作示意" }).click();
    await expect(middle).not.toContainText("背阔肌拉伸（替代）");
    await expect(middle.getByRole("figure", { name: "婴儿式动作示意" })).toBeVisible();
    await chapters.nth(1).click();
    await expect(guide.getByRole("figure", { name: "猫牛式动作示意" })).toBeVisible();
    await expect(closing.locator("strong")).toHaveText("猫牛式");
    await expect(closing).not.toContainText("齐腰高的固定物");
    await expect(day(page, 4)).toContainText("已发布");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.setViewportSize({ width: 1376, height: 920 });
    await day(page, 5).click();
    await button(page, "添加全身拉伸").click();
    const picker = week.getByRole("group", { name: /周四 · 选活动/ });
    await picker.getByText("查看全身拉伸说明", { exact: true }).click();
    await expect(picker).toContainText("换姿和休息另留时间");
    await expect(picker.locator("figure")).toHaveCount(0);
    await expect(picker.getByText("查看动作和示意图")).toHaveCount(0);
    await button(page, "取消选择").click();
    const afterPreview = await read();
    expect(afterPreview.version).toBe(before.version);
    expect(afterPreview.calendar!.published).toEqual(before.calendar!.published);
    expect(afterPreview.calendar!.drafts).toEqual([]);
    await day(page, 2).click();
    await week.getByRole("combobox", { name: "正式课", exact: true }).selectOption("A");
    await expect(detail.locator(".stretch-details")).toHaveCount(0);
    const phone = week.getByRole("region", { name: "手机跟练预览" });
    await phone.getByRole("button", { name: "练后整理" }).click();
    await expect(phone).toContainText("腿臀训练 · 随课整理");
    await expect(phone.getByText(rising, { exact: true })).toBeVisible();
    await expect(phone).toContainText("动作计时约 4 分 10 秒");
    await phone.getByText("腿臀拉伸 ·", { exact: false }).first().click();
    await expect(phone.getByText("股四头肌 · 每侧 20 秒")).toBeVisible();
    await expect(phone).toContainText(/收尾深呼吸 · 50 秒/);
    await expect(phone).not.toContainText("两项共用");
    await expect(phone.getByRole("figure", { name: "股四头肌动作示意" })).toBeVisible();
    await day(page, 4).click();
    await button(page, "全身拉伸改时").click();
    const startField = page.getByLabel("全身拉伸开始时间", { exact: true });
    await startField.fill("20:01");
    await expect(detail.getByText("查看动作和示意图", { exact: true })).toHaveCount(0);
    await expect(detail.getByText("查看全身拉伸说明", { exact: true })).toBeVisible();
    await expect(detail.locator(".stretch-details figure")).toHaveCount(0);
    await startField.fill("20:00");
    await expect(detail.getByText("查看动作和示意图", { exact: true })).toBeVisible();
    // 临时将主课排到已有拉伸的日期，旧活动只能核对冲突，不能继续展示非训练日引导。
    await week.getByRole("combobox", { name: "正式课", exact: true }).selectOption("B");
    await week.getByRole("group", { name: "预览哪一项" }).getByRole("button", { name: "全身拉伸" }).click();
    await expect(phone).toContainText("请先核对当天安排");
    await expect(phone).not.toContainText("照第六章非训练日安排");
    await expect(detail.locator(".stretch-details")).toHaveCount(0);
    expect((await read()).version).toBe(before.version);
  } finally { await srv.close(); }
});

test("随课示意 · 热身备注、练前示例、手腕和随课整理只按本次课，半量和换课不借上一节", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { read } = await fixture(page, srv);
    const before = await read();
    await page.setViewportSize({ width: 320, height: 820 });
    await page.reload();
    await day(page, 2).click();
    const week = page.getByRole("region", { name: "按日期安排课程" });
    const lesson = week.getByRole("combobox", { name: "正式课", exact: true });
    const phone = week.getByRole("region", { name: "手机跟练预览" });
    const stage = (name: string) => phone.getByRole("button", { name, exact: true }).click();
    const figure = (name: string) => phone.getByRole("figure", { name: name + "动作示意", exact: true });
    const riseNote = phone.getByText(rising, { exact: true });
    async function checkCooldown() {
      await stage("练后整理");
      await phone.getByText("查看本次整理动作和示意图").click();
      await expect(riseNote).toBeVisible();
      await phone.getByText("收尾深呼吸 · 50 秒", { exact: true }).click();
      await expect(phone.getByText("鼻子慢慢吸气 4 秒 → 慢慢呼气 6 秒，吸完就呼、中间不停；连做 5 次，约 50 秒。", { exact: true })).toBeVisible();
      await expect(phone).not.toContainText("两项共用");
    }
    await lesson.selectOption("A");
    await phone.getByText("查看本次热身动作和示意图").click();
    await expect(riseNote).toHaveCount(0);
    const cat = phone.locator(".stretch-chapter").filter({ has: page.locator("summary").filter({ hasText: /^猫牛式$/ }) });
    await cat.locator("summary").click();
    await expect(figure("猫牛式")).toBeVisible();
    await stage("查看站姿猫牛式");
    await expect(figure("站姿猫牛式")).toBeVisible();
    await expect(figure("猫牛式")).toHaveCount(0);
    await expect(cat).toContainText("6 次。双手扶长凳或桌沿、站着弯腰做。先塌腰抬头、再弓背低头");
    await expect(cat).toContainText("吸气，塌腰抬头（约 2 秒）→ 呼气，弓背低头（约 2 秒）");
    await expect(cat).not.toContainText(/四足跪姿|膝盖下面|加 5 次/);
    await stage("返回原动作示意");
    await expect(cat).toContainText("6 次。四足跪姿");
    await expect(cat).toContainText("跪着膝盖还是疼，就换站姿版");
    await expect(figure("猫牛式")).toBeVisible();
    await expect(figure("站姿猫牛式")).toHaveCount(0);
    await phone.getByText("热身备注 · 侧向摆腿").click();
    await expect(figure("侧向摆腿")).toBeVisible();
    await stage("正式训练");
    await expect(figure("站姿猫牛式")).toHaveCount(0);
    await phone.getByText("练前看示意 · 死虫式").click();
    await expect(figure("死虫式")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await lesson.selectOption("B");
    await expect(figure("死虫式")).toHaveCount(0);
    await checkCooldown();
    await phone.getByText("手腕 · 20 秒", { exact: true }).click();
    await expect(figure("先让指尖朝前")).toBeVisible();
    await stage("适应了：指尖朝向膝盖");
    await expect(figure("适应了：指尖朝向膝盖")).toBeVisible();
    await lesson.selectOption("C");
    await phone.getByText("查看本次热身动作和示意图").click();
    await cat.locator("summary").click();
    await stage("查看站姿猫牛式");
    await expect(cat).toContainText("本次热身备注 · 猫牛式加 5 次");
    await expect(cat).not.toContainText(/四足跪姿|11 次/);
    await expect(cat.locator("figure")).toHaveCount(1);
    await stage("正式训练");
    await phone.getByText("练前看示意 · 俯卧 YTW").click();
    await expect(figure("俯卧 YTW")).toBeVisible();
    await checkCooldown();
    await phone.getByText("婴儿式 · 20 秒", { exact: true }).click();
    await expect(figure("婴儿式")).toBeVisible();
    await expect(figure("猫牛式")).toHaveCount(0);
    await lesson.selectOption("D");
    await expect(phone.getByText("查看本次热身动作和示意图")).toHaveCount(0);
    await checkCooldown();
    await expect(phone.locator(".stretch-chapter > summary").first()).toHaveText("髋屈肌 · 跪姿弓步 · 每侧 20 秒");
    await week.getByRole("checkbox", { name: /半量安排/ }).check();
    await stage("练后整理");
    await expect(phone).toContainText("本次半量跳过有氧");
    await expect(riseNote).toHaveCount(0);
    await expect(phone.locator("figure")).toHaveCount(0);
    expect((await read()).version).toBe(before.version);
  } finally { await srv.close(); }
});

test("拉伸预览 · 旧端无原件或共用段不符回到旧说明，拆课仍提示按实际部分整理", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path } = await fixture(page, srv);
    let legacy = false;
    await page.route("**" + path + "/schedule", async route => {
      const response = await route.fetch();
      const json = await response.json();
      if (legacy) delete json.calendar.stretchGuides;
      else {
        json.calendar.stretchGuides.rest.steps[9].seconds = 120;
        json.dayPreview.A.parts = [1, 2].map(n => ({ n, minutes: 20, moves: ["示例动作"], follow: [] }));
      }
      await route.fulfill({ response, json });
    });
    for (legacy of [false, true]) {
      await page.reload();
      const week = page.getByRole("region", { name: "按日期安排课程" });
      await day(page, 4).click();
      await expect(week.locator(".stretch-details")).toHaveCount(0);
      await week.getByRole("checkbox", { name: "全身拉伸", exact: true }).check();
      const phone = week.getByRole("region", { name: "手机跟练预览" });
      await phone.getByRole("button", { name: "独立恢复" }).click();
      await expect(phone).toContainText("照第六章非训练日安排");
      await expect(phone).not.toContainText("下肢灵活性");
      await day(page, 2).click();
      await week.getByRole("combobox", { name: "正式课", exact: true }).selectOption("A");
      await phone.getByRole("button", { name: "练后整理" }).click();
      if (legacy) await expect(phone).not.toContainText("腿臀训练 · 随课整理");
      else {
        await expect(phone).toContainText("腿臀训练 · 随课整理");
        await expect(phone).toContainText("每部分结束分别整理");
      }
      await expect(phone).toContainText("换站姿版");
    }
  } finally { await srv.close(); }
});

for (const draft of [false, true]) {
  test("周五恢复选修 · 换版后" + (draft ? "旧草稿" : "旧发布") + "只引导本人核对当前日期，不指向已撤下的图示", async ({ page }) => {
    const srv = await startLiveTestServer();
    try {
      const { read } = await weekTwo(page, srv);
      await page.setViewportSize({ width: 375, height: 740 });
      await page.reload();
      await day(page, 6).click();
      await button(page, "加入周五预览").click();
      const phone = page.getByRole("region", { name: "手机跟练预览" });
      const stage = phone.getByRole("button", { name: "恢复选修", exact: true });
      const link = page.getByText("查看选修动作和示意图", { exact: true });
      await stage.click();
      await expect(link).toBeVisible();
      await expect(phone).toContainText("点「查看选修动作和示意图」");
      await button(page, draft ? "只保存当天草稿" : "按日发布").click();
      await button(page, draft ? "确认保存草稿" : "确认发布").click();
      await expect(draft ? page.getByText("已保存草稿，未发布到手机。") :
        page.getByRole("status").filter({ hasText: "已发布日期安排" })).toBeVisible();
      // 仅改变合成服务的模板摘要。该成人成品原文未变，先前日历仍须重新核对。
      srv.earlierTeenReadiness();
      await button(page, "刷新").click();
      await button(page, "核对 11 月 6 日").click();
      const before = await read();
      expect(draft ? before.calendar?.outdatedDraftDates : before.calendar?.staleDates).toContain("2026-11-06");
      await expect(link).toHaveCount(0);
      await stage.click();
      await expect(phone).toContainText("排课中心顶部「刷新」");
      await expect(phone).toContainText(draft ? "2026-11-06 核对原安排和已存草稿" : "2026-11-06 核对原安排");
      await expect(phone).not.toContainText(/查看选修动作和示意图|查看全身拉伸说明|查看动作和示意图/);
      await expect(button(page, "刷新")).toBeVisible();
      await expect(page.getByRole("region", { name: "原安排与本次选择" })).toBeVisible();
      if (draft) await expect(page.getByText(/只想更新草稿/)).toBeVisible();
      expect((await read()).version).toBe(before.version);
    } finally { await srv.close(); }
  });
}

test("周五恢复选修 · 保留午晚两次散步，按日存稿、丢回执核对与单独撤下", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, read } = await weekTwo(page, srv);
    const start = await read(), date = "2026-11-06";
    await api(page, path + "/calendar", { action: "publish", expectedVersion: start.version, templateHash: start.templateHash,
      pilotRevision: 1, date: start.date, entries: [
        { date, kind: "recovery", relaxId: "lunch", start: "12:30", end: "12:45" },
        { date, kind: "recovery", relaxId: "walk", start: "19:10", end: "19:30" },
      ] });
    const before = await read();
    await page.setViewportSize({ width: 320, height: 820 });
    await page.reload();
    // 先等档案与周课表加载结束，再检验选项；连接和页面加载不算加入选修的一部分。
    await page.getByRole("region", { name: "按日期安排课程" }).waitFor();
    await expect(day(page, 6)).toContainText("可选 · 全身拉伸");
    await expect(day(page, 4)).not.toContainText("可选 · 全身拉伸");
    await day(page, 6).click();
    const choice = page.getByRole("region", { name: "周五恢复选修" });
    await choice.getByText("查看选修动作和示意图").click();
    await expect(choice).toContainText("两项共用 · 4 分钟");
    await choice.locator(".stretch-chapter > summary").first().click();
    await expect(choice.getByText("股四头肌 · 每侧 30 秒", { exact: true })).toBeVisible();
    const chapters = choice.locator(".stretch-chapter");
    await chapters.nth(1).locator("summary").click();
    await chapters.nth(2).locator("summary").click();
    await expect(chapters.nth(2).getByRole("figure", { name: "猫牛式动作示意" })).toBeVisible();
    await choice.getByRole("button", { name: "查看原文的替代做法" }).click();
    await expect(chapters.getByRole("figure", { name: /跪姿|穿针|婴儿式|^猫牛式/ })).toHaveCount(0);
    await expect(chapters.nth(0)).toContainText("站姿弓步");
    await expect(chapters.nth(1)).toContainText("站姿穿针");
    const single = chapters.nth(1).getByText("背阔肌拉伸（替代） · 30 秒", { exact: true });
    await expect(single).toBeVisible();
    await expect(chapters.nth(1).locator("summary")).toContainText("3 分钟");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await expect(chapters.nth(1).getByRole("figure", { name: "背阔肌动作示意" })).toHaveCount(2);
    const closing = chapters.nth(2);
    await expect(closing.getByRole("figure", { name: "站姿猫牛式动作示意" })).toBeVisible();
    await closing.getByRole("button", { name: "看示范", exact: true }).click();
    await closing.getByRole("button", { name: "背阔肌拉伸", exact: true }).click();
    await expect(closing.getByRole("figure", { name: "站姿猫牛式动作示意" })).toHaveCount(0);
    await expect(closing.getByRole("figure", { name: "背阔肌动作示意" })).toBeVisible();
    await expect(closing.getByRole("button", { name: "看示范", exact: true })).toBeVisible();
    await expect(closing).not.toContainText("30 秒");
    await expect(chapters.nth(2)).toContainText("两项共用 4 分钟");
    await expect(chapters.nth(2)).not.toContainText("四足跪姿");
    await expect(single).toBeVisible();
    await choice.getByRole("button", { name: "返回原动作示意" }).click();
    await expect(single).toHaveCount(0);
    await expect(chapters.nth(1).getByRole("figure", { name: "婴儿式动作示意" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await button(page, "加入周五预览").click();
    await expect(day(page, 6)).toContainText("全身拉伸 · 恢复选修");
    await expect(page.getByLabel("全身拉伸 · 恢复选修开始时间")).toBeDisabled();
    await expect(page.locator("#week-preview")).toContainText("恢复选修 1 节");
    await expect(page.locator("#week-preview")).toContainText("独立恢复 2 项");
    expect((await read()).version).toBe(before.version);
    await button(page, "只保存当天草稿").click();
    await button(page, "确认保存草稿").click();
    await expect(page.getByText("已保存草稿，未发布到手机。")).toBeVisible();
    await day(page, 6).click();
    await button(page, "按日发布").click();
    const confirm = page.getByRole("region", { name: "核对调整" });
    await expect(confirm).toContainText("本次新增 · 20:00–20:20 全身拉伸 · 恢复选修");
    await expect(confirm).not.toContainText("没有正式课");
    let requests = 0;
    await page.route("**" + path + "/calendar", async route => {
      requests++;
      expect(route.request().headers()["x-yangxia-recovery"]).toBe("1");
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    }, { times: 1 });
    await button(page, "确认发布").click();
    await expect(page.getByText(/发布待核对 · 2026-11-06/)).toBeVisible();
    await button(page, "重新读取并检查").click();
    const pickup = page.getByRole("status").filter({ hasText: "已发布日期安排" });
    await expect(pickup).toContainText("不能确认是否由上次提交产生");
    await expect(pickup).toContainText("1 节恢复选修，2 项独立活动");
    await expect(pickup).toContainText("恢复选修需要本人账号");
    await expect(pickup).toContainText("扫码绑定不能开始这节选修");
    await expect(pickup.getByText("手机还没连接")).toHaveCount(0);
    await expect(pickup.getByRole("button", { name: "去本档案的手机绑定入口" })).toHaveCount(0);
    await expect(pickup).not.toContainText("本次只发布了独立活动");
    await expect(pickup).toContainText("原样保留 · 2026-11-06 19:10–19:30 晚餐后散步");
    expect(requests).toBe(1);
    await day(page, 6).click();
    await button(page, "移除这节选修").click();
    await button(page, "按日发布").click();
    await expect(confirm).toContainText("撤下原时段 · 20:00–20:20 全身拉伸 · 恢复选修");
    await button(page, "确认发布").click();
    await expect(pickup).toContainText("本次撤下 · 2026-11-06 20:00–20:20 全身拉伸 · 恢复选修");
    expect((await read()).calendar!.published).toEqual(before.calendar!.published);
  } finally { await srv.close(); }
});
