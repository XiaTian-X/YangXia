// 所有日期均由一次性服务端提供。仅操作合成资料，确认、保存、启用和取消均从各自的界面办理。
import { expect, test, type Page } from "@playwright/test";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createProfileByWizard, fillStarterTests, type Persona } from "./wizard.ts";

type Server = Awaited<ReturnType<typeof startLiveTestServer>>;
const password = "AdminPass123!";
const btn = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
async function init(page: Page, srv: Server) {
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="confirmPassword"]').fill(password);
  await btn(page, "创建管理员并进入").click();
  await btn(page, "去建档").click();
}

const younger: Persona = {
  stage: "18–39 岁",
  birth: "1995-07",
  code: "起始丁",
  venue: "什么器械都没有",
  product: "18-39岁-纯徒手版",
  gear: ["门框划船"],
  body: "不记",
  entry: fillStarterTests,
  startDate: "2026-11-02",
};

test("手机窄屏下读失败可恢复，发布响应丢失先核对，计划单失败保留已发布课程", async ({ page }) => {
  const srv = await startLiveTestServer();
  let published = 0;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await init(page, srv);
    await page.route("**/api/intake/prepare", (route) => route.abort());
    await page.reload();
    await expect(page.getByText("未能读取待开始记录")).toBeVisible();
    await expect(btn(page, "去建档")).toHaveCount(0);
    await page.unroute("**/api/intake/prepare");
    await btn(page, "重新读取待开始记录").click();
    await btn(page, "去建档").click();
    await createProfileByWizard(page, younger);
    await page.route("**/schedule/check", (route) => route.abort(), { times: 1 });
    await page.reload();
    const publish = page.getByRole("button", { name: /发布第 1 周 腿臀训练课程/ });
    await expect(page.getByText("部分排课条件还未核实")).toBeVisible();
    await expect(publish).toBeDisabled();
    await btn(page, "重试检查").click();
    await expect(publish).toBeEnabled();
    await page.route("**/schedule/preview", (route) => route.abort(), { times: 1 });
    await page.getByRole("checkbox", { name: /半量课/ }).check();
    await expect(btn(page, "重新读取预览")).toBeVisible();
    await expect(page.getByText("等待预览")).toHaveCount(0);
    await expect(publish).toBeDisabled();
    await btn(page, "重新读取预览").click();
    await expect(publish).toBeEnabled();
    await page.getByRole("checkbox", { name: /半量课/ }).uncheck();
    await page.route("**/courses/publish", async (route) => {
      published++;
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    });
    await publish.click();
    await expect(page.getByText("尚未确认操作结果")).toBeInViewport();
    await expect(publish).toBeDisabled();
    // 主动重读和档案版本更新都可能触发请求，在用户点“重新读取计划单”前维持故障。
    await page.route("**/documents", (route) => route.abort());
    await btn(page, "重新读取并检查").click();
    await expect(page.getByText("已发布课程（1）")).toBeVisible();
    await expect(btn(page, "重新读取计划单")).toBeVisible();
    await page.unroute("**/documents");
    await btn(page, "重新读取计划单").click();
    await expect(page.getByText(/暂无适用的本周计划单/)).toBeVisible();
    expect(published).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  } finally {
    await srv.close();
  }
});

test("同一档案恢复前台保留待核记录，换日不带入上次发课确认", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    srv.setNow(new Date("2026-11-02T15:59:00Z"));
    await init(page, srv);
    await createProfileByWizard(page, younger);
    // 用两份固定的界面响应隔离同日与跨日状态，正式日期拒绝另由 day-events 服务测试覆盖。
    await page.route("**/schedule", async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...(await res.json()), age: "a65" } });
    });
    await page.route("**/day-overview", async (route) => {
      const res = await route.fetch();
      await route.fulfill({
        response: res,
        json: {
          ...(await res.json()),
          medical: { count: 1, key: "m" },
          conflicts: [{ date: "2026-11-01", key: "r", options: [
            { id: "x", name: "合成", part: 1, group: "g" },
            { id: "old", name: "腿臀训练 · 第 2 部分，共 3 部分", part: 1, group: "old" },
          ] }],
        },
      });
    });
    await page.reload();
    const fall = page.locator("#option-noFall");
    const keep = page.getByRole("checkbox", { name: /记录 1 · 合成/ });
    const entered = page.getByLabel("医生同意恢复的实际日期");
    await expect(keep).toHaveAccessibleName("记录 1 · 合成 · 第 1 部分");
    await expect(page.getByRole("checkbox", { name: /记录 2/ })).toHaveAccessibleName("记录 2 · 腿臀训练 · 第 2 部分，共 3 部分");
    await keep.check();
    await entered.fill("2026-11-02");
    await fall.check();
    const resume = async () => {
      const loaded = page.waitForResponse("**/day-overview");
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await loaded;
      await expect(keep).toBeEnabled();
    };
    await resume();
    await expect(entered).toHaveValue("2026-11-02");
    await expect(keep).toBeChecked();
    await expect(fall).toBeChecked();
    srv.setNow(new Date("2026-11-02T16:01:00Z"));
    await resume();
    await expect(fall).not.toBeChecked();
    await expect(page.getByText(/已到 2026-11-03/)).toBeVisible();
  } finally {
    await srv.close();
  }
});

