// 通用网页入口仅使用临时服务和合成档案。选择“待开始”无需先打开另一人的正式档案。
import { expect, test, type Page } from "@playwright/test";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createProfileByWizard, type Persona } from "./wizard.ts";

type Server = Awaited<ReturnType<typeof startLiveTestServer>>;
const password = "AdminPassword123";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const example: Persona = {
  code: "合成正式档",
  who: "managed",
  stage: "18–39 岁",
  venue: "健身房",
  birth: "1992-07",
  product: "18-39岁-健身房版",
  body: "不记",
  startDate: "2026-11-02",
  entry: async (page) =>
    page
      .getByRole("group", { name: /最近 3 个月平均每周几天力量练习/ })
      .getByRole("button", { name: "1 天", exact: true })
      .click(),
};
async function setup(page: Page, srv: Server) {
  await page.goto(srv.baseUrl);
  for (const [name, value] of Object.entries({ password, confirmPassword: password, setupCode: srv.setupCode })) {
    await page.locator('input[name="' + name + '"]').fill(value);
  }
  await button(page, "创建管理员并进入").click();
  await button(page, "去建档").click();
}

test("选档时同标签再次打开手机入口、刷新或切换账号，都先核对账号再读取档案", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await setup(page, srv);
    await createProfileByWizard(page, example);
    await api(page, "/api/admin/users", { username: "second", role: "member", password });
    await page.goto("about:blank");
    const reads: string[] = [];
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      if (path.startsWith("/api/profiles")) reads.push(path);
    });
    const confirm = button(page, "用此账号继续");
    const checkAccount = async (username: string) => {
      await expect(confirm).toBeVisible();
      await expect(page.getByText(/网页当前登录的是/)).toContainText(username);
      await expect(page.getByText(example.code, { exact: true })).toHaveCount(0);
      expect(reads).toEqual([]);
    };
    const openList = async () => {
      await confirm.click();
      await expect(page.getByRole("group", { name: "选择原档案" })).toContainText(example.code);
      expect(reads.splice(0)).toEqual(["/api/profiles"]);
    };
    await page.goto(srv.baseUrl + "/#/open");
    await checkAccount("admin");
    await openList();
    // 同一文档只改变片段，模拟浏览器在 hashchange 送达前恢复焦点。
    await page.evaluate(() => {
      window.location.hash = "#/open";
      window.dispatchEvent(new Event("focus"));
    });
    await checkAccount("admin");
    await openList();
    await page.reload();
    await checkAccount("admin");
    await openList();
    await button(page, "切换账号").click();
    await page.getByLabel("用户名").fill("second");
    await page.getByLabel("密码").fill(password);
    await button(page, "登录").click();
    await checkAccount("second");
    await confirm.click();
    await expect(page.getByText(/还没有正式档案/)).toBeVisible();
    await expect(page.getByText(example.code, { exact: true })).toHaveCount(0);
    expect(reads).toEqual(["/api/profiles"]);
  } finally {
    await srv.close();
  }
});

test("正式档与待开始并存时可直接继续准备，切回前台也不自动选择他人", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await setup(page, srv);
    await createProfileByWizard(page, example);
    await button(page, "新建档案").click();
    await createProfileByWizard(page, { ...example, who: "self", code: "合成待办", saveComplete: true });
    await page.goto("about:blank");
    const detailed: string[] = [];
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      if (path.startsWith("/api/profiles/")) detailed.push(path);
    });
    await page.goto(srv.baseUrl + "/#/open");
    await button(page, "用此账号继续").click();
    await expect(page.getByText(/家庭与档案 → 待开始 → 继续准备/)).toBeVisible();
    await button(page, "查看待开始记录").click();
    await expect(page.getByRole("heading", { name: "待开始" })).toBeVisible();
    const verified = page.waitForResponse("**/api/profiles");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await verified;
    await expect(page.getByLabel("切换当前档案")).toHaveValue("");
    await expect(page.getByRole("heading", { name: /的设置/ })).toHaveCount(0);
    await button(page, "继续准备").click();
    await expect(page.getByRole("heading", { name: /合成待办/ })).toBeVisible();
    expect(detailed).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("用此账号继续时窗口重新聚焦，旧核验晚返回仍能选档，完成入门后可转排课核对年度待办", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await setup(page, srv);
    await createProfileByWizard(page, example);
    srv.setNow(new Date("2027-11-03T03:00:00Z"));
    await api(page, "/api/auth/login", { username: "admin", password, kind: "web" });
    await page.goto("about:blank");
    await page.goto(srv.baseUrl + "/#/open");
    await expect(button(page, "用此账号继续")).toBeVisible();

    let showList!: () => void;
    const waitList = new Promise<void>((resolve) => {
      showList = resolve;
    });
    let completeAuth!: () => void;
    const waitAuth = new Promise<void>((resolve) => {
      completeAuth = resolve;
    });
    await page.route(
      "**/api/profiles",
      async (route) => {
        await waitList;
        await route.continue();
      },
      { times: 1 },
    );
    let checks = 0;
    await page.route("**/api/auth/me", async (route) => {
      if (++checks === 1) await waitAuth;
      await route.continue();
    });
    const reading = page.waitForRequest("**/api/profiles");
    await button(page, "用此账号继续").click();
    await reading;
    const verifying = page.waitForRequest("**/api/auth/me");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await verifying;
    showList();
    await expect(page.locator(".open-original h1")).toHaveText("选择要核对的原档案");
    completeAuth();
    await page
      .getByRole("group", { name: "选择原档案" })
      .getByRole("button", { name: /合成正式档/ })
      .click();
    await expect(page.getByText(/排课中心会检查年度复评/)).toBeVisible();
    await button(page, "去排课检查其他待办").click();
    await expect(page.locator(".schedule-page")).toBeVisible();
    await expect(page.locator(".schedule-status").first()).toBeVisible();
  } finally {
    await srv.close();
  }
});

