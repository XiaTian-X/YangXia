// 仅使用隔离测试站点和合成资料。跨日时重登浏览器，绝不使用手机令牌作为网页会话。
import { expect, test, type Page } from "@playwright/test";
import { startLiveTestServer } from "./server.ts";
import { api } from "./api.ts";
import { createByApi } from "./wizard.ts";

type Server = Awaited<ReturnType<typeof startLiveTestServer>>;
const pw = "AdminPassword123";
const annual = "补办入门和年度复评";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const choose = (page: Page, label: RegExp, name: string) =>
  page.getByRole("group", { name: label }).getByRole("button", { name, exact: true }).click();
const submit = (page: Page) => button(page, "确认补办两项并从今天开始");

async function login(page: Page, srv: Server, date: string) {
  srv.setNow(new Date(date + "T03:00:00Z"));
  await api(page, "/api/auth/login", { username: "admin", password: pw, kind: "web" });
  await page.reload();
}
async function original(page: Page, srv: Server, older = false, managed = false) {
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill(pw);
  await page.locator('input[name="confirmPassword"]').fill(pw);
  await button(page, "创建管理员并进入").click();
  await expect(button(page, "去建档")).toBeVisible();
  const answers = {
    stage: older ? "40–64 岁" : "18–39 岁",
    venue: "gym",
    product: older ? "40-64岁-健身房版" : "18-39岁-健身房版",
  };
  const { form } = await api(page, "/api/intake/form", answers);
  const screening = Object.fromEntries(form.screening.items.map((q: string) => [q, "否"]));
  const { id } = await createByApi(page, api, "/api/profiles/from-intake", {
    isManaged: managed,
    input: {
      code: "合成旧档",
      birth: older ? "1979-07" : "1992-07",
      body: "不记",
      startDate: "2026-11-02",
      timezone: "Asia/Shanghai",
      answers: { ...answers, screening },
    },
  });
  await login(page, srv, "2027-11-03");
  await expect(button(page, "去重新筛查")).toBeVisible();
  return "/api/profiles/" + id;
}
async function rescreen(page: Page) {
  await button(page, "去重新筛查").click();
  await page.getByLabel(/逐项重新核对全部答案/).check();
  await button(page, "保存本次筛查").click();
  await expect(button(page, annual)).toBeVisible();
}
async function begin(page: Page) {
  await button(page, "从未开始").click();
  await page.getByLabel("本人已阅读并同意本次准备说明").check();
  await page.getByLabel(/本人已核对年度事项/).check();
  await button(page, "继续核对前提").click();
}
async function evaluate(page: Page) {
  await choose(page, /最近 3 个月平均每周几天力量练习/, "1 天");
  await button(page, "下一步").click();
  await expect(page.getByText("这次将保存两份记录")).toBeVisible();
}
for (const action of ["save", "publish", "pause"] as const) test(`旧档入门前误操作 ${action} 后刷新仍能补办，保留暂停`, async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = await original(page, srv);
    await rescreen(page);
    await page.reload();
    await expect(button(page, annual)).toBeVisible();
    await expect(page.getByRole("region", { name: "按日期安排课程" })).toHaveCount(0);
    srv.priorEmptyCalendar(path.split("/").at(-1)!, action, "2027-11-03");
    await page.reload();
    await expect(page.getByText("完成入门评估后再排课")).toBeVisible();
    for (const name of ["暂停计划", "恢复计划", "本周留空", "保存本周草稿", "发布本周安排"])
      await expect(button(page, name)).toHaveCount(0);
    expect((await api(page, path + "/entry-preparation")).eligible).toBe(true);
    await button(page, annual).click();
    await begin(page);
    await evaluate(page);
    await submit(page).click();
    await button(page, "去排课").click();
    await expect(page.getByRole("region", { name: "按日期安排课程" })).toBeVisible();
    await expect(button(page, action === "pause" ? "恢复计划" : "暂停计划")).toBeVisible();
    expect((await api(page, path + "/schedule")).calendar.paused).toBe(action === "pause");
  } finally { await srv.close(); }
});
test("Android 通用入口在核实浏览器账号前不读档案。选对代号后可完成两份记录，提交失联仅核对回执", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const path = await original(page, srv);
    await rescreen(page);
    await page.goto("about:blank");
    const requests: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/api/profiles")) requests.push(r.url());
    });
    await page.goto(srv.baseUrl + "/#/open");
    await expect(button(page, "用此账号继续")).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByText("网页当前登录的是", { exact: false })).toBeVisible();
    expect(requests).toHaveLength(0);
    await expect(page.getByText("合成旧档", { exact: true })).toHaveCount(0);
    await button(page, "用此账号继续").click();
    await page
      .getByRole("group", { name: "选择原档案" })
      .getByRole("button", { name: /合成旧档/ })
      .click();
    expect(new URL(page.url()).hash).toBe("");
    await button(page, annual).click();
    await button(page, "拿不准").click();
    await expect(page.getByText(/不要卸载、解绑或清除缓存/)).toBeVisible();
    await expect(button(page, "继续核对前提")).toHaveCount(0);
    await begin(page);
    await evaluate(page);
    await expect(submit(page)).toBeEnabled();
    let starts = 0;
    await page.route("**/api/intake/prepare", async (route) => {
      const req = route.request();
      if (req.method() === "POST" && req.postDataJSON().action === "start") {
        starts++;
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort();
      } else await route.continue();
    });
    await submit(page).click();
    await button(page, "核对办理结果").click();
    await expect(button(page, "去排课")).toBeVisible();
    await button(page, "查看两份记录").click();
    await expect(page.getByRole("heading", { name: "做过的评估" })).toBeVisible();
    await expect(page.getByText(/2027-11-03 · 触发 · 满一年/)).toBeVisible();
    await expect(page.getByText(/2027-11-03 · 入门/)).toBeVisible();
    expect((await api(page, path + "/schedule")).activeCourses).toEqual([]);
    expect(starts).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  } finally {
    await srv.close();
  }
});
test("代管家庭跨日继续，保留重筛、待办和意见的各自日期，必须由本人确认", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await page.setViewportSize({ width: 360, height: 502 });
    const path = await original(page, srv, true, true);
    await rescreen(page);
    await button(page, annual).click();
    await begin(page);
    await choose(page, /近一年内做过体检吗/, "是，等结果");
    await choose(page, /量过血压/, "否");
    await choose(page, /已经量过了吗/, "是");
    await button(page, "保存已核对的资料，稍后继续").click();
    const saved = page.getByRole("status").filter({ hasText: "已保存核实过的事项" });
    await expect(saved).toContainText("家庭与档案 → 合成旧档 的设置");
    await expect(saved).toBeFocused();
    await expect(saved).toBeInViewport({ ratio: 0.9 });
    await expect(saved.getByRole("button", { name: "去排课" })).toHaveCount(0);
    await button(page,"查看续办入口").click();
    const resume = button(page, "继续补办");
    await expect(resume).toBeInViewport({ ratio: 1 });
    // 元素在可视区内也可能被吸底导航遮住，核对按钮实际可点的下边缘。
    expect(await resume.evaluate(el => {
      const b = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(b.left + b.width / 2, b.bottom - 2));
    })).toBe(true);
    expect((await api(page, path + "/assessments")).assessments).toHaveLength(0);
    await login(page, srv, "2027-11-05");
    await button(page, "继续补办").click();
    await begin(page);
    await choose(page, /近一年内做过体检吗/, "是，已拿到结果");
    await button(page, "已明确同意按这份计划练习").click();
    const date = page.getByLabel(/医生同意的日期/);
    await expect(date).toHaveAttribute("min", "2027-11-03");
    await date.fill("2027-11-04");
    await button(page, "下一步").click();
    await evaluate(page);
    await expect(page.getByText(/年度复评.*2027-11-05.*2027-11-03/)).toBeVisible();
    await expect(submit(page)).toBeDisabled();
    await page.getByLabel(/本人已确认年度复评和入门结果属实/).check();
    await submit(page).click();
    await expect(button(page, "查看两份记录")).toBeVisible();
    const { profile } = await api(page, path);
    expect(profile).toMatchObject({
      startDate: "2027-11-05",
      screening: { date: "2027-11-03", annualFrom: "2027-11-03", doctorDate: "2027-11-04" },
    });
  } finally {
    await srv.close();
  }
});
test("旧授权和空档冲突时只说明设备核对，不让使用者重复重筛、解绑或补写评估", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await original(page, srv);
    const response = await page.request.post(srv.baseUrl + "/api/auth/login", {
      headers: {
        "X-YangXia-Identity": "1",
        "X-YangXia-Client": "android/3",
        "X-YangXia-Course": "3",
        "X-YangXia-CSRF": "1",
        Origin: srv.baseUrl,
      },
      data: { username: "admin", password: pw, kind: "mobile_account" },
    });
    expect(response.ok()).toBe(true);
    await login(page, srv, "2027-11-04");
    await expect(button(page, "去重新筛查")).toHaveCount(0);
    await button(page, "查看如何核对设备").click();
    await expect(page.getByText(/同步用于补齐记录/)).toBeVisible();
    await expect(button(page, annual)).toHaveCount(0);
    await expect(button(page, "继续补办")).toHaveCount(0);
    await expect(page.getByText(/联系部署者/)).toHaveCount(0);
  } finally {
    await srv.close();
  }
});
test("报告有变化后先停用旧结果，重开必须逐题核对，不能直接测试", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = await original(page, srv);
    await rescreen(page);
    await page.reload();
    await button(page, annual).click();
    await button(page, "从未开始").click();
    await button(page, "情况有变化或拿不准，重新核对").click();
    await expect(page.getByText(/已暂停原资格/)).toBeVisible();
    expect((await api(page, path)).profile.screening.recheckPending).toBe(true);
    await page.reload();
    await button(page, "去补齐筛查").click();
    await expect(page.locator(".screen-item")).toHaveCount(12);
    await expect(page.locator(".screen-item input:checked")).toHaveCount(0);
    await expect(button(page, "保存本次筛查")).toBeDisabled();
    await expect(button(page, annual)).toHaveCount(0);
  } finally {
    await srv.close();
  }
});
test("旧筛查表恢复前台时另一页已补办并发课，仍可报告变化并停课", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = await original(page, srv);
    await button(page, "去重新筛查").click();
    await expect(page.getByLabel(/逐项重新核对全部答案/)).toBeVisible();
    const originalProof = await api(page, path + "/entry-preparation");
    const other = await page.context().newPage();
    await other.goto(srv.baseUrl);
    await rescreen(other);
    await button(other, annual).click();
    await begin(other);
    await evaluate(other);
    await submit(other).click();
    await expect(button(other, "去排课")).toBeVisible();
    await api(other, path + "/courses/publish", { week: 1, day: "A" });
    expect((await api(other, path + "/schedule")).activeCourses.length).toBeGreaterThan(0);
    const refreshed = page.waitForResponse((r) => r.url().endsWith(path + "/entry-preparation") && r.ok());
    await page.bringToFront();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    expect((await (await refreshed).json()).complete).toBe(true);
    await expect(button(page, "有变化或拿不准")).toBeVisible();
    const form = await api(page, path + "/screening");
    const item = form.notCovered[0].item;
    const request = page.waitForRequest((r) => r.url().endsWith(path + "/entry-preparation/recheck"));
    await page.locator(".screen-item").filter({ hasText: item }).getByLabel("是", { exact: true }).check();
    expect((await request).postDataJSON()).toEqual({
      expectedVersion: originalProof.version,
      recheckTicket: originalProof.recheckTicket,
    });
    await expect(page.getByText(/已暂停原资格/)).toBeVisible();
    await expect(page.getByText(/这份计划不适用/).first()).toBeVisible();
    expect((await api(other, path)).profile.screening.recheckPending).toBe(true);
    expect((await api(other, path + "/schedule")).activeCourses).toHaveLength(0);
    await other.close();
  } finally {
    await srv.close();
  }
});