test("手机的排课阻断同时在首屏和发布按钮旁显示，能直达真实设置且不代选", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await init(page, srv);
    await createProfileByWizard(page, {
      stage: "40–64 岁",
      code: "定向核对",
      birth: "1979-08",
      venue: "健身房",
      product: "40-64岁-健身房版",
      body: "不记",
      startDate: "2026-11-02",
      entry: async (pg) =>
        pg
          .getByRole("group", { name: /最近 3 个月平均每周几天力量练习/ })
          .getByRole("button", { name: "1 天" })
          .click(),
    });
    const [p] = (await api(page, "/api/profiles")).profiles;
    const path = "/api/profiles/" + p.id;
    const { profile } = await api(page, path);
    await api(
      page,
      path,
      { expectedVersion: p.version, conditionChange: "correction", patch: { conditions: { ...profile.conditions, 骨质疏松: true } } },
      "PATCH",
    );
    await btn(page, "去排课").click();
    await expect(btn(page, "去核对本次意见")).toBeInViewport();
    await expect(page.getByText(/定向核对 的设置 → 医生同意按这份计划练了吗/)).toBeVisible();
    const publish = page.getByRole("button", { name: /发布第 1 周 .* 日课程/ });
    await expect(publish).toBeDisabled();
    await publish.scrollIntoViewIfNeeded();
    const local = page.locator(".publish-card").getByRole("button", { name: /去核对本次意见/ });
    await local.click();
    await expect(page.locator(".task-focus")).toBeFocused();
    await expect(page.locator(".task-focus")).toContainText("医生同意按这份计划练了吗");
    await expect(btn(page, "同意了")).toHaveAttribute("aria-pressed", "false");
    await btn(page, "返回排课重新检查").click();
    await expect(btn(page, "去核对本次意见")).toBeVisible();
    await expect(publish).toBeDisabled();
    expect((await api(page, path + "/schedule")).activeCourses).toHaveLength(0);
  } finally {
    await srv.close();
  }
});

test("手机首屏可直达整周时段，填好后定位预览并给出发布入口", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await createProfileByWizard(page, younger);
    await page.setViewportSize({ width: 320, height: 640 });
    await btn(page, "安排第一练").click();
    const start = btn(page, "安排整周");
    await expect(start).toBeInViewport({ ratio: 1 });
    await start.click();
    await expect(page.getByLabel("正式课统一开始时间")).toBeInViewport({ ratio: 1 });
    await page.getByLabel("正式课统一开始时间").fill("14:00");
    await page.getByLabel("正式课统一结束时间").fill("16:30");
    await btn(page, "按建议安排").click();
    const heading = page.getByRole("heading", { name: "本周预览" });
    await expect(heading).toBeInViewport({ ratio: 1 });
    // 同时检查吸顶导航没有挡住预览标题。
    await expect.poll(() => heading.evaluate(el => {
      const b = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2));
    })).toBe(true);
    await expect(page.getByText(/核对后可直接发布/)).toBeInViewport();
    await expect(btn(page, "发布本周安排")).toBeEnabled();
    await page.getByRole("button", { name: /^2026-11-02 / }).click();
    await btn(page, "返回整周预览").click();
    await expect(heading).toBeInViewport({ ratio: 1 });
  } finally { await srv.close(); }
});

test("同一条训练须知只解释一次，按日期发布只保留实际可用的入口", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page,srv);
    await createProfileByWizard(page,younger);
    let weekly = false;
    await page.route("**/schedule", async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.calendar.managed = weekly;
      await route.fulfill({response,json});
    });
    await page.route("**/schedule/check", async route => {
      const response = await route.fetch();
      const blocked = {code:"CONSENT_REQUIRED", level:"block", kind:"风险告知", by:"本人", role:"本人",
        message:"请本人亲自阅读并确认《训练安全须知》。", target:"consent", affects:["plan","publish"]};
      await route.fulfill({response,json:{...await response.json(), plan:"blocked",publish:"blocked",items:[blocked]}});
    });
    for (weekly of [false,true]) {
      await page.reload();
      await expect(page.getByText("请本人亲自阅读并确认《训练安全须知》。")).toHaveCount(1);
      await expect(page.getByText("生成前需本人确认训练安全须知。")).toBeVisible();
      await expect(page.getByText("发布前需本人确认训练安全须知。")).toHaveCount(weekly?0:1);
      await expect(btn(page,"核对训练须知")).toHaveCount(weekly?1:2);
      await expect(page.locator(".publish-card")).toHaveCount(weekly?0:1);
      await expect(page.getByText(/办完后点“返回排课重新检查”/)).toBeVisible();
    }
    await btn(page,"核对训练须知").click();
    await expect(page.locator('[data-consent="风险告知-本人-训练"]')).toBeFocused();
    await expect(btn(page,"返回排课重新检查")).toBeVisible();
  } finally { await srv.close(); }
});

