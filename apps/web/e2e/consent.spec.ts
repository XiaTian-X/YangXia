import { api as fixtureApi } from "./api.ts";
// 安全与适配 S1c：确认、重新确认、撤回删除、系统设置（大模型在哪、定期备份）。
// 四种档案走向导建；代管的人以后在手机上看；13–17 岁监护人和本人各看一遍；换服务商只停助手；手机撤回以后在网页上删。
import { expect, test, type Page } from "@playwright/test";
import { startLiveTestServer } from "./server.ts";
import { createProfileByWizard, readNotice, fillStarterTests } from "./wizard.ts";

const PW = "AdminPass123!";
const CLIENT = { "X-YangXia-Identity": "1", "Content-Type": "application/json", "X-YangXia-Client": "android/3", "X-YangXia-Course": "3" };

async function init(page: Page, srv: Awaited<ReturnType<typeof startLiveTestServer>>) {
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill(PW);
  await page.locator('input[name="confirmPassword"]').fill(PW);
  await page.getByRole("button", { name: "创建管理员并进入" }).click();
}
const tab = (page: Page, name: string) => page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name }).click();
const pick = (page: Page, code: string) => page.locator(".grid-3 .card", { hasText: code }).getByRole("button", { name: /切到这份|正在看这份/ }).click();
const row = (page: Page, key: string) => page.locator(`[data-consent="${key}"]`);
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);