test("旧档缺题时第一次补答“是”也先暂停，退出不能恢复旧资格", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = await original(page, srv);
    srv.beforeScreeningUpgrade(path.split("/").at(-1)!);
    await page.reload();
    await button(page, "去补齐筛查").click();
    // 确认服务端还没回包时，也不跳回未选状态。回包后校验实际触发这一项。
    const first = page.locator(".screen-item").filter({ hasText: "需补答" }).first();
    const field = await first.getByLabel("是", { exact: true }).getAttribute("name");
    let resume!: () => void;
    const waitForChoice = new Promise<void>((resolve) => {
      resume = resolve;
    });
    await page.route("**/entry-preparation/recheck", async (route) => {
      await waitForChoice;
      await route.continue();
    });
    await expect(first.locator("input:checked")).toHaveCount(0);
    try {
      await first.getByLabel("是", { exact: true }).check();
      await expect(first.getByLabel("是", { exact: true })).toBeChecked();
      await expect(button(page, "保存本次筛查")).toBeDisabled();
    } finally {
      resume();
    }
    await expect(page.locator('input[name="' + field + '"]:checked')).toBeEnabled();
    await expect(page.getByText(/已暂停原资格/)).toBeVisible();
    await expect(button(page, "保存本次筛查")).toBeDisabled();
    await page.reload();
    expect((await api(page, path)).profile.screening.recheckPending).toBe(true);
    await expect(button(page, "去补齐筛查")).toBeVisible();
  } finally {
    await srv.close();
  }
});
