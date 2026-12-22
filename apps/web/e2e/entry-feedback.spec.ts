import { expect, test, type Page } from "@playwright/test";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createProfileByWizard, type Persona } from "./wizard.ts";

const password = "AdminPass123!";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const adult: Persona = {
  code: "准备甲",
  stage: "40–64 岁",
  birth: "1979-08",
  venue: "健身房",
  product: "40-64岁-健身房版",
  body: "不记",
  startDate: "2026-11-02",
  entry: async (page) => {
    await page.getByRole("group", { name: /最近 3 个月平均每周几天力量练习/ }).getByRole("button", { name: "1 天" }).click();
  },
};

async function init(page: Page, srv: Awaited<ReturnType<typeof startLiveTestServer>>) {
  await page.goto(srv.baseUrl);
  for (const [name, value] of Object.entries({ password, confirmPassword: password, setupCode: srv.setupCode })) {
    await page.locator("input[name=" + name + "]").fill(value);
  }
  await button(page, "创建管理员并进入").click();
  await expect(button(page, "去建档")).toBeVisible();
}

async function lateDelete(page: Page) {
  page.once("dialog", (dialog) => dialog.accept());
  await button(page, "删除准备记录").click();
  await expect(button(page, "删除准备记录")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "待开始" })).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText("未删除正式档案");
  await expect(page.getByText(/已保存「准备甲」的准备进度/)).toHaveCount(0);
  await expect(page.locator(".grid-3 .card", { hasText: adult.code })).toBeVisible();
}

test("空档先看作息和饮食，按模板目录定位，不先填健康问题，不默认挑选年龄段", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await page.setViewportSize({ width: 320, height: 680 });
    await init(page, srv);
    const written: string[] = [];
    page.on("request", req => {
      if (req.method() !== "GET" && /\/api\/(intake|profiles)\b/.test(req.url())) written.push(req.url());
    });
    await page.route("**/api/templates/meta", r => r.fulfill({json:{version:"示例",docs:["成人样例","其他资料","全家餐饮模板"]}}));
    await page.route("**/api/templates/docs/*", r => {
      const name = decodeURIComponent(new URL(r.request().url()).pathname.split("/").at(-1)!);
      const content = name === "成人样例" ? "# 测试计划\n" + "需先看完整原文\n\n".repeat(50) + "## 一、每日作息\n\n" + "合成样例\n\n".repeat(40)
        : "# " + name;
      return r.fulfill({json:{content}});
    });
    await expect(page.getByRole("heading", { name: "想先从哪里开始？" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.getByRole("button", {name:/先看作息/}).click();
    const picker = page.getByRole("combobox", {name:"选择模板"});
    await expect(picker).toHaveValue("");
    await expect(page.getByLabel("档案代号")).toHaveCount(0);
    await picker.selectOption("成人样例");
    await expect(page.getByRole("heading",{name:"一、每日作息"})).toBeInViewport();
    await button(page,"回到原文开头").click();
    await expect(page.getByRole("heading",{name:"测试计划"})).toBeInViewport();
    await picker.selectOption("其他资料");
    await expect(page.getByText(/未找到“每日作息”章节/)).toBeVisible();
    await button(page,"返回排课中心").click();
    await page.getByRole("button", {name:/先看饮食/}).click();
    await expect(picker).toHaveValue("全家餐饮模板");
    await expect(page.getByRole("heading",{name:"全家餐饮模板"})).toBeVisible();
    await expect(page.getByRole("button",{name:"检查并保存菜单"})).toHaveCount(0);
    await button(page,"返回排课中心").click();
    await page.route("**/api/templates/meta", r => r.fulfill({json:{version:"示例",docs:["其他资料"]}}), {times:1});
    await page.getByRole("button", {name:/先看饮食/}).click();
    await expect(page.getByText(/未找到全家餐饮模板/)).toBeVisible();
    await expect(picker).toHaveValue("");
    expect(written).toEqual([]);
  } finally { await srv.close(); }
});

test("多份准备记录先核对代号再选择，读取失败或只能删除时不自动开始", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    await init(page,srv);
    const items = [
      {id:"one", code:"样例甲", product:"居家", hasEntry:true},
      {id:"two", code:"样例乙", product:"徒手", reviewRequired:true},
      {id:"other", code:"保留丙", deleteOnly:true},
    ];
    await page.route("**/api/intake/prepare", r => r.fulfill({json:{items}}));
    await page.reload();
    await expect(page.getByText("样例甲 · 核对后开始第 1 周")).toBeVisible();
    await expect(page.getByText("样例乙 · 核对变化")).toBeVisible();
    await expect(page.getByText(/保留丙/)).toHaveCount(0);
    await expect(button(page,"去建档")).toHaveCount(0);
    await button(page,"继续准备").click();
    await expect(button(page,"继续准备")).toHaveCount(2);
    await expect(page.getByText("仅可删除")).toBeVisible();
    await expect(page.getByLabel("档案代号")).toHaveCount(0);
    items.splice(0,2);
    await page.reload();
    await expect(page.getByText("准备记录由原办理账号继续")).toBeVisible();
    await expect(button(page,"继续准备")).toHaveCount(0);
    await page.route("**/api/intake/prepare", r => r.fulfill({json:{}}), {times:1});
    await page.reload();
    await expect(page.getByText("未能读取待开始记录")).toBeVisible();
    await expect(button(page,"去建档")).toHaveCount(0);
  } finally { await srv.close(); }
});