test("确认和撤回：四种档案建档、重新确认、代管本人手机上确认和撤回、网页上删；大模型在哪、定期备份；0 外部请求", async ({ page }) => {
  const srv = await startLiveTestServer();
  const external: string[] = [];
  page.on("request", (r) => { if (!r.url().startsWith(srv.baseUrl) && !r.url().startsWith("data:")) external.push(r.url()); });
  const SHOT = process.env.YANGXIA_E2E_SHOTS;
  const shot = async (name: string, w = 1280) => {
    if (!SHOT) return;
    await page.setViewportSize({ width: w, height: 900 });
    await page.screenshot({ path: `${SHOT}/${name}.png`, fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 });
  };
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await init(page, srv);
    // 家人的账号
    await tab(page, "系统管理");
    await page.getByPlaceholder("新用户名").fill("xiaoming");
    await page.getByPlaceholder(/初始密码/).fill(PW);
    await page.getByRole("button", { name: "创建成员账号" }).click();
    await expect(page.getByText("已创建家庭成员账号")).toBeVisible();

    // ① 自己（18–39）：两条当场确认
    await tab(page, "家庭与档案");
    await shot("wizard-1");
    await createProfileByWizard(page, {
      code: "小夏", stage: "18–39 岁", venue: "什么器械都没有", product: "18-39岁-纯徒手版", conditions: [["有没有高血压", "否"]], gear: ["门框划船"],
      birth: "1996-05", body: "不记", startDate: "2026-11-02", entry: fillStarterTests,
    });
    await expect(row(page, "健康信息-本人-训练")).toContainText("2026-11-02 在网页确认");
    await expect(row(page, "风险告知-本人-训练")).toContainText("已确认");
    await expect(page.getByRole("region", { name: "确认", exact:true })).not.toContainText(/《安全须知》变了|接收方有变化|本人自己看、自己确认/);
    await expect(page.locator(".grid-3 .card", { hasText: "小夏" })).not.toContainText("缺确认");
    // 齐的也能再看一遍（没有勾）
    await row(page, "健康信息-本人-训练").getByRole("button", { name: "查看原文" }).click();
    await expect(page.getByRole("region", { name: "健康信息告知全文" })).toContainText("不发给任何人");
    await expect(page.locator(".modal-box .consent-check")).toHaveCount(0);
    await page.getByRole("button", { name: "关闭" }).click();

    // ② 代管的 65 岁以上：安全须知以后本人在手机上看 → 缺、不出课；扫码的手机确认以后齐
    await page.getByRole("button", { name: "新建档案", exact: true }).click();
    await createProfileByWizard(page, {
      code: "夏老", stage: "65 岁以上", who: "managed", riskLater: true, product: "65岁以上-椅子辅助版", doctorDate: "2026-11-02",
      conditions: [["家里只有你一个人", "否"]], birth: "1950-05", walkBase: "20", startDate: "2026-11-02", entry: "later",
    });
    await expect(page.getByText(/已建档「夏老」。本人还要看完安全须知/)).toBeVisible();
    await expect(row(page, "健康信息-本人-训练")).toContainText("网页当面");
    await expect(row(page, "风险告知-本人-训练").getByRole("button", { name: "本人在场，一起看" })).toBeVisible();
    await expect(page.locator(".grid-3 .card", { hasText: "夏老" })).toContainText("缺确认，不出课");
    await tab(page, "排课中心");
    await expect(page.getByText("还有告知没确认：不出课、不出计划单")).toBeVisible();
    await expect(page.getByText(/请本人亲自阅读并确认《训练安全须知》/)).toHaveCount(1);
    await expect(page.getByText("生成前需本人确认训练安全须知。")).toBeVisible();
    // 还缺入门时没有直接发布卡，计划单旁仍能直达待办。
    await expect(page.locator(".publish-card")).toHaveCount(0);
    await page.getByRole("button", {name:"核对训练须知", exact:true}).click();
    await expect(row(page, "风险告知-本人-训练")).toBeFocused();
    await page.locator(".grid-3 .card", { hasText: "夏老" }).getByRole("button", { name: "手机扫码绑定" }).click();
    const pairCode = await page.getByLabel("或者手动输入绑定码").inputValue();
    await page.getByRole("button", { name: "关闭" }).click();
    const phone = async (path: string, init: RequestInit = {}, token?: string) =>
      fetch(`${srv.baseUrl}${path}`, { ...init, headers: { ...CLIENT, ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    const token = (await (await phone("/api/auth/pair", { method: "POST", body: JSON.stringify({ code: pairCode, deviceName: "夏老的手机" }) })).json()).token as string;
    const st = await (await phone("/api/mobile/consents", {}, token)).json();
    expect(st.blocked).toBe(true);
    const want = st.status.items.find((i: any) => i.kind === "风险告知" && i.status !== "齐");
    expect((await phone("/api/mobile/consents", { method: "POST", body: JSON.stringify({ kind: "风险告知", seenVersion: want.version }) }, token)).status).toBe(201);
    await page.reload();
    await tab(page, "家庭与档案");
    await pick(page, "夏老");
    await expect(row(page, "风险告知-本人-训练")).toContainText("在手机确认");
    await shot("family");
    await shot("family-390", 390);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await overflow(page), "390 家庭与档案").toBe(false);
    await page.setViewportSize({ width: 1280, height: 900 });

    // ③ 13–17 岁：监护人在向导里看；孩子本人在旁边一起看（没看完之前不出课）
    await page.getByRole("button", { name: "新建档案", exact: true }).click();
    await createProfileByWizard(page, {
      code: "青青", stage: "初中", member: "xiaoming", product: "13-17岁-纯徒手版", conditions: [["家长能不能在旁边", "否"], ["能跳的地方", "否"]], gear: ["门框划船"],
      school: { stage: "初中", entry: "2025" }, startDate: "2026-11-02", entry: "later",
    });
    await expect(page.getByText(/已建档「青青」。孩子本人还要看完/)).toBeVisible();
    await expect(row(page, "健康信息-监护人-训练")).toContainText("已确认");
    await expect(row(page, "健康信息-本人-训练")).toContainText("孩子本人");
    // 本人已在场，丢失训练须知的提交回执。页面只读回同档、角色、范围和版本。
    let lost = 0;
    await page.route("**/api/profiles/*/consents", async (route) => {
      const req = route.request();
      if (req.method() !== "POST" || req.postDataJSON().kind !== "风险告知") return route.continue();
      const saved = await route.fetch();
      expect(saved.status()).toBe(201);
      lost++;
      await route.abort("failed");
    });
    for (const key of ["健康信息-本人-训练", "风险告知-本人-训练"]) {
      if (key.startsWith("风险")) await expect(page.getByText(/还差孩子本人。请孩子打开自己的绑定手机/)).toBeVisible();
      await row(page, key).getByRole("button", { name: "本人在场，一起看" }).click();
      await expect(page.getByRole("dialog").getByRole("button", { name: "确认", exact: true })).toBeDisabled();
      await readNotice(page, key.startsWith("健康") ? /健康信息告知全文/ : /安全须知全文/);
      await expect(page.getByText("请本人亲自操作。记成：本人 · 网页当面")).toBeVisible();
      if (key.startsWith("健康")) await shot("modal");
      await page.getByRole("dialog").getByRole("button", { name: "确认", exact: true }).click();
      await expect(row(page, key)).toContainText("网页当面确认");
    }
    await expect(page.locator(".grid-3 .card", { hasText: "青青" })).not.toContainText("缺确认");
    await expect(page.getByText("已核实孩子本人的训练安全须知确认记录。")).toBeVisible();
    expect(lost).toBe(1);
    await page.unroute("**/api/profiles/*/consents");

    // ④ 6–12 岁：监护人确认；第 1 步选了自己，不能选小学
    await page.getByRole("button", { name: "新建档案", exact: true }).click();
    await createProfileByWizard(page, { code: "童童", stage: "小学", product: "6-12岁-户外与游戏版（家长版）", school: { stage: "小学", entry: "2022" }, startDate: "2026-11-02", entry: "later" });
    await expect(row(page, "风险告知-监护人-训练")).toContainText("已确认");
    await expect(row(page, "健康信息-本人-训练")).toHaveCount(0);
    await expect(page.getByText(/替换旧交接卡和打印页/)).toBeVisible();

    // 大模型：选服务商 → 自己填地址要选在哪 → 换的时候提醒 → 健康信息要重新看，只停助手
    await tab(page, "系统管理");
    const providerSel = page.locator("label.field", { hasText: "服务商" }).locator("select").first();
    const warn = page.getByRole("alert").filter({ hasText: "全家 4 份档案的健康信息都要重新看" });
    // 没设过服务商、也没动过的：只改对话留几天，不会变成发给 DeepSeek
    await page.getByLabel(/历史对话自动清理天数/).fill("20");
    await expect(warn).toHaveCount(0);
    await page.getByRole("button", { name: "保存大模型配置" }).click();
    await expect(page.getByText(/已保存大模型配置/)).toBeVisible();
    await expect(page.getByText("尚未设置助手服务。")).toBeVisible();
    // 第一次设：也要提醒
    await providerSel.selectOption("openai");
    await providerSel.selectOption("deepseek");
    await expect(page.getByText("DeepSeek 官方：境内")).toBeVisible();
    await expect(warn).toBeVisible();
    await page.getByRole("button", { name: "知道了，保存" }).click();
    await expect(page.getByText("助手接收方为「DeepSeek」（境内）")).toBeVisible();
    await expect(warn).toHaveCount(0);
    await providerSel.selectOption("openai-compatible");
    await expect(warn).toBeVisible();
    await page.getByLabel(/服务地址/).fill("http://10.0.0.5:8000/v1");
    await expect(page.getByText("自己填了地址，看不出在哪")).toBeVisible();
    await page.getByRole("group", { name: "这个服务在哪" }).getByRole("button", { name: "境外" }).click();
    await shot("ops");
    await page.getByRole("button", { name: "知道了，保存" }).click();
    await expect(page.getByText(/已保存大模型配置/)).toBeVisible();
    await expect(page.getByText("助手接收方为「自定义服务 10.0.0.5:8000」（境外）")).toBeVisible();
    // 只改在哪：也是变了
    await page.getByRole("group", { name: "这个服务在哪" }).getByRole("button", { name: "境内" }).click();
    await expect(warn).toBeVisible();
    await page.getByRole("group", { name: "这个服务在哪" }).getByRole("button", { name: "境外" }).click();
    await expect(warn).toHaveCount(0);
    // 没存的改动，别处保存、备份不冲掉
    await page.getByLabel(/服务地址/).fill("http://10.0.0.9:8000/v1");
    // 定期备份：开关、状态
    await expect(page.getByText("配好了")).toBeVisible();
    await page.getByRole("switch", { name: "定期自动备份" }).click();
    await page.getByLabel(/隔多少小时备一次/).fill("12");
    await page.getByLabel(/留几份/).fill("4");
    await expect(page.getByText(/过了"份数 × 间隔"（2 天）/)).toBeVisible();
    await expect(page.getByText("改了还没保存")).toBeVisible();
    await page.getByRole("button", { name: "保存备份设置" }).click();
    await expect(page.getByText("已打开定期自动备份")).toBeVisible();
    await expect(page.getByText("改了还没保存")).toHaveCount(0);
    await page.getByRole("button", { name: "现在备一次" }).click();
    await expect(page.locator(".stat3")).toContainText("1 份");
    await expect(page.getByLabel(/服务地址/)).toHaveValue("http://10.0.0.9:8000/v1");
    await shot("ops-390", 390);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await overflow(page)).toBe(false);
    await page.setViewportSize({ width: 1280, height: 900 });

    await tab(page, "家庭与档案");
    await pick(page, "小夏");
    await expect(page.locator(".grid-3 .card", { hasText: "小夏" })).toContainText("有 1 条确认要重新看");
    await expect(row(page, "健康信息-本人-训练")).toContainText("要重新确认");
    await expect(row(page, "健康信息-本人-训练")).toContainText("仅此变化不影响规则排课或跟练");
    await tab(page, "养夏助手");
    await expect(page.getByText("健康信息要重新确认：这份档案的助手先停用")).toBeVisible();
    await expect(page.locator("#agent-recipient")).toContainText("自定义服务 10.0.0.5:8000」（境外）");
    await page.getByRole("textbox", { name: "消息" }).fill("未发送的草稿");
    await expect(page.getByRole("button", { name: "发送", exact:true })).toBeDisabled();
    await expect(page.getByRole("textbox", { name: "消息" })).toHaveValue("未发送的草稿");
    await tab(page, "排课中心");
    await expect(page.getByText("还有告知没确认")).toHaveCount(0); // 课照常
    await tab(page, "家庭与档案");
    await row(page, "健康信息-本人-训练").getByRole("button", { name: "看完、重新确认" }).click();
    await expect(page.getByRole("region", { name: "健康信息告知全文" })).toContainText("自定义服务 10.0.0.5:8000");
    await readNotice(page, /健康信息告知全文/);
    await page.getByRole("dialog").getByRole("button", { name: "确认", exact: true }).click();
    await expect(row(page, "健康信息-本人-训练")).toContainText("已确认");

    // 网页上已勾选的当面确认晚于手机撤回提交，必须退回档案核对，不能恢复。
    await pick(page, "夏老");
    await row(page, "健康信息-本人-训练").getByRole("button", { name: "本人在场，一起看" }).click();
    await readNotice(page, /健康信息告知全文/);
    expect((await phone("/api/mobile/withdraw", { method: "POST", body: "{}" }, token)).status).toBe(200);
    const withdrawn = "/api/profiles/" + await page.getByLabel("切换当前档案").inputValue();
    const privateReads: string[] = [];
    page.on("request", r => {
      const path = new URL(r.url()).pathname;
      if (path === withdrawn || (path.startsWith(withdrawn + "/") &&
          !path.startsWith(withdrawn + "/withdraw") && path !== withdrawn + "/consents")) privateReads.push(path);
    });
    await page.getByRole("dialog").getByRole("button", { name: "确认", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("alert").filter({ hasText: "原页面的确认已失效" })).toBeVisible();
    await expect(page.getByText("夏老 2026-11-02 撤回了同意")).toBeVisible();
    await expect(page.locator(".grid-3 .card", { hasText: "夏老" })).toContainText("本人撤回了，等删除");
    await row(page, "健康信息-本人-训练").getByRole("button", { name: "本人在场，一起看" }).click();
    await expect(page.getByRole("dialog").getByRole("button", { name: "确认", exact: true })).toBeDisabled();
    await page.getByRole("dialog").getByRole("button", { name: "关闭" }).click();
    // 撤回后仍能核对告知和删除，网页不再读取设置、筛查、评估与课程。
    const checkWithdrawn = async () => {
      await expect(page.getByRole("button", { name: "删除这份档案" })).toBeVisible();
      await expect(row(page, "健康信息-本人-训练")).toContainText("已撤回");
      await expect(page.getByRole("heading", { name: /的设置$/ })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "保存设置" })).toHaveCount(0);
      expect(privateReads).toEqual([]);
    };
    await checkWithdrawn();
    for (const name of ["排课中心", "评估与复盘", "饮食与模板", "养夏助手"]) {
      await tab(page, name);
      await expect(page.getByText("本人撤回了同意：已经停课、停助手")).toBeVisible();
    }
    await page.getByRole("button", { name: "去核对告知", exact:true }).click();
    await checkWithdrawn();

    // 仍可读取的档案，详情失败时先重试，不能提交旧表单。
    const detail = /\/api\/profiles\/[^/?]+$/;
    await page.route(detail, (r) => r.fulfill({ status: 503, json: { message: "测试切换加载失败" } }), { times: 1 });
    await pick(page, "小夏");
    await expect(page.getByRole("button", { name: "重新加载档案" })).toBeVisible();
    await expect(page.getByRole("button", { name: "保存设置" })).toHaveCount(0);
    await page.getByRole("button", { name: "重新加载档案" }).click();
    await expect(page.getByRole("heading", { name: "小夏 的设置" })).toBeVisible();
    await pick(page, "夏老");
    await checkWithdrawn();
    // 慢响应乱序。小夏的详情在切回夏老后才到，不得恢复旧设置。
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    let received!: () => void;
    const waiting = new Promise<void>((resolve) => { received = resolve; });
    await page.route(detail, async (route) => {
      received();
      await delayed;
      await route.continue();
    }, { times: 1 });
    await pick(page, "小夏");
    await waiting;
    await pick(page, "夏老");
    await checkWithdrawn();
    const delivered = page.waitForResponse((r) => detail.test(r.url()));
    release();
    await delivered;
    await checkWithdrawn();
    await page.route("**/withdraw/preview", (r) => r.fulfill({ status: 503, json: { message: "预览失败" } }), { times: 1 });
    await page.getByRole("button", { name: "删除这份档案" }).click();
    await expect(page.locator("#wd-code")).toBeDisabled();
    await expect(page.getByRole("button", { name: "删除，不能恢复" })).toBeDisabled();
    await page.getByRole("button", { name: "重新读取删除范围" }).click();
    await expect(page.getByRole("heading", { name: "撤回并删除「夏老」" })).toBeVisible();
    await expect(page.getByText("扫码绑定的手机（1 台）绑定失效")).toBeVisible();
    await expect(page.getByText(/到期清掉（最多 2 天；/)).toBeVisible();
    const del = page.getByRole("button", { name: "删除，不能恢复" });
    await expect(del).toBeDisabled();
    await page.locator("#wd-code").fill("夏");
    await expect(del).toBeDisabled();
    await shot("withdraw");
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await overflow(page)).toBe(false);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator("#wd-code").fill("夏老");
    await page.route("**/withdraw", (r) => r.fulfill({ status: 409, json: { code: "WITHDRAW_PREVIEW_CHANGED", message: "范围变化" } }), { times: 1 });
    await del.click();
    await expect(page.locator("#wd-code")).toHaveValue("");
    await expect(del).toBeDisabled();
    await page.locator("#wd-code").fill("夏老");
    await del.click();
    await expect(page.getByText(/已经删除「夏老」。账号和独立对话已保留。绑定的手机已经失效/)).toBeVisible();
    await expect(page.locator(".grid-3 .card", { hasText: "夏老" })).toHaveCount(0);
    expect((await phone("/api/mobile/today", {}, token)).status).toBe(401);

    // 孩子自己的账号：只看得到、确认得了自己那一份
    await page.getByRole("button", { name: "退出" }).click();
    await page.locator('input[name="username"]').fill("xiaoming");
    await page.locator('input[name="password"]').fill(PW);
    await page.getByRole("button", { name: /登录/ }).click();
    await tab(page, "家庭与档案");
    await expect(row(page, "健康信息-监护人-训练")).toContainText("监护人在网页上确认");
    await row(page, "健康信息-本人-训练").getByRole("button", { name: "看完、重新确认" }).click();
    await readNotice(page, /健康信息告知全文/);
    await page.getByRole("dialog").getByRole("button", { name: "确认", exact: true }).click();
    await expect(row(page, "健康信息-本人-训练")).toContainText("在网页确认");
    await expect(page.getByRole("button", { name: "撤回并删除…" })).toHaveCount(0);

    expect(external).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("确认和撤回：换人重来、看过以后变了、慢网、普通账号建 13–17 岁、撤回后两份都要、删除回应丢了", async ({ page }) => {
  const srv = await startLiveTestServer();
  const phone = async (path: string, init: RequestInit = {}, token?: string) =>
    fetch(`${srv.baseUrl}${path}`, { ...init, headers: { ...CLIENT, ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  const api = (path: string, method: string, body: unknown) => fixtureApi(page, path, body, method);
  const nextBtn = page.getByRole("button", { name: "下一步", exact: true });
  const step = (name: string) => page.getByRole("navigation", { name: "建档步骤" }).getByRole("button", { name: new RegExp(name) });
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await init(page, srv);
    await tab(page, "家庭与档案");
    expect((await api("/api/admin/users", "POST", { username: "mama", password: PW, role: "member" })).user?.id).toBeTruthy();

    // 换了给谁：前一个人的学段、筛查全清，后面的步骤不能跳
    const who = page.getByRole("group", { name: "这份档案给谁" });
    await who.getByRole("button", { name: "我自己" }).click();
    await page.getByLabel(/档案代号/).fill("奶奶");
    await expect(page.getByText(/代号当前可用/)).toBeVisible();
    await page.getByRole("button", { name: /^65 岁以上/ }).click();
    await nextBtn.click();
    await readNotice(page, /健康信息告知全文/);
    await nextBtn.click();
    await page.getByRole("button", { name: /65岁以上-椅子辅助版/ }).click();
    await nextBtn.click();
    await readNotice(page, /安全须知全文/);
    await nextBtn.click();
    for (const g of await page.locator('.qbox [role="group"]').all()) await g.getByRole("button", { name: "否", exact: true }).click();
    // 回看勾过的：还是勾着的，不用再滚
    await step("健康信息").click();
    await expect(page.locator(".consent-check input")).toBeChecked();
    await expect(nextBtn).toBeEnabled();
    await step("建档之前").click();
    await who.getByRole("button", { name: "家里的老人、成年人" }).click();
    await expect(step("安全筛查")).toBeDisabled();
    await nextBtn.click();
    await expect(page.getByRole("group", { name: "使用者处于哪个阶段" }).locator('[aria-pressed="true"]')).toHaveCount(0);

    // 慢网：学段改了、新的还没回来，不能往下走
    await step("建档之前").click();
    await who.getByRole("button", { name: "未成年人" }).click();
    await nextBtn.click();
    await page.getByRole("button", { name: /^初中/ }).click();
    await nextBtn.click();
    await readNotice(page, /健康信息告知全文/);
    await step("学段和场地").click();
    await page.route("**/api/intake/form", async (r) => { await new Promise((x) => setTimeout(x, 1200)); await r.continue(); });
    await page.getByRole("button", { name: /^小学/ }).click();
    await expect(nextBtn).toBeDisabled();
    await expect(page.getByText("正在照回答算要问什么…")).toBeVisible();
    await expect(nextBtn).toBeEnabled({ timeout: 5000 });
    await page.unroute("**/api/intake/form");
    await nextBtn.click();
    await expect(page.locator(".consent-check input")).not.toBeChecked(); // 换了年龄段：重新看
    await expect(page.getByText("请读到末尾，再亲自确认")).toHaveCount(1);
    await expect(page.getByText(/先往下看完|看完，勾上才能往下/)).toHaveCount(0);
    await expect(page.locator(".consent-check input")).toHaveAccessibleDescription("请读到末尾，再亲自确认");
    await expect(nextBtn).toBeDisabled();
    await page.reload();
    await tab(page, "家庭与档案");

    // 看过以后换了服务商：创建时拦下、回到健康信息重新看
    await createProfileByWizard(page, {
      code: "夏老", stage: "65 岁以上", who: "managed", product: "65岁以上-椅子辅助版", doctorDate: "2026-11-02",
      conditions: [["家里只有你一个人", "否"]], birth: "1950-05", walkBase: "20", startDate: "2026-11-02", entry: "later",
      beforeCreate: async () => { await api("/api/admin/settings", "PATCH", { items: [{ key: "agent.provider", value: "deepseek" }] }); },
    });
    await expect(row(page, "风险告知-本人-训练")).toContainText("网页当面确认"); // 现在一起看
    // 弹窗：Esc 能关，焦点回到按钮
    await row(page, "风险告知-本人-菜单").getByRole("button", { name: "本人在场，一起看" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // 弹窗里看完、勾上、点确认，恰好换了服务商：409；新告知取回来之前勾不了，回来以后要重新看到底、重新勾
    await row(page, "健康信息-本人-训练").getByRole("button", { name: "查看原文" }).click();
    await page.keyboard.press("Escape");
    await api("/api/admin/settings", "PATCH", { items: [{ key: "agent.provider", value: "openai" }] });
    await page.reload();
    await tab(page, "家庭与档案");
    await row(page, "健康信息-本人-训练").getByRole("button", { name: "本人在场，一起看" }).click();
    await readNotice(page, /健康信息告知全文/);
    await api("/api/admin/settings", "PATCH", { items: [{ key: "agent.provider", value: "anthropic" }] });
    await page.route("**/consents", async (r) => { if (r.request().method() === "GET") await new Promise((x) => setTimeout(x, 1500)); await r.continue(); });
    const ok = page.getByRole("dialog").getByRole("button", { name: "确认", exact: true });
    await ok.click();
    await expect(page.getByRole("dialog").getByRole("alert")).toContainText("「健康信息」的告知在看过以后变了");
    await expect(page.locator(".consent-check input")).toBeDisabled();
    await expect(page.getByRole("region", { name: "健康信息告知全文" })).toContainText("Anthropic", { timeout: 5000 });
    await expect(ok).toBeDisabled();
    await readNotice(page, /健康信息告知全文/);
    await ok.click();
    await expect(row(page, "健康信息-本人-训练")).toContainText("已确认", { timeout: 8000 });
    // 档案摘要刷新也可能触发同版本复读，等慢网请求结束后再导航。
    await page.unrouteAll({ behavior: "wait" });
    // 取要问什么失败：能再试一次，不卡住
    await page.getByRole("button", { name: "新建档案", exact: true }).click();
    await page.getByRole("group", { name: "这份档案给谁" }).getByRole("button", { name: "我自己" }).click();
    await page.getByLabel(/档案代号/).fill("断网");
    await expect(page.getByText(/代号当前可用/)).toBeVisible();
    await page.route("**/api/intake/form", (r) => r.abort());
    await page.getByRole("button", { name: /^65 岁以上/ }).click();
    await expect(page.getByRole("button", { name: "再试一次" })).toBeVisible();
    await expect(nextBtn).toBeDisabled();
    await page.unroute("**/api/intake/form");
    await page.getByRole("button", { name: "再试一次" }).click();
    await expect(nextBtn).toBeEnabled();
    page.once("dialog", d => d.accept());
    await page.getByRole("button", { name: "退出建档" }).click();

    // 普通账号建 13–17 岁：独立档案；没有"本人在场"这条路，写清楚用孩子的手机
    await page.getByRole("button", { name: "退出" }).click();
    await page.locator('input[name="username"]').fill("mama");
    await page.locator('input[name="password"]').fill(PW);
    await page.getByRole("button", { name: /登录/ }).click();
    await tab(page, "家庭与档案");
    await expect(page.getByRole("button", { name: "家里的老人、成年人" })).toHaveCount(0);
    await expect(page.getByText("替家里的老人、别的成年人建档，请管理员来")).toBeVisible();
    await createProfileByWizard(page, {
      code: "豆豆", stage: "初中", product: "13-17岁-纯徒手版", conditions: [["家长能不能在旁边", "否"], ["能跳的地方", "否"]], gear: ["门框划船"],
      school: { stage: "初中", entry: "2025" }, startDate: "2026-11-02", entry: "later",
    });
    await expect(page.getByText(/用孩子自己的手机扫/)).toBeVisible();
    await expect(row(page, "健康信息-本人-训练")).toContainText("请孩子本人在绑定这份档案的手机上确认");
    await expect(row(page, "健康信息-本人-训练")).not.toContainText("用本人的账号");
    await page.locator(".grid-3 .card", { hasText: "豆豆" }).getByRole("button", { name: "手机扫码绑定" }).click();
    const pairCode = await page.getByLabel("或者手动输入绑定码").inputValue();
    await page.getByRole("button", { name: "关闭" }).click();
    const token = (await (await phone("/api/auth/pair", { method: "POST", body: JSON.stringify({ code: pairCode }) })).json()).token as string;
    const onPhone = async (kind: string) => {
      const st = await (await phone("/api/mobile/consents", {}, token)).json();
      const it = st.status.items.find((i: any) => i.kind === kind && i.by === "本人");
      expect((await phone("/api/mobile/consents", { method: "POST", body: JSON.stringify({ kind, seenVersion: it.version }) }, token)).status).toBe(201);
    };
    await onPhone("健康信息");
    await onPhone("风险告知");
    // 撤回以后：本人重新确认了还不够，监护人那一份也要
    expect((await phone("/api/mobile/withdraw", { method: "POST", body: "{}" }, token)).status).toBe(200);
    await onPhone("健康信息");
    await page.reload();
    await tab(page, "家庭与档案");
    await expect(page.getByText(/请监护人和本人都重新看完健康信息、各确认一次就恢复/)).toBeVisible();
    await expect(row(page, "健康信息-监护人-训练")).toContainText("监护人和本人两份都重新确认，就恢复");
    await expect(row(page, "风险告知-监护人-训练")).toContainText("出课之前要重新确认");
    await tab(page, "养夏助手");
    await tab(page, "排课中心");
    await expect(page.getByText("本人撤回了同意：已经停课、停助手")).toBeVisible();
    await tab(page, "评估与复盘");
    await expect(page.getByText("本人撤回了同意：已经停课、停助手")).toBeVisible();
    await tab(page, "家庭与档案");
    await row(page, "健康信息-监护人-训练").getByRole("button", { name: "看完、确认" }).click();
    await readNotice(page, /健康信息告知全文/);
    await page.getByRole("dialog").getByRole("button", { name: "确认", exact: true }).click();
    await expect(page.getByText(/请监护人和本人都重新看完/)).toHaveCount(0); // 齐了，恢复
    await expect(page.locator(".grid-3 .card", { hasText: "豆豆" })).toContainText("缺确认，不出课"); // 安全须知还要重新看

    // 删除：服务器删了、回应没收到，再点一次按已经删了处理
    await page.getByRole("button", { name: "撤回并删除…" }).click();
    await page.locator("#wd-code").fill("豆豆");
    await page.route("**/withdraw", async (r) => { await r.fetch(); await r.abort(); });
    await page.getByRole("button", { name: "删除，不能恢复" }).click();
    await expect(page.getByRole("alert")).toBeVisible();
    await page.unroute("**/withdraw");
    await page.getByRole("button", { name: "删除，不能恢复" }).click();
    await expect(page.getByText("「豆豆」已经删除了。")).toBeVisible();
    expect((await phone("/api/mobile/today", {}, token)).status).toBe(401);
  } finally {
    await srv.close();
  }
});