test("点单份作废要先看清同批所有版本，回执不全先重读而不报成功", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page,srv);
    await createProfileByWizard(page,younger);
    await btn(page,"安排第一练").click();
    await page.getByRole("button", { name: /发布第 1 周 腿臀训练课程/ }).click();
    await expect(page.getByText("已发布课程（1）")).toBeVisible();
    let ids: string[] = [];
    let requests = 0;
    // 用独立响应模拟“同批另一个可选版本”，不实际作废测试资料。
    await page.route("**/schedule", async route => {
      const response = await route.fetch();
      const json = await response.json();
      const course = json.activeCourses[0];
      ids = [course.id, "short-fixture"];
      if (requests < 2) json.activeCourses.push({...course, id: ids[1], variant:"short"});
      else json.activeCourses = [];
      await route.fulfill({response,json});
    });
    await page.route("**/courses/*/invalidate", route => route.fulfill({json:{ids:++requests===1 ? ids.slice(0,1) : ids}}));
    await page.reload();
    const button = btn(page,"作废").first();
    const messages: string[] = [];
    page.on("dialog", async d => { messages.push(d.message()); await d.accept("合成样例"); });
    await button.click();
    expect(messages[0]).toMatch(/全部版本和各部分（共 2 份）.*不能恢复/);
    await expect(page.getByText("尚未确认操作结果")).toBeVisible();
    await expect(page.getByText(/核对已发布课程和作废了的课/)).toBeVisible();
    await expect(button).toBeDisabled();
    await btn(page,"重新读取并检查").click();
    await button.click();
    await expect(page.getByText(/已作废同批全部版本和各部分，共 2 份/)).toBeVisible();
    await expect(page.getByText("已发布课程（0）")).toBeVisible();
    await expect(button).toHaveCount(0);
    expect(requests).toBe(2);
  } finally { await srv.close(); }
});

test("作废后断网不自动刷新档案，周课表保留未保存的编辑，重读后再核对", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await createProfileByWizard(page, younger);
    await btn(page, "安排第一练").click();
    await page.getByRole("button", { name: /发布第 1 周 腿臀训练课程/ }).click();
    await expect(page.getByText("已发布课程（1）")).toBeVisible();
    const sunday = page.getByRole("button", { name: /^2026-11-08 / });
    await sunday.click();
    await btn(page, "当天留空").click();
    await expect(sunday).toContainText("未保存");
    let offline = false;
    let writes = 0;
    let offlineReads = 0;
    await page.route("**/api/**", async route => {
      if (route.request().url().endsWith("/invalidate")) {
        writes++;
        expect((await route.fetch()).ok()).toBe(true);
        offline = true;
      } else if (offline) {
        offlineReads++;
      }
      if (offline) await route.abort("internetdisconnected");
      else await route.continue();
    });
    page.once("dialog", d => d.accept("合成样例"));
    const invalidate = btn(page, "作废").first();
    await invalidate.click();
    await expect(page.getByText("尚未确认操作结果")).toBeVisible();
    await expect(page.getByText(/联网后点“重新读取并检查”，核对已发布课程和作废了的课/)).toBeVisible();
    await expect(invalidate).toBeDisabled();
    await expect(sunday).toContainText("未保存");
    expect(offlineReads).toBe(0);
    offline = false;
    await btn(page, "重新读取并检查").click();
    await expect(page.getByText("已发布课程（0）")).toBeVisible();
    await expect(page.locator("#history-invalidated")).toBeVisible();
    await expect(sunday).toContainText("未保存");
    expect(writes).toBe(1);
  } finally { await srv.close(); }
});

test("计划单收到空白或残缺的成功响应时提示核对，权限失效仍关闭页面", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await createProfileByWizard(page, younger);
    await btn(page, "安排第一练").click();
    const plan = btn(page, "生成 / 更新本周计划单");
    let writes = 0;
    await page.route("**/plan-sheet", async route => {
      writes++;
      if (writes === 1) return route.fulfill({ status: 200, body: "" });
      if (writes === 2) {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        return route.fulfill({ response, json: { ...await response.json(), contentMd: " " } });
      }
      return route.fulfill({ status: 401, json: { code: "UNAUTHORIZED" } });
    });
    for (const attempt of [1, 2]) {
      await plan.click();
      await expect(page.getByText("尚未确认操作结果")).toBeVisible();
      await expect(page.getByText("未能核实本周个人计划单的生成结果。")).toBeVisible();
      await expect(page.getByText(/本周个人计划单已生成/)).toHaveCount(0);
      await expect(plan).toBeDisabled();
      await btn(page, "重新读取并检查").click();
      await expect(plan).toBeEnabled();
      expect(writes).toBe(attempt);
    }
    await expect(page.locator(".schedule-page .md-view")).toBeVisible();
    await plan.click();
    await expect(page.getByText(/登录或档案权限已变化，旧页面已关闭/)).toBeVisible();
    await expect(plan).toHaveCount(0);
  } finally { await srv.close(); }
});