test("另一页已启用，删除最后一份准备记录后保留正式档案和按身份区分的处理路径", async ({ page, browser }) => {
  const srv = await startLiveTestServer();
  const member = await browser.newPage();
  try {
    await init(page, srv);
    const username = "linked";
    await api(page, "/api/admin/users", { username, role: "member", password });
    await button(page, "去建档").click();
    await createProfileByWizard(page, { ...adult, who: "managed", member: username, saveComplete: true });
    await expect(button(page, "删除准备记录")).toBeVisible();
    await member.goto(srv.baseUrl);
    const login = () => api(member, "/api/auth/login", { username, password, kind: "web" });
    await login();
    const preview = await api(member, "/api/intake/prepare");
    expect(preview.items).toMatchObject([{ deleteOnly: true, code: adult.code }]);

    const other = await page.context().newPage();
    await other.goto(srv.baseUrl);
    await button(other, "家庭与档案").click();
    await button(other, "继续准备").click();
    await button(other, "没有变化，继续").click();
    await button(other, "今天开始第 1 周").click();
    await expect(other.getByText(/已建档「准备甲」/)).toBeVisible();
    await lateDelete(page);
    await expect(page.getByRole("alert")).toContainText("撤回并删除");
    await expect(page.getByRole("alert")).not.toContainText("手机设置");
    await expect(button(page, "打开筛查")).toBeVisible();
    await expect(button(page, "撤回并删除…")).toBeVisible();

    // 启用后本人必须重新登录。仅回放本人此前可见的列表，删除和后续刷新均走真实服务端。
    await login();
    await member.route("**/api/intake/prepare", (r) => r.fulfill({ json: preview }));
    await member.reload();
    await button(member, "家庭与档案").click();
    await expect(member.getByText("仅可删除")).toBeVisible();
    await member.unroute("**/api/intake/prepare");
    await lateDelete(member);
    await expect(member.getByRole("alert")).toContainText("手机设置");
    await expect(member.getByRole("alert")).toContainText("请管理者");
    await expect(button(member, "撤回并删除…")).toHaveCount(0);
    await expect(button(member, "打开筛查")).toHaveCount(0);
    expect((await api(page, "/api/profiles")).profiles).toMatchObject([{ code: adult.code }]);
  } finally {
    await member.close();
    await srv.close();
  }
});