test("查看原记录按实际类型定位，旧复盘、评估、资料只读，不进入补填表单", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await setup(page, srv);
    await createProfileByWizard(page, example);
    const id = await page.getByLabel("切换当前档案").inputValue();
    const path = "**/api/profiles/" + id + "/";
    // 用合成的历史受阻提示覆盖各分支，目标照常从独立站点加载。部分原记录以只读样例替换。
    let historyTarget = "invalidated";
    const blocked = () => ({ historyTarget, reason: "原档有 2026-11-02 的历史记录，请核对原记录。" });
    await page.route(path + "entry-preparation", (route) =>
      route.fulfill({
        json: {
          ...blocked(),
          eligible: false,
          complete: false,
          annual: true,
          blockedReason: "history",
        },
      }),
    );
    await page.route(path + "schedule/check", async (route) => {
      const { expectedVersion, templateHash, date } = route.request().postDataJSON();
      await route.fulfill({
        json: {
          profileId: id,
          version: expectedVersion,
          templateHash,
          date,
          plan: "blocked",
          publish: "blocked",
          items: [
            {
              code: "ENTRY_ASSESSMENT_MISSING",
              role: "本人",
              level: "block",
              affects: ["plan", "publish"],
              message: blocked().reason,
              target: "entry",
              historyTarget,
              reason: "查看原记录",
            },
          ],
        },
      });
    });
    const schedule = await api(page, "/api/profiles/" + id + "/schedule");
    await page.route(
      path + "schedule",
      (route) =>
        route.fulfill({
          json: {
            ...schedule,
            invalidatedCourses: [{ id: "history", segment: 1, week: 1, day: "A", invalidatedReason: "合成作废记录" }],
          },
        }),
      { times: 1 },
    );
    await page.route(path + "reviews", (route) =>
      route.fulfill({ json: { reviews: [{ id: "sample", startDate: "2026-11-02", reviewMd: "合成周复盘原文" }] } }),
    );
    await page.route(path + "documents", (route) =>
      route.fulfill({
        json: {
          documents: [
            {
              id: "sample",
              docType: "menu",
              title: "合成菜单",
              contentMd: "合成菜单原文",
              updatedAt: "2026-11-02",
            },
          ],
        },
      }),
    );
    const forms: string[] = [];
    page.on("request", (r) => {
      if (/\/(reviews|assessments)\/form/.test(r.url())) forms.push(r.url());
    });
    const lookup = button(page, "查看原记录");
    for (const [target, location] of [
      ["invalidated", "#history-invalidated"],
      ["courses", "#history-courses"],
      ["sessions", "#history-sessions"],
      ["day", "section#day-overview"],
    ]) {
      historyTarget = target;
      await page.reload();
      await lookup.click();
      await expect(page.locator(location)).toBeFocused();
      await expect(page.locator(location)).toBeInViewport();
    }
    historyTarget = "reviews";
    await page.reload();
    await lookup.click();
    await expect(page.getByText("合成周复盘原文")).toBeVisible();
    await expect(page.getByRole("tab", { name: "周复盘与个人进度" })).toHaveCount(0);
    historyTarget = "assessments";
    await button(page, "家庭与档案").click();
    await lookup.click();
    await expect(page.getByRole("heading", { name: "做过的评估" })).toBeVisible();
    await expect(page.getByText(/2026-11-02 · 入门/)).toBeVisible();
    expect(forms).toEqual([]);
    historyTarget = "docs";
    await button(page, "评估与复盘").click();
    await page.getByRole("tab", { name: "评估", exact: true }).click();
    await page.getByRole("tab", { name: "入门", exact: true }).click();
    await lookup.click();
    await expect(page.getByText("合成菜单原文")).toBeVisible();
    await expect(page.getByRole("group", { name: "新写资料" })).toHaveCount(0);
    await button(page, "返回排课中心").click();
    await expect(page.locator(".schedule-page")).toBeVisible();
    await expect(lookup).toBeVisible();
  } finally {
    await srv.close();
  }
});
