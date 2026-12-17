import { expect, test, type Page } from "@playwright/test";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";

test("Android 补办入口保留 HTTPS 端口与 /Family/ 基路径，核对账号后才可选档", async ({ page, request }) => {
  const srv = await startLiveTestServer();
  const site = "https://home.yangxia.test:9443/Family/";
  const password = "AdminPassword123!";
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  try {
    // 用独立的 API 会话构造过期的合成空档。浏览器没有继承这份会话。
    const setup = await request.post(srv.baseUrl + "/api/setup/init", {
      data: { username: "admin", password, setupCode: srv.setupCode },
    });
    expect(setup.ok()).toBe(true);
    const { sessionId } = await setup.json();
    const fixture = async (_page: Page, path: string, body?: unknown) => {
      const res = await request.fetch(srv.baseUrl + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { Origin: srv.baseUrl, "X-YangXia-CSRF": "1", "X-YangXia-Session": sessionId },
        data: body,
      });
      expect(res.ok(), path).toBe(true);
      return res.json();
    };
    const answers = { stage: "18–39 岁", venue: "gym", product: "18-39岁-健身房版" };
    const { form } = await fixture(page, "/api/intake/form", answers);
    const screening = Object.fromEntries(form.screening.items.map((q: string) => [q, "否"]));
    const { id } = await createByApi(page, fixture, "/api/profiles/from-intake", {
      input: {
        code: "子路径旧档",
        birth: "1992-07",
        body: "不记",
        startDate: "2026-11-02",
        timezone: "Asia/Shanghai",
        answers: { ...answers, screening },
      },
    });
    srv.setNow(new Date("2027-11-03T03:00:00Z"));

    // 模拟只托管 /Family/ 的反向代理。任何请求都不能意外转到根站或其他站点。
    const requests: string[] = [];
    const outside: string[] = [];
    await page.route("**/*", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      requests.push(url.pathname);
      if (!req.url().startsWith(site)) {
        outside.push(url.origin + url.pathname);
        return route.abort();
      }
      const path = url.pathname.slice("/Family".length) + url.search;
      const headers = await req.allHeaders();
      const response = await route.fetch({
        url: srv.baseUrl + path,
        headers: { ...headers, host: new URL(srv.baseUrl).host, origin: srv.baseUrl, referer: srv.baseUrl + "/" },
        maxRedirects: 0,
      });
      await route.fulfill({ response });
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(site + "#/open");
    await page.getByLabel("用户名").fill("admin");
    await page.getByLabel("密码").fill(password);
    await button("登录").click();
    await expect(button("用此账号继续")).toBeVisible();
    await expect(page.getByText("网页当前登录的是", { exact: false })).toContainText("admin");
    expect(requests.some((path) => path.includes("/api/profiles"))).toBe(false);
    await expect(page.getByText("子路径旧档")).toHaveCount(0);

    await button("用此账号继续").click();
    await page.getByRole("group", { name: "选择原档案" }).getByRole("button", { name: /子路径旧档/ }).click();
    await expect(page).toHaveURL(site);
    await button("去核对筛查").click();
    await page.getByLabel(/逐项重新核对全部答案/).check();
    await button("保存本次筛查").click();
    await button("补办入门和年度复评").click();
    await button("从未开始").click();
    await page.getByLabel("本人已阅读并同意本次准备说明").check();
    await page.getByLabel(/本人已核对年度事项/).check();
    await button("继续核对前提").click();
    await expect(page.getByRole("group", { name: /最近 3 个月平均每周几天力量练习/ })).toBeVisible();
    await expect(page).toHaveURL(site);
    // 表单已显示时，代理可能仍在转发下一次准备请求。等转发结束再验路径、关闭服务。
    await page.unrouteAll({ behavior: "wait" });
    expect(requests).toEqual(expect.arrayContaining([
      "/Family/api/auth/login",
      "/Family/api/profiles",
      "/Family/api/profiles/" + id + "/entry-preparation",
      "/Family/api/intake/prepare",
    ]));
    expect(requests.filter((path) => path.startsWith("/api/"))).toEqual([]);
    expect(outside).toEqual([]);
  } finally {
    await srv.close();
  }
});