test("筛查不适用在触发题旁立即说明，停止引导作答，允许改答或退出", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await button(page, "去建档").click();
    await createProfileByWizard(page, {
      ...adult,
      afterScreen: async () => {
        // 返回须知后重新进入，原题全部未答，另留一项拿不准。
        page.once("dialog", (dialog) => dialog.accept());
        await button(page, "上一步").click();
        await button(page, "下一步").click();
        await expect(page.getByText("已答 0 / 12")).toBeVisible();
        await page.setViewportSize({ width: 390, height: 844 });
        const waiting = page.getByRole("group", { name: /BMI/ }).getByRole("button", { name: "拿不准" });
        await waiting.click();
        await expect(button(page, "先答其他题")).toBeVisible();
        const item = page.locator(".entry-questions section", { hasText: /怀孕，或产后/ });
        const alert = item.getByRole("alert");
        const yes = item.getByRole("button", { name: "是", exact: true });
        await yes.click();
        await expect(alert).toContainText("这份计划不适用");
        await expect(alert).toContainText("本模板不覆盖，请先问医生");
        await expect(alert).toBeInViewport();
        await expect(page.getByRole("button", { name: /找到未答题|定位待核实项|先答其他题/ })).toHaveCount(0);
        await expect(page.getByRole("group", { name: /近一年内做过体检吗/ })).toHaveCount(0);
        await expect(button(page, "下一步")).toBeDisabled();
        await expect(button(page, "保存进度，稍后继续")).toBeDisabled();
        await item.getByRole("button", { name: "否", exact: true }).click();
        await expect(alert).toHaveCount(0);
        await expect(waiting).toHaveAttribute("aria-pressed", "true");
        await expect(button(page, "先答其他题")).toBeVisible();
        await yes.click();
        await button(page, "退出筛查，返回家庭与档案").click();
        return "exit";
      },
    });
    await expect(button(page, "新建档案")).toBeVisible();
    expect((await api(page, "/api/intake/prepare")).items).toHaveLength(0);
    expect((await api(page, "/api/profiles")).profiles).toHaveLength(0);
  } finally {
    await srv.close();
  }
});

test("排课只有一份可以继续的准备记录，读取失败可重试，返回后不会再次打开", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await button(page, "去建档").click();
    await createProfileByWizard(page, { ...adult, saveComplete: true });
    await button(page, "排课中心").click();
    await page.route("**/api/intake/prepare/*", (r) =>
      r.fulfill({ status: 503, json: { message: "暂时无法读取这条准备记录" } }), { times: 1 });
    await button(page, "继续准备").click();
    await expect(page.getByRole("alert")).toContainText("未能打开准备记录");
    await expect(page.getByRole("heading", { name: "待开始" })).toBeVisible();
    await button(page, "排课中心").click();
    await button(page, "继续准备").click();
    await expect(page.getByText("待开始 · 继续准备")).toBeVisible();
    await button(page, "返回档案").click();
    await expect(page.getByRole("heading", { name: "待开始" })).toBeVisible();
    await expect(button(page, "继续准备")).toBeVisible();
    expect(new URL(page.url()).search).toBe("");
  } finally {
    await srv.close();
  }
});

test("首屏只显示建档所需内容，代号预查不写档，退出前提示，建好可直接进入本档排课", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await button(page, "去建档").click();
    await expect(page.getByText(/登录和绑定的设备/)).toHaveCount(0);
    await expect(page.getByText("成年交接")).toHaveCount(0);
    await page.getByRole("button", { name: /^我自己/ }).click();
    const code = page.getByLabel("档案代号");
    for (const text of ["竹 叶", "竹/叶", "竹\\叶", "竹".repeat(21)]) {
      await code.fill(text);
      await expect(page.getByRole("alert")).toContainText("代号格式不符");
      await expect(button(page, "下一步")).toBeDisabled();
    }
    await page.route("**/api/intake/identity", r => r.abort(), { times: 1 });
    await code.fill("暂不建档");
    await expect(button(page, "重新核对")).toBeVisible();
    await expect(button(page, "下一步")).toBeDisabled();
    await button(page, "重新核对").click();
    await expect(page.getByText(/代号当前可用/)).toBeVisible();
    page.once("dialog", d => d.dismiss());
    await button(page, "退出建档").click();
    await expect(code).toHaveValue("暂不建档");
    page.once("dialog", d => d.accept());
    await button(page, "退出建档").click();
    expect((await api(page, "/api/profiles")).profiles).toHaveLength(0);
    await button(page, "新建档案").click();
    await createProfileByWizard(page, adult);
    await expect(page.getByText(/已建档「准备甲」。尚未发布课程/)).toBeVisible();
    const id = (await api(page, "/api/profiles")).profiles[0].id;
    await button(page, "去排课").click();
    await expect(page.getByLabel("切换当前档案")).toHaveValue(id);
    await expect(page.getByRole("button", { name: /发布第 1 周/ })).toBeVisible();
    await button(page, "家庭与档案").click();
    await button(page, "新建档案").click();
    await page.getByRole("button", { name: /家里的老人、成年人/ }).click();
    await code.fill(adult.code);
    await expect(page.getByRole("alert")).toContainText("代号不可用");
    await expect(button(page, "下一步")).toBeDisabled();
  } finally {
    await srv.close();
  }
});
