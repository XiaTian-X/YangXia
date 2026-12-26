// 阶段 4 网页管理端端到端测试（桌面 1440×900 + 平板 820×1180）：
// 覆盖首次初始化、无大模型全流程闭环（分步建档/扫码本地 SVG 二维码/评估/计划单/排课发布/菜单红线/模板阅读）、
// Agent SSE 流式回复 + 高危两阶段确认卡、管理员加密配置与备份导出，并强断言 0 外部网络请求。
import { existsSync, statSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { DECLARATION } from "@yangxia/course-core";
import { startLiveTestServer } from "./server.ts";
import { api, mockRecipient } from "./api.ts";
import { createProfileByWizard, readNotice } from "./wizard.ts";
import { DECLARATION_TEXT } from "../src/types.ts";

test("风险告知只在普通登录和系统管理收起，原站点核对、录音管理和助手接收方仍可见", async ({page}) => {
  const srv = await startLiveTestServer();
  const summary = page.locator("summary").filter({ hasText: "使用说明与风险告知" });
  const declaration = page.getByText(DECLARATION_TEXT, {exact: true});
  try {
    await page.setViewportSize({width: 390, height: 844});
    await page.goto(srv.baseUrl + "/#/open");
    await expect(page.getByRole("heading", {name: "请核对原站点"})).toBeVisible();
    await expect(declaration).toBeVisible();
    await page.goto("about:blank");
    await page.goto(srv.baseUrl);
    await expect(summary).toHaveCount(0);
    await expect(declaration).toBeVisible();
    await page.getByLabel("初始化口令").fill(srv.setupCode);
    await page.locator('input[name="password"]').fill("AdminPass123!");
    await page.locator('input[name="confirmPassword"]').fill("AdminPass123!");
    await mockRecipient(page);
    await page.getByRole("button", {name: "创建管理员并进入"}).click();
    await expect(page.getByRole("heading", {name: "尚未建立或选择档案"})).toBeVisible();
    await expect(declaration).toBeVisible();
    await page.getByRole("button", {name: "更多", exact: true}).click();
    await page.getByRole("dialog", {name: "更多"}).getByRole("button", {name: "系统管理"}).click();
    await expect(summary).toBeVisible();
    await expect(declaration).toBeHidden();
    await expect(page.getByText(/助手接收方为「模拟服务」/)).toBeVisible();
    await page.getByRole("button", {name: "管理跟练声音"}).click();
    await expect(page.getByRole("region", {name: "跟练声音"}).getByText(DECLARATION_TEXT, {exact: true})).toBeVisible();
    await page.getByRole("button", {name: "收起跟练声音"}).click();
    await expect(declaration).toBeHidden();
    await summary.press("Enter");
    await expect(declaration).toBeVisible();
    await page.goto("about:blank");
    await page.context().clearCookies();
    await page.goto(srv.baseUrl);
    await expect(summary).toBeVisible();
    await expect(declaration).toBeHidden();
    await summary.press("Space");
    await expect(declaration).toBeVisible();
    for (const hash of ["#/open", "#/reschedule"]) {
      await page.goto("about:blank");
      await page.goto(srv.baseUrl + "/" + hash);
      await expect(page.getByRole("heading", {name: "登录家庭排课台"})).toBeVisible();
      await expect(summary).toHaveCount(0);
      await expect(declaration).toBeVisible();
    }
  } finally { await srv.close(); }
});

test("桌面 1440×900 与平板 820×1180：无大模型全闭环 + Agent SSE 确认卡 + 0 外部请求", async ({ page }) => {
  const srv = await startLiveTestServer();
  const externalRequests: string[] = [];

  page.on("request", (req) => {
    const url = req.url();
    if (url.startsWith("blob:") || url.startsWith("data:")) return;
    if (!url.startsWith(srv.baseUrl)) {
      externalRequests.push(url);
    }
  });

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(srv.baseUrl);

    // 1. 首次初始化管理员
    await expect(page.getByRole("heading", { name: "首次初始化管理员" })).toBeVisible();
    await expect(page.getByText("未经专业审核，不是医学建议，不能替代医生的判断")).toBeVisible();
    // 初始化口令：没带、带错都进不去；口令文件只有本机能读，用过就删
    expect(statSync(srv.setupPath).mode & 0o777).toBe(0o600);
    await page.locator('input[name="password"]').fill("AdminPass123!");
    await page.locator('input[name="confirmPassword"]').fill("AdminPass123!");
    await page.locator('input[name="setupCode"]').fill("WRONG-CODE-0000");
    await page.getByRole("button", { name: "创建管理员并进入" }).click();
    await expect(page.getByRole("alert")).toContainText("初始化口令不对");
    await page.locator('input[name="setupCode"]').fill(srv.setupCode.toLowerCase());
    await page.getByRole("button", { name: "创建管理员并进入" }).click();
    await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
    expect(existsSync(srv.setupPath)).toBe(false);

    // 2. 家庭与档案：分步建档向导（不预选、不预填；入门评估在向导最后一步一起交）
    await page.getByRole("button", { name: "去建档" }).click();
    await createProfileByWizard(page, {
      code: "小夏E2E",
      stage: "18–39 岁",
      venue: "家里有 2.5kg 哑铃和动感单车",
      product: "18-39岁-居家版",
      conditions: [["有没有高血压", "否"]],
      gear: ["桌下反向划船"],
      birth: "1995-05",
      body: "不记",
      wake: "07:00",
      startDate: "2026-11-02",
      entry: async (pg) => {
        await pg.getByRole("group", { name: "最近 3 个月平均每周几天力量练习" }).getByRole("button", { name: "0 天" }).click();
        await pg.getByLabel("做的是第几级").selectOption({ label: "第 2 级 · 上斜俯卧撑" });
        await pg.getByLabel("做了几次").fill("8");
      },
    });

    // 扫码绑定弹窗：本地 SVG 二维码渲染正常且 0 外部请求
    await page.getByRole("button", { name: "手机扫码绑定" }).click();
    const qrSvg = page.getByRole("img", { name: "手机扫码配对二维码" });
    await expect(qrSvg).toBeVisible();
    const pathD = await qrSvg.locator("path").getAttribute("d");
    expect(pathD && pathD.length > 100).toBe(true);
    await page.getByRole("button", { name: "关闭" }).click();

    // 4. 排课中心：生成本周计划单 + 发布第 1 周 A 日课程
    await page.getByRole("button", { name: "排课中心" }).click();
    await page.getByRole("button", { name: "生成 / 更新本周计划单" }).click();
    await expect(page.getByText(/本周个人计划单已生成。课程需另行发布/)).toBeVisible();
    await page.getByRole("button", { name: /发布第 1 周 腿臀训练课程/ }).click();
    await expect(page.getByText(/已发布跟练课程/)).toBeVisible();
    await expect(page.getByText("已发布课程（1）")).toBeVisible();

    // 5. 从排课查看历史。家庭人数须含本人，保留同龄多人。
    await page.getByRole("button",{name:"查看历史计划和资料"}).click();
    await expect(page.getByText("适用的本周计划单")).toBeVisible();
    await expect(page.getByText(/请先补齐并核对一起吃饭的人数/)).toBeVisible();
    await page.getByRole("button", {name:"去家庭与档案核对人数和告知"}).click();
    const household = page.getByRole("group", { name: "一起吃饭的人数（含本人）" });
    await household.getByLabel("6–12 岁").fill("1");
    const verify = page.getByLabel(/已核对各年龄段人数/);
    await expect(verify).toBeDisabled();
    await household.getByLabel(/18–39 岁/).fill("2");
    await verify.check();
    await page.getByRole("button", { name: "保存设置" }).click();
    await expect(page.getByText("档案设置已保存")).toBeVisible();
    await expect(household.getByLabel(/18–39 岁/)).toHaveValue("2");
    await page.getByRole("button", { name: "饮食与模板" }).click();
    await expect(page.getByText(/含本人共 3 人/)).toBeVisible();
    const menu = page.getByLabel("菜单与采购清单正文");
    const save = page.getByRole("button", { name: "检查并保存菜单" });
    await menu.fill("第一份合成菜单");
    await save.click();
    await expect(page.getByRole("alert")).toContainText("本人还没确认「菜单的安全须知」");
    await expect(menu).toHaveValue("第一份合成菜单");
    await page.getByRole("button", { name: "家庭与档案", exact:true }).click();
    await page.locator('[data-consent="风险告知-本人-菜单"]').getByRole("button", { name: "看完、确认" }).click();
    await readNotice(page, /菜单的安全须知全文/);
    await page.getByRole("button", { name: "确认", exact: true }).click();
    await expect(page.locator('[data-consent="风险告知-本人-菜单"]')).toContainText("已确认");
    await page.getByRole("button", { name: "饮食与模板" }).click();
    await menu.fill(DECLARATION);
    await expect(save).toBeDisabled();
    await menu.fill(`# 原有标题\n\n> ${DECLARATION}\n第一份合成菜单`);
    await expect(page.getByRole("alert")).toContainText("第 3 行");
    await expect(save).toBeDisabled();
    const broken = "# 原有标题\n\n> > 未经专业审核，不能替代医生的判断。\n第一份合成菜单";
    await menu.fill(broken);
    await expect(page.getByRole("alert")).toContainText("第 3 行");
    await expect(menu).toHaveValue(broken);
    await expect(save).toBeDisabled();
    await menu.fill("第一份合成菜单");
    for (const invalid of [{contentType: "text/html", body: "<html>请重试</html>"}, {json: {}}, {json: {ok:false}}]) {
      await page.route("**/api/profiles/*/documents", route => route.fulfill(invalid), {times:1});
      await save.click();
      await expect(page.getByRole("alert")).toContainText("还不能确认资料是否已保存");
      await expect(menu).toHaveValue("第一份合成菜单");
      await expect(save).toBeDisabled();
      await page.getByRole("button", {name:"刷新资料，保留草稿"}).click();
      await expect(save).toBeEnabled();
      await expect(menu).toHaveValue("第一份合成菜单");
    }
    const first = DECLARATION + "\n\n# 原有标题\n\n第一份合成菜单";
    await menu.fill(`# 原有标题\n\n${DECLARATION}\n${DECLARATION}\n\n第一份合成菜单`);
    await page.getByText("预览保存内容", { exact: true }).click();
    expect(await page.locator("form details pre").textContent()).toBe(first);
    const posted = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/documents"));
    // 模拟有管理权限的资料页重读。保存后资料版本已更新，左侧档案摘要仍可能停在上一版。
    await page.route("**/api/profiles/*/documents", async route => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), dietNote: "示例中的当前饮食要求" } });
    });
    await save.click();
    expect((await posted).postDataJSON().contentMd).toBe(first);
    await expect(page.getByText(/已保存菜单「第1周」/)).toBeVisible();
    await expect(page.getByText(/示例中的当前饮食要求/)).toBeVisible();
    await page.getByRole("button",{name:"个人计划单",exact:true}).click();
    await expect(page.getByText(/示例中的当前饮食要求/)).toBeVisible();
    await page.getByRole("button",{name:"刷新资料，保留草稿"}).click();
    await expect(page.getByRole("button",{name:"刷新资料，保留草稿"})).toBeEnabled();
    await expect(page.getByText(/示例中的当前饮食要求/)).toBeVisible();
    await page.unroute("**/api/profiles/*/documents");

    // 另一端登记专业饮食方案，回到原页面。摘要已更新、资料还在路上时就要撤下旧单适用标记。
    const currentPlan = page.getByText("适用的本周计划单", { exact: true });
    await expect(currentPlan).toBeVisible();
    const title = page.getByLabel("菜单标题");
    await title.fill("第二份草稿");
    await menu.fill("第二份合成菜单");
    const management = "/api/profiles/" + (await api(page, "/api/profiles")).profiles[0].id + "/management";
    const state = await api(page, management);
    await api(page, management, { expectedVersion: state.version,
      change: { kind: "dietByPro", date: state.today, pro: true } });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/profiles/*/documents", async route => {
      await held;
      await route.continue();
    }, { times: 1 });
    try {
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.getByText(/资料已有更新，暂不沿用旧单/)).toBeVisible();
      await expect(currentPlan).toHaveCount(0);
      await expect(page.getByText(/示例中的当前饮食要求/)).toHaveCount(0);
      await expect(page.getByRole("button", {name:"请稍候", exact:true})).toBeDisabled();
    } finally { release(); }
    const personalNote = page.getByText(/原计划的个人份量调整不再适用/);
    await expect(personalNote).toBeVisible();
    await expect(currentPlan).toHaveCount(0);
    await expect(page.getByText(/历史计划不能直接用来开练/)).toBeVisible();
    await expect(title).toHaveValue("第二份草稿");
    await expect(menu).toHaveValue("第二份合成菜单");
    // 一直留在前台，靠保存的 409 才知道另一端变更。只重读，不能代为重交。
    const changePlan = async (pro: boolean) => api(page, management, {
      expectedVersion: (await api(page, management)).version, change: { kind: "dietByPro", date: state.today, pro },
    });
    const docsPath = management.replace("/management", "/documents");
    let attempts = 0;
    page.on("request", req => { if (req.url().endsWith(docsPath) && req.method() === "POST") attempts++; });
    await changePlan(false);
    // 原单已归档。另一端重新生成后，才能拿新单对照下一次冲突。
    srv.setNow(new Date("2026-11-02T03:01:00Z"));
    await api(page, management.replace("/management", "/plan-sheet"), { expectedVersion: (await api(page, management)).version });
    await save.click();
    await expect(page.getByRole("alert")).toContainText("本次菜单未保存");
    await expect(currentPlan).toBeVisible();
    await expect(personalNote).toHaveCount(0);
    await expect(title).toHaveValue("第二份草稿");
    await expect(menu).toHaveValue("第二份合成菜单");
    expect(attempts).toBe(1);
    const oldList = await api(page, docsPath);
    await changePlan(true);
    let retry = 0;
    await page.route("**" + docsPath, route => route.request().method() === "POST" ? route.continue() :
      ++retry === 1 ? route.abort() : route.fulfill({ json: oldList }), { times: 3 });
    await save.click();
    await expect(page.getByRole("alert")).toContainText("刷新资料，保留草稿");
    await expect(currentPlan).toHaveCount(0);
    await expect(save).toBeDisabled();
    const refresh = page.getByRole("button",{name:"刷新资料，保留草稿"});
    await refresh.click();
    await expect(page.getByRole("alert")).toContainText("仍是旧版本");
    await expect(currentPlan).toHaveCount(0);
    await expect(save).toBeDisabled();
    await refresh.click();
    await expect(personalNote).toBeVisible();
    await expect(currentPlan).toHaveCount(0);
    await expect(title).toHaveValue("第二份草稿");
    await expect(menu).toHaveValue("第二份合成菜单");
    await expect(save).toBeEnabled();
    expect(attempts).toBe(2);
    await page.getByRole("button",{name:"月度总结",exact:true}).click();
    await expect(personalNote).toHaveCount(0);
    await page.getByRole("button",{name:"菜单",exact:true}).click();
    await expect(personalNote).toBeVisible();
    await title.fill("第1周");
    await expect(page.getByText(/同名菜单已有 1 份/)).toBeVisible();
    await page.getByRole("button",{name:"另存同名菜单"}).click();
    await expect(page.getByText("第二份合成菜单",{exact:true})).toBeVisible();
    const history = page.getByLabel("选择菜单（共 2 份）");
    const old = history.locator("option");
    const chosen = await history.inputValue();
    const ids = await old.evaluateAll(opts => opts.map(o => (o as HTMLOptionElement).value));
    await history.selectOption(ids.find(id => id !== chosen)!);
    await expect(page.getByText("第一份合成菜单",{exact:true})).toBeVisible();
    await expect(page.getByText(/已归档或来自旧版/)).toBeVisible();

    // 菜单标题和正文均须按全家核对。月度总结与菜单分开保存。
    await page.getByLabel("菜单标题").fill("每天控制 1200 千卡减肥");
    await menu.fill("标题检查");
    await save.click();
    await expect(page.getByRole("alert")).toBeVisible();
    await page.getByLabel("菜单标题").fill("第二周");
    await menu.fill("每天控制 1200 千卡减肥");
    await save.click();
    await expect(page.getByRole("alert")).toBeVisible();
    await page.getByRole("button",{name:"写月度总结"}).click();
    await page.getByLabel("月度总结标题").fill("十一月");
    await page.getByLabel("月度总结正文").fill("# 标题\n\n" + DECLARATION);
    await expect(page.getByRole("button",{name:"检查并保存月度总结"})).toBeDisabled();
    await page.getByLabel("月度总结正文").fill("本月作息记录");
    let writes = 0, reads = 0;
    const documents = "**/api/profiles/*/documents";
    await page.route(documents, route => {
      if (route.request().method() === "POST") {
        writes++;
        expect(route.request().postDataJSON().contentMd).toBe(DECLARATION + "\n\n本月作息记录");
        return route.continue();
      }
      return ++reads === 1 ? route.abort() : route.continue();
    });
    await page.getByRole("button",{name:"检查并保存月度总结"}).click();
    await expect(page.getByRole("alert")).toContainText("列表暂未更新");
    await expect(page.getByRole("status").filter({hasText: "已保存月度总结"})).toBeVisible();
    await page.getByRole("button", {name:"刷新资料，保留草稿"}).click();
    await expect(page.getByText("本月作息记录",{exact:true})).toBeVisible();
    expect(writes).toBe(1);
    expect(reads).toBe(2);
    await page.unroute(documents);

    // 6. 养夏助手：SSE 流式输出 + 高危两阶段确认卡
    await mockRecipient(page);
    await page.getByRole("button", { name: "养夏助手" }).click();
    await expect(page.getByText("隐私披露与模型说明")).toBeVisible();
    await page.getByPlaceholder(/输入问题或指令/).fill("请登记医生同意有氧加量");
    await page.getByRole("button", { name: "发送" }).click();
    const confirmCard = page.getByTestId("agent-confirm-card");
    await expect(confirmCard).toBeVisible();
    await expect(confirmCard).toContainText("cardioClear");
    await confirmCard.getByRole("button", { name: "确认并保存" }).click();
    await expect(confirmCard).toBeHidden();
    await expect(page.getByText(/用户已确认并完成写入/)).toBeVisible();
    // 确认卡保存后会重新取接收方。等进行中的模拟响应完成，再切换系统管理。
    await page.unrouteAll({behavior:"wait"});

    // 7. 系统管理：加密存 API Key（永不明文回显）+ 模板热重载 + 导出加密备份
    await page.getByRole("button", { name: "系统管理" }).click();
    const dummyKey = ["fake", "e2e", "secret", "key", "abcdef1234567890"].join("-");
    await page.getByPlaceholder(/填写外部模型 API Key/).fill(dummyKey);
    // 第一次设服务商（填了 Key）：先写清楚要重新确认，再保存
    await expect(page.getByText("全家 1 份档案的健康信息都要重新看")).toBeVisible();
    await page.getByRole("button", { name: "知道了，保存" }).click();
    await expect(page.getByText("API Key 已加密存好")).toBeVisible();
    expect(await page.content()).not.toContain(dummyKey);

    await page.getByRole("button", { name: "重新加载模板" }).click();
    await expect(page.getByText(/已原子热重载模板/)).toBeVisible();

    await page.getByPlaceholder("设置备份口令（至少 8 位）").fill("MyBackupPass123!");
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "导出 .yxbackup" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.yxbackup$/);

    // 8. 三种宽度：没有横向滚动；页面上不出现命令行和内部术语；手机宽度用底部 4 项加"更多"
    const JARGON = /--half|Skill|Tool Calling|JSON Schema|npm run|档案\.json|\.json \+ \.md/;
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    for (const [w, h] of [[1440, 900], [820, 1180]] as const) {
      await page.setViewportSize({ width: w, height: h });
      for (const tab of ["排课中心", "评估与复盘", "家庭与档案", "饮食与模板", "养夏助手"]) {
        await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: tab }).click();
        await expect(page.locator("main")).toBeVisible();
        expect(await overflow(), `${w}×${h} ${tab}`).toBe(false);
        expect(await page.locator("main").innerText(), `${w}×${h} ${tab}`).not.toMatch(JARGON);
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const phoneNav = page.getByRole("navigation", { name: "手机导航" });
    await expect(page.getByRole("navigation", { name: "主导航" })).toBeHidden();
    await expect(phoneNav.getByRole("button")).toHaveCount(4);
    for (const tab of ["排课", "评估复盘", "档案"]) {
      await phoneNav.getByRole("button", { name: tab }).click();
      expect(await overflow(), `390 ${tab}`).toBe(false);
      await expect(phoneNav.getByRole("button", { name: tab })).toBeInViewport();
    }
    await phoneNav.getByRole("button", { name: "更多" }).click();
    const sheet = page.getByRole("dialog", { name: "更多" });
    await expect(sheet.getByRole("button", { name: "饮食与模板" })).toBeVisible();
    await expect(sheet.getByRole("button", { name: "退出登录" })).toBeVisible();
    await sheet.getByRole("button", { name: "饮食与模板" }).click();
    await expect(sheet).toBeHidden();
    expect(await overflow(), "390 饮食与模板").toBe(false);

    // 强断言：全程 0 个外部网络请求！
    expect(externalRequests).toEqual([]);
  } finally {
    await srv.close();
  }
});
