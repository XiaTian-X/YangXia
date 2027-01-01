// 所有日期均由一次性服务端提供。仅操作合成资料，确认、保存、启用和取消均从各自的界面办理。
import { expect, test, type Page } from "@playwright/test";
import { startLiveTestServer } from "./server.ts";
import { api } from "./api.ts";
import { createByApi, createProfileByWizard, fillStarterTests, readNotice, type Persona } from "./wizard.ts";

type Server = Awaited<ReturnType<typeof startLiveTestServer>>;
const password = "AdminPass123!";
const btn = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const next = (page: Page) => btn(page, "下一步").click();
const select = (page: Page, name: RegExp, value: string) =>
  page.getByRole("group", { name }).getByRole("button", { name: value, exact: true }).click();
const nav = (page: Page, name: string) => page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name }).click();
const gym: Persona = {
  code: "跨日甲",
  stage: "40–64 岁",
  birth: "1979-08",
  venue: "健身房",
  product: "40-64岁-健身房版",
  body: "不记",
  startDate: "2026-11-02",
  entry: async (pg) => select(pg, /最近 3 个月平均每周几天力量练习/, "1 天"),
};

async function init(page: Page, srv: Server) {
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="confirmPassword"]').fill(password);
  await btn(page, "创建管理员并进入").click();
  await btn(page, "去建档").click();
}

async function loginAt(page: Page, srv: Server, date: string) {
  srv.setNow(new Date(date + "T03:00Z"));
  await api(page, "/api/auth/login", { username: "admin", password, kind: "web" });
  await page.reload();
}

test("跨日保存筛查、补意见、保存完整评估，启用时保留三个实际日期", async ({ page }) => {
  const srv = await startLiveTestServer();
  const requests: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/api/intake/prepare")) requests.push(req.postDataJSON().action);
  });
  try {
    await init(page, srv);
    await createProfileByWizard(page, {
      ...gym,
      afterScreen: async () => {
        await select(page, /近一年内做过体检吗/, "是，等结果");
        await select(page, /量过血压/, "否");
        await select(page, /已经量过了吗/, "是");
        await expect(page.getByText(/请等拿到体检结果后继续/)).toBeVisible();
        await expect(btn(page, "下一步")).toBeDisabled();
        await btn(page, "保存进度，稍后继续").click();
        return "exit";
      },
    });
    await expect(page.getByText("还需准备")).toBeVisible();
    expect(requests).not.toContain("open");
    expect((await api(page, "/api/profiles")).profiles).toHaveLength(0);
    await loginAt(page, srv, "2026-11-04");
    await page.setViewportSize({ width: 390, height: 844 });
    await btn(page, "继续准备").click(); // 排课中心
    await expect(btn(page, "核对这项意见")).toBeVisible();
    await btn(page, "更新体检结果").click();
    await expect(page.locator("#entry-checkup")).toBeFocused();
    await expect(page.locator("#entry-opinion-bp")).toBeVisible();
    await expect(page.locator("#entry-checkup")).toBeInViewport({ ratio: 0.95 });
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(page.getByText(/已答完 12 题/)).toBeVisible();
    await select(page, /近一年内做过体检吗/, "是，已拿到结果");
    await btn(page, "已明确同意按这份计划练习").click();
    const date = page.getByLabel(/医生同意的日期/);
    await expect(date).toHaveAttribute("min", "2026-11-02");
    await date.fill("2026-11-03");
    await next(page);
    await next(page);
    await select(page, /体重、腰围记不记/, "不记");
    await next(page);
    await select(page, /最近 3 个月平均每周几天力量练习/, "1 天");
    await btn(page, "查看或修改前提").click();
    await select(page, /近一年内做过体检吗/, "是，已拿到结果");
    await select(page, /量过血压/, "否");
    await expect(page.getByLabel(/医生同意的日期/)).toHaveValue("2026-11-03");
    await next(page);
    await next(page);
    await next(page);
    await expect(
      page.getByRole("group", { name: /最近 3 个月平均每周几天力量练习/ }).getByRole("button", { name: "1 天" }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(btn(page, "已核对今天的要求，继续")).toHaveCount(0);
    await next(page);
    await btn(page, "以后再开始").click();
    await expect(page.getByText("准备已完成")).toBeVisible();
    expect((await api(page, "/api/profiles")).profiles).toHaveLength(0);
    await loginAt(page, srv, "2026-11-05");
    await nav(page, "家庭与档案");
    await btn(page, "继续准备").click();
    await expect(page.getByText(/已量，已核对本项意见（2026-11-03）/)).toBeVisible();
    await btn(page, "没有变化，继续").click();
    await select(page, /启用时最近 3 个月平均每周力量练习/, "0 天");
    await btn(page, "以后再开始").click();
    await expect(page.getByText("已保存「跨日甲」的准备进度")).toBeVisible();
    await loginAt(page, srv, "2026-11-06");
    await nav(page, "家庭与档案");
    await btn(page, "继续准备").click();
    await expect(page.getByText(/最近一次在 2026-11-05 核对，每周力量练习 0 天/)).toBeVisible();
    await btn(page, "没有变化，继续").click();
    await expect(
      page.getByRole("group", { name: /启用时最近 3 个月平均每周力量练习/ }).getByRole("button", { name: "0 天" }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText(/实际筛查日.*2026-11-02/)).toBeVisible();
    await expect(page.getByText(/入门评估日.*2026-11-04/)).toBeVisible();
    await expect(page.getByText(/第 1 周开始日.*2026-11-06/)).toBeVisible();
    await btn(page, "今天开始第 1 周").click();
    await expect(page.getByText("已建档「跨日甲」")).toBeVisible();
    const {
      profiles: [p],
    } = await api(page, "/api/profiles");
    const { profile } = await api(page, "/api/profiles/" + p.id);
    expect(profile).toMatchObject({ startDate: "2026-11-06", trainingSince: "2026-11-06", screening: { date: "2026-11-02" } });
    expect(profile.segments[0].start).toBe("2026-11-06");
    const { assessments } = await api(page, "/api/profiles/" + p.id + "/assessments");
    expect(assessments).toHaveLength(1);
    expect(assessments[0].record).toMatchObject({ date: "2026-11-04", base: 1, prereqs: { bpOk: false, checkup: true } });
    expect((await api(page, "/api/intake/prepare")).items).toHaveLength(0);
    expect(requests.filter((x) => x === "open")).toHaveLength(1);
  } finally {
    await srv.close();
  }
});

test("拿不准和临时计算不存盘，变化先收紧，退出也不能沿用原评估", async ({ page }) => {
  const srv = await startLiveTestServer();
  const sent: string[] = [];
  page.on("request", (req) => sent.push(req.url() + " " + (req.postData() ?? "")));
  try {
    await init(page, srv);
    await createProfileByWizard(page, {
      code: "待开始乙",
      stage: "18–39 岁",
      venue: "什么器械都没有",
      product: "18-39岁-纯徒手版",
      gear: ["门框划船"],
      birth: "1995-03",
      body: "不记",
      entry: fillStarterTests,
      saveComplete: true,
      startDate: "2026-11-02",
      afterScreen: async () => {
        await page.setViewportSize({ width: 390, height: 844 });
        await select(page, /BMI/, "拿不准");
        await expect(btn(page, "下一步")).toBeDisabled();
        await expect(btn(page, "保存进度，稍后继续")).toBeDisabled();
        await page.getByText("帮我算一下 BMI").click();
        await page.getByLabel("身高（厘米）").fill("172.7");
        await page.getByLabel("体重（公斤）").fill("61.7");
        await btn(page, "算一下").click();
        await expect(page.getByText(/请核对后自行选择答案/)).toBeVisible();
        await expect(page.getByRole("group", { name: /BMI/ }).getByRole("button", { name: "拿不准" })).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await select(page, /BMI/, "是");
        await expect(page.getByText(/答案和计算结果不一致/)).toBeVisible();
        await select(page, /BMI/, "否");
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      },
    });
    expect(sent.filter((x) => x.includes("172.7") || x.includes("61.7") || x.includes("拿不准"))).toEqual([]);
    await expect(page.getByText("准备已完成")).toBeVisible();
    await btn(page, "继续准备").click();
    await btn(page, "暂时拿不准").click();
    await expect(btn(page, "没有变化，继续")).toHaveCount(0);
    await btn(page, "返回档案").click();
    await expect(page.getByText("还需准备")).toBeVisible();
    await btn(page, "继续准备").click();
    await expect(btn(page, "没有变化，继续")).toHaveCount(0);
    await btn(page, "有变化，重新核对").click();
    await expect(page.getByText("已答 0 / 12")).toBeVisible();
    await btn(page, "返回档案").first().click();
    page.once("dialog", (d) => d.accept());
    await btn(page, "删除准备记录").click();
    await expect(btn(page, "删除准备记录")).toHaveCount(0);
    expect((await api(page, "/api/intake/prepare")).items).toHaveLength(0);
    expect((await api(page, "/api/profiles")).profiles).toHaveLength(0);
  } finally {
    await srv.close();
  }
});

test("代管成人缺风险确认只保存，重开后由本人补齐才能准备入门", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await createProfileByWizard(page, {
      ...gym,
      who: "managed",
      riskLater: true,
      afterScreen: async () => {
        await expect(page.getByText(/稍后由本人在/)).toBeVisible();
        await expect(btn(page, "下一步")).toBeDisabled();
        await btn(page, "保存进度，稍后继续").click();
        return "exit";
      },
    });
    await btn(page, "继续准备").click();
    await expect(page.getByRole("heading", { name: /健身房版 · 安全须知/ })).toBeVisible();
    await expect(page.getByText(/已答完/)).toHaveCount(0);
    await readNotice(page, /安全须知全文/);
    await page.route("**/api/intake/receipt", route => route.fulfill({ json: {} }), { times: 1 });
    await btn(page, "确认并继续").click();
    await expect(page.getByRole("alert")).toContainText("确认回执");
    await expect(btn(page, "确认并继续")).toBeDisabled();
    await page.locator(".consent-check input").check();
    await btn(page, "确认并继续").click();
    await btn(page, "更新体检结果").click();
    await select(page, /近一年内做过体检吗/, "是，已拿到结果");
    await select(page, /量过血压/, "是");
    await next(page);
    await expect(page.getByRole("heading", { name: "训练条件和器材" })).toBeVisible();
  } finally {
    await srv.close();
  }
});

test("正式空档错过日期，先核对原档与补充说明，最后一次性确定首次开始日", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    const answers = { stage: "18–39 岁", venue: "gym", product: "18-39岁-健身房版" };
    const { form } = await api(page, "/api/intake/form", answers);
    const screening = Object.fromEntries(form.screening.items.map((x: string) => [x, "否"]));
    const { id } = await createByApi(page, api, "/api/profiles/from-intake", {
      input: {
        code: "待补丙",
        birth: "1999-03",
        body: "不记",
        startDate: "2026-11-02",
        timezone: "Asia/Shanghai",
        answers: { ...answers, screening },
      },
    });
    // 初次重载和跨日重登都要收到本档当日的核对结果，再计入门待办的显示时间。
    const loadDay = async (date: string, mode: "reload" | "login") => {
      const [check] = await Promise.all([
        page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith(`/api/profiles/${id}/schedule/check`)),
        mode === "login" ? loginAt(page, srv, date) : page.reload(),
      ]);
      expect(check.ok()).toBe(true);
      expect(await check.json()).toMatchObject({ profileId: id, date });
    };
    await loadDay("2026-11-02", "reload");
    await expect(page.getByText(/的设置 → 继续入门评估/)).toBeVisible();
    await btn(page, "去家庭与档案核对").click();
    await btn(page, "继续入门评估").click();
    await expect(btn(page, "继续核对前提")).toBeDisabled();
    await btn(page, "返回档案").click();
    await loadDay("2026-11-04", "login");
    await expect(page.getByText(/的设置 → 重新确定首次开始日/)).toBeVisible();
    await nav(page, "评估与复盘");
    await page.getByRole("tab", { name: "评估", exact: true }).click();
    await expect(page.getByText(/核实前请勿实测/)).toBeVisible();
    await btn(page, "去家庭与档案核对").click();
    await btn(page, "重新确定首次开始日").click();
    await expect(btn(page, "继续核对前提")).toBeDisabled();
    await page.getByLabel(/本人已阅读并同意本次准备说明/).check();
    await btn(page, "继续核对前提").click();
    await next(page);
    await next(page);
    await next(page);
    await select(page, /最近 3 个月平均每周几天力量练习/, "0 天");
    await next(page);
    await expect(btn(page, "今天开始第 1 周")).toBeDisabled();
    expect((await api(page, "/api/profiles/" + id)).profile.startDate).toBe("2026-11-02");
    await page.getByLabel(/本人已核实所有设备/).check();
    await btn(page, "今天开始第 1 周").click();
    await expect(page.getByText("已完成「待补丙」的首次入门")).toBeVisible();
    expect((await api(page, "/api/profiles/" + id)).profile.startDate).toBe("2026-11-04");
    expect((await api(page, "/api/profiles")).profiles).toHaveLength(1);
  } finally {
    await srv.close();
  }
});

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

test("建档回执缺失或日期无效时，原位提示并允许本人重新确认", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await page.getByRole("button", { name: /^我自己/ }).click();
    await page.getByLabel("档案代号").fill("重读癸");
    await page.getByRole("button", { name: /^18–39 岁/ }).click();
    await page.getByRole("button", { name: /什么器械都没有/ }).click();
    await next(page);
    const retry = async (region: RegExp, json: object) => {
      await page.route("**/api/intake/receipt", route => route.fulfill({ json }), { times: 1 });
      await page.getByRole("region", { name: region }).evaluate(el => {
        el.scrollTop = el.scrollHeight;
        el.dispatchEvent(new Event("scroll"));
      });
      const check = page.locator(".consent-check input");
      await check.click();
      await expect(page.getByRole("alert")).toContainText("确认回执");
      await expect(check).not.toBeChecked();
      await expect(btn(page, "下一步")).toBeDisabled();
      await check.check();
      await next(page);
    };
    await retry(/健康信息告知全文/, { today: "2026-11-02" });
    await page.getByRole("button", { name: /18-39岁-纯徒手版/ }).click();
    await page.getByLabel(/出生年月/).fill("1995-07");
    await page.getByLabel(/所在时区/).fill("Asia/Shanghai");
    await next(page);
    await retry(/安全须知全文/, { receipt: "partial", today: "2026-02-31" });
    await expect(page.locator('.entry-questions [role="group"]')).toHaveCount(12);
  } finally {
    await srv.close();
  }
});

test("建档告知缺失、正文不全或范围错误时只能重取当前原文", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    const seen: string[] = [];
    page.on("request", (req) => {
      if (req.url().endsWith("/api/intake/receipt")) seen.push(req.postDataJSON().consent.kind);
    });
    const notices = "**/api/consents/notice?*";
    await page.route(notices, (route) => route.fulfill({ json: {} }), { times: 1 });
    await page.getByRole("button", { name: /^我自己/ }).click();
    await page.getByLabel("档案代号").fill("重取壬");
    await page.getByRole("button", { name: /^18–39 岁/ }).click();
    await page.getByRole("button", { name: /什么器械都没有/ }).click();
    await next(page);
    const retry = async () => {
      await expect(page.getByRole("alert")).toContainText("未能取得完整的告知原文");
      await expect(page.locator(".consent-check input")).toHaveCount(0);
      await expect(btn(page, "下一步")).toBeDisabled();
      await btn(page, "再取一次").click();
    };
    await retry();
    expect(seen).toEqual([]);
    await readNotice(page, /健康信息告知全文/);
    await next(page);
    let attempts = 0;
    await page.route(notices, async (route) => {
      const response = await route.fetch();
      const { notice } = await response.json();
      // 三次都必须拒绝，不能让错误原文、空版本或空正文进入阅读框。
      const fault = [{ scope: "菜单" }, { version: "" }, { text: " " }][attempts++];
      await route.fulfill({ response, json: { notice: { ...notice, ...fault } } });
    }, { times: 3 });
    await page.getByRole("button", { name: /18-39岁-纯徒手版/ }).click();
    await page.getByLabel(/出生年月/).fill("1995-07");
    await page.getByLabel(/所在时区/).fill("Asia/Shanghai");
    await next(page);
    for (let i = 0; i < 3; i++) await retry();
    expect(seen).toEqual(["健康信息"]);
    await readNotice(page, /安全须知全文/);
    await next(page);
    await expect(page.locator('.entry-questions [role="group"]')).toHaveCount(12);
    expect(seen).toEqual(["健康信息", "风险告知"]);
  } finally {
    await srv.close();
  }
});

test("服务端已保存或启用后网页收到 408，先重读原结果且不能重复提交", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    const writes: string[] = [];
    await page.route("**/api/intake/prepare", async (route) => {
      const req = route.request();
      if (req.method() !== "POST") return route.continue();
      const action = req.postDataJSON().action;
      if (action !== "save" && action !== "start") return route.continue();
      writes.push(action);
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.fulfill({ status: 408, json: { message: "请求超时" } });
    });
    await createProfileByWizard(page, {
      ...younger, atReview: async () => {
        await btn(page, "以后再开始").click();
        return "exit";
      },
    });
    const reconcile = async () => {
      await expect(page.getByRole("alert")).toContainText("不要重复提交");
      await expect(btn(page, "以后再开始")).toHaveCount(0);
      await expect(btn(page, "今天开始第 1 周")).toHaveCount(0);
      await btn(page, "重新读取档案和准备记录").click();
    };
    await reconcile();
    await expect(page.getByText("准备已完成")).toBeVisible();
    await btn(page, "继续准备").click();
    await btn(page, "没有变化，继续").click();
    await btn(page, "今天开始第 1 周").click();
    await reconcile();
    await expect(page.getByLabel("切换当前档案")).toContainText(younger.code);
    expect((await api(page, "/api/profiles")).profiles).toHaveLength(1);
    expect((await api(page, "/api/intake/prepare")).items).toHaveLength(0);
    expect(writes).toEqual(["save", "start"]);
  } finally {
    await srv.close();
  }
});

test("开始回执指向同账号的另一份档案，不能把安排第一练带到错档", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    let starts = 0;
    let resume!: () => void;
    const reading = new Promise<void>(resolve => { resume = resolve; });
    await page.route("**/api/intake/prepare", async route => {
      const req = route.request();
      if (req.method() !== "POST" || req.postDataJSON().action !== "start") return route.continue();
      starts++;
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      await route.fulfill({ response, json: { ...await response.json(), id: "another-profile" } });
    });
    await page.route("**/api/profiles", async route => {
      const response = await route.fetch();
      const { profiles } = await response.json();
      if (profiles.length) {
        await reading;
        profiles.push({ ...profiles[0], id: "another-profile", code: "另一份", isManaged: true });
      }
      await route.fulfill({ response, json: { profiles } });
    });
    await createProfileByWizard(page, {
      ...younger, atReview: async () => {
        await btn(page, "今天开始第 1 周").click();
        return "exit";
      },
    });
    try {
      await expect(page.getByText("正在核对建档结果…")).toBeVisible();
      await expect(btn(page, "新建档案")).toHaveCount(0);
    } finally {
      resume();
    }
    await expect(page.getByText(/未能核对「起始丁」的开始结果/)).toBeVisible();
    await expect(page.getByLabel("切换当前档案")).not.toHaveValue("another-profile");
    await expect(page.getByText(/已建档「起始丁」/)).toHaveCount(0);
    await expect(btn(page, "安排第一练")).toHaveCount(0);
    expect(starts).toBe(1);
  } finally {
    await srv.close();
  }
});

test("本人居家按四段办理，重读缺失的原文和回看筛查都不重复确认，启用后直达第一练", async ({ page }) => {
  const srv = await startLiveTestServer();
  const receipts: string[] = [];
  const actions: string[] = [];
  page.on("request", (req) => {
    if (req.method() !== "POST") return;
    if (req.url().endsWith("/api/intake/receipt")) receipts.push(req.postDataJSON().consent.kind);
    if (req.url().endsWith("/api/intake/prepare")) actions.push(req.postDataJSON().action);
  });
  try {
    await page.setViewportSize({ width: 360, height: 800 });
    await init(page, srv);
    const progress = page.locator(".preparation-progress");
    await expect(progress.getByRole("button", { name: /第 1 段 · 给谁用/ })).toBeVisible();
    await page.getByRole("button", { name: /^我自己/ }).click();
    await expect(page.getByRole("group", { name: "使用者处于哪个阶段" })).toHaveCount(0);
    await page.getByLabel("档案代号").fill("核对甲");
    await page.getByRole("button", { name: /^18–39 岁/ }).click();
    await page.getByRole("button", { name: /家里有 2.5kg 哑铃和动感单车/ }).click();
    await expect(page.getByLabel("档案代号")).toHaveValue("核对甲");
    await next(page);
    await progress.getByRole("button", { name: /第 2 段 · 选计划/ }).click();
    await expect(progress.getByRole("listitem")).toHaveCount(4);
    await expect(page.getByLabel(/出生年月/)).toHaveCount(0);
    await readNotice(page, /健康信息告知全文/);
    await next(page);
    await page.route("**/api/consents/notice?*", (route) => route.abort(), { times: 1 });
    await page.getByRole("button", { name: /18-39岁-居家版/ }).click();
    await page.getByLabel(/出生年月/).fill("1998-09");
    await page.getByLabel("所在时区", { exact: false }).fill("Asia/Shanghai");
    await next(page);
    await expect(btn(page, "下一步")).toBeDisabled();
    await btn(page, "再取一次").click();
    await readNotice(page, /安全须知全文/);
    await next(page);
    await expect(progress.getByRole("button", { name: /第 3 段 · 核对条件/ })).toBeVisible();
    const groups = page.locator('.entry-questions [role="group"]');
    await expect(groups).toHaveCount(12);
    for (const [i, g] of (await groups.all()).entries())
      await g.getByRole("button", { name: i === 3 ? "拿不准" : "否", exact: true }).click();
    await expect(btn(page, "保存进度，稍后继续")).toBeDisabled();
    await expect(page.getByText(/还有 1 项未核对/)).toBeVisible();
    await btn(page, "去第一项未答").click();
    await expect(page.locator("#entry-item-3")).toBeFocused();
    await btn(page, "上一步").click();
    await page.getByText("安全须知", { exact: true }).click();
    await expect(page.getByRole("region", { name: "安全须知全文" })).toBeVisible();
    await expect(page.locator(".consent-check input")).toHaveCount(0);
    await btn(page, "返回安全筛查").click();
    await expect(groups.nth(3).getByRole("button", { name: "拿不准" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("已答 11 / 12")).toBeVisible();
    await groups.nth(3).getByRole("button", { name: "否", exact: true }).click();
    await next(page);
    await select(page, /体重、腰围记不记/, "不记");
    await expect(btn(page, "下一步")).toBeDisabled();
    await btn(page, "去选还缺的器材").click();
    await page.getByRole("button", { name: /桌下反向划船/ }).click();
    await next(page);
    await expect(progress.getByRole("button", { name: /第 4 段 · 评估与开始/ })).toBeVisible();
    await expect(page.locator(".entry-test-method")).toHaveCount(0);
    await btn(page, "已核对今天的要求，继续").click();
    await expect(page.locator(".entry-test-method")).toHaveCount(1);
    await select(page, /最近 3 个月平均每周几天力量练习/, "0 天");
    await page.getByLabel("做的是第几级").selectOption({ label: "第 2 级 · 上斜俯卧撑" });
    await page.getByLabel("做了几次").fill("8");
    await next(page);
    await expect(btn(page, "今天开始第 1 周")).toBeEnabled();
    await btn(page, "今天开始第 1 周").evaluate((el) => { (el as HTMLButtonElement).click(); (el as HTMLButtonElement).click(); });
    await expect(page.getByText(/已建档「核对甲」。第 1 周从 2026-11-02 开始，尚未发布课程/)).toBeVisible();
    expect(receipts).toEqual(["健康信息", "风险告知"]);
    expect(actions.filter((a) => a === "start")).toHaveLength(1);
    await btn(page, "安排第一练").click();
    await expect(page.getByRole("heading", { name: "安排第一练" })).toBeVisible();
    const [{ id }] = (await api(page, "/api/profiles")).profiles;
    await expect(page.getByLabel("切换当前档案")).toHaveValue(id);
    expect((await api(page, "/api/profiles/" + id + "/schedule")).activeCourses).toHaveLength(0);
  } finally {
    await srv.close();
  }
});

test("40–64 岁本人纯徒手暂不测试，跨日只补实测，完整评估再开不重测", async ({ page }) => {
  const srv = await startLiveTestServer();
  const opened: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/api/intake/prepare") && req.postDataJSON().action === "open")
      opened.push(req.postDataJSON().asOf);
  });
  try {
    await init(page, srv);
    await createProfileByWizard(page, {
      ...younger, code: "准备己", stage: gym.stage, birth: gym.birth, product: "40-64岁-纯徒手版",
      atDayCheck: async () => {
        await btn(page, "暂不测试").click();
        await expect(page.getByText(/下次从入门评估继续/)).toBeVisible();
        await btn(page, "保存进度，稍后继续").click();
        return "exit";
      },
    });
    await expect(page.getByText(/只保留前面的资料，未完成的实测不保存/)).toBeVisible();
    await loginAt(page, srv, "2026-11-03");
    await btn(page, "继续准备").click();
    await btn(page, "没有变化，继续").click();
    await expect(page.getByText(/已核对近一年体检和结果/)).toBeVisible();
    expect(opened).toEqual([]);
    await btn(page, "已核对今天的要求，继续").click();
    await fillStarterTests(page);
    await next(page);
    await btn(page, "以后再开始").click();
    await expect(page.getByText(/完整入门评估已保留/)).toBeVisible();
    await loginAt(page, srv, "2026-11-04");
    await btn(page, "继续准备").click();
    await btn(page, "没有变化，继续").click();
    await expect(page.getByText(/实际筛查日.*2026-11-02/)).toBeVisible();
    await expect(page.getByText(/入门评估日.*2026-11-03/)).toBeVisible();
    await expect(page.getByText(/第 1 周开始日.*2026-11-04/)).toBeVisible();
    await expect(btn(page, "今天开始第 1 周")).toBeEnabled();
    expect(opened).toEqual(["2026-11-03"]);
  } finally {
    await srv.close();
  }
});

test("40–64 岁本人居家等报告，提交后回执缺失须回读，跨日直达原档体检前提", async ({ page }) => {
  const srv = await startLiveTestServer();
  let saves = 0;
  try {
    await init(page, srv);
    await page.route("**/api/intake/prepare", async (route) => {
      const req = route.request();
      if (req.method() !== "POST" || req.postDataJSON().action !== "save") return route.continue();
      saves++;
      const response = await route.fetch();
      await route.fulfill({ response, json: {} });
    });
    await createProfileByWizard(page, {
      ...gym, code: "等结果庚", venue: "家里有 2.5kg 哑铃和动感单车", product: "40-64岁-居家版",
      afterScreen: async () => {
        await select(page, /近一年内做过体检吗/, "是，等结果");
        await select(page, /量过血压/, "是");
        await expect(page.getByText(/拿到结果后点“更新体检结果”/)).toBeVisible();
        await expect(btn(page, "下一步")).toBeDisabled();
        await btn(page, "保存进度，稍后继续").click();
        return "exit";
      },
    });
    await expect(page.getByRole("alert")).toContainText("不要重复提交");
    await expect(btn(page, "保存进度，稍后继续")).toHaveCount(0);
    await btn(page, "重新读取档案和准备记录").click();
    await expect(page.getByText("还需准备")).toBeVisible();
    expect(saves).toBe(1);
    await loginAt(page, srv, "2026-11-03");
    await btn(page, "继续准备").click();
    await btn(page, "更新体检结果").click();
    await expect(page.locator("#entry-checkup")).toBeFocused();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("40-64岁-居家版");
    await expect(page.getByText("已答完 12 题")).toBeVisible();
    await select(page, /近一年内做过体检吗/, "是，已拿到结果");
    await expect(btn(page, "下一步")).toBeEnabled();
    expect((await api(page, "/api/profiles")).profiles).toHaveLength(0);
  } finally {
    await srv.close();
  }
});

test("只在实测前核对当天，暂停不取表，跨午夜不能登记昨天的未提交测试", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    srv.setNow(new Date("2026-11-02T15:59:00Z"));
    const requests: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/api/intake/prepare")) requests.push(r.postDataJSON().action);
    });
    await init(page, srv);
    await createProfileByWizard(page, {
      ...younger,
      atDayCheck: async () => {
        await expect(page.locator(".entry-safety")).toBeVisible();
        await btn(page, "暂不测试").click();
        await expect(page.getByText(/今天先不测试/)).toBeVisible();
        await expect(page.getByLabel("做的是第几级")).toHaveCount(0);
        await expect(btn(page, "保存进度，稍后继续")).toBeEnabled();
        expect(requests).not.toContain("open");
        await btn(page, "返回核对当天要求").click();
      },
      atReview: async () => {
        await expect(btn(page, "今天开始第 1 周")).toBeEnabled();
        srv.setNow(new Date("2026-11-02T16:01:00Z"));
        await btn(page, "今天开始第 1 周").click();
        await expect(page.getByText("档案所在地已换日")).toBeVisible();
        await btn(page, "按今天重新核对未保存的内容").click();
        await expect(page.getByText("已答 0 / 12")).toBeVisible();
        await expect(page.getByText(/今天 2026-11-03/)).toBeVisible();
        return "exit";
      },
    });
    expect((await api(page, "/api/profiles")).profiles).toHaveLength(0);
    expect((await api(page, "/api/intake/prepare")).items).toHaveLength(0);
  } finally {
    await srv.close();
  }
});

test("直接进入不达标，仍能自行改选起始期，重新核对须知及筛查", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await createProfileByWizard(page, {
      ...younger,
      direct: true,
      focus: ["训练"],
      atReview: async () => {
        await expect(page.getByRole("alert")).toContainText(/稳定期|直接进入|有基础/);
        await expect(btn(page, "今天开始第 1 周")).toBeDisabled();
        await expect(btn(page, "以后再开始")).toBeDisabled();
        await page.getByText("改选起始期", { exact: true }).click();
        await btn(page, "改为起始期，重新核对").click();
        await expect(page.getByRole("heading", { name: /纯徒手版 · 安全须知/ })).toBeVisible();
        await readNotice(page, /安全须知全文/);
        await btn(page, "确认并继续").click();
        await expect(page.getByText("已答 0 / 12")).toBeVisible();
        await expect(page.getByRole("heading", { level: 1 })).not.toContainText("稳定期");
        return "exit";
      },
    });
    expect((await api(page, "/api/profiles")).profiles).toHaveLength(0);
  } finally {
    await srv.close();
  }
});

test("等待期间满 40 岁原位改选成品，重读告知并重新核对前提", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await createProfileByWizard(page, {
      ...younger,
      birth: "1986-12",
      afterScreen: async () => {
        await btn(page, "保存进度，稍后继续").click();
        return "exit";
      },
    });
    await expect(page.getByText("还需准备")).toBeVisible();
    const original = (await api(page, "/api/intake/prepare")).items[0];
    await loginAt(page, srv, "2026-12-01");
    await nav(page, "家庭与档案");
    await btn(page, "继续准备").click();
    await readNotice(page, /健康信息告知全文/);
    await btn(page, "确认并继续").click();
    await btn(page, "40-64岁-健身房版").click();
    await readNotice(page, /安全须知全文/);
    await btn(page, "确认并继续").click();
    await expect(page.getByText("已答 0 / 12")).toBeVisible();
    await expect(page.getByRole("group", { name: /近一年内做过体检吗/ })).toBeVisible();
    const groups = page.locator('.qbox [role="group"]');
    for (const item of await groups.all()) await item.getByRole("button", { name: "否", exact: true }).click();
    await btn(page, "保存进度，稍后继续").click();
    await expect(page.getByText("已保存「起始丁」的准备进度")).toBeVisible();
    expect((await api(page, "/api/intake/prepare")).items).toMatchObject([
      { age: "a40", id: original.id, screeningDate: "2026-12-01" },
    ]);
  } finally {
    await srv.close();
  }
});

test("跨入 65 岁当月停止成人测量，原代号从长者流程原位重办", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await createProfileByWizard(page, { ...gym, birth: "1961-12", saveComplete: true });
    const original = (await api(page, "/api/intake/prepare")).items[0];
    await loginAt(page, srv, "2026-12-01");
    await nav(page, "家庭与档案");
    await btn(page, "按长者要求重新办理").click();
    await expect(page.getByLabel(/档案代号/)).toHaveValue("跨日甲");
    await expect(page.getByLabel(/档案代号/)).toBeDisabled();
    await next(page);
    await expect(page.getByRole("button", { name: /^40–64 岁/ })).toHaveCount(0);
    await page.getByRole("button", { name: /^65 岁以上/ }).click();
    await next(page);
    await readNotice(page, /健康信息告知全文/);
    await next(page);
    await page.getByRole("button", { name: /65岁以上-椅子辅助版/ }).click();
    await next(page);
    await readNotice(page, /安全须知全文/);
    await next(page);
    for (const item of await page.locator('.qbox [role="group"]').all())
      await item.getByRole("button", { name: "否", exact: true }).click();
    await btn(page, "同意了").click();
    await page.getByLabel("医生同意的日期").fill("2026-12-01");
    await next(page);
    await next(page);
    await expect(page.getByRole("group", { name: /体重、腰围/ })).toHaveCount(0);
    await page.getByLabel(/出生年月/).fill("1961-12");
    await page.getByLabel(/现在每天散步大约几分钟/).fill("20");
    await next(page);
    await page.getByLabel(/以后再做/).check();
    await next(page);
    await btn(page, "创建档案").click();
    await expect(page.getByText("已建档「跨日甲」")).toBeVisible();
    expect((await api(page, "/api/intake/prepare")).items).toHaveLength(0);
    expect((await api(page, "/api/profiles")).profiles).toMatchObject([{ id: original.id, age: "a65" }]);
  } finally {
    await srv.close();
  }
});

test("已保存后换区按新时区核对今天，未保存的前提改动不可复用旧体检", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await createProfileByWizard(page, { ...gym, saveComplete: true });
    await btn(page, "继续准备").click();
    await page.getByText("调整档案时区", { exact: true }).click();
    await page.getByLabel("新时区").fill("America/Los_Angeles");
    await btn(page, "保存时区，返回待开始").click();
    await expect(page.getByRole("alert")).toContainText("新时区的今天早于已核实的日期");
    await expect(page.getByLabel("新时区")).toHaveValue("America/Los_Angeles");
    await expect(page.getByText(/Asia\/Shanghai.*今天 2026-11-02/)).toBeVisible();
    await loginAt(page, srv, "2026-11-04");
    await nav(page, "家庭与档案");
    await btn(page, "继续准备").click();
    await expect(page.getByText(/Asia\/Shanghai.*今天 2026-11-04/)).toBeVisible();
    await expect(page.getByLabel("新时区")).not.toBeVisible();
    await page.getByText("调整档案时区", { exact: true }).click();
    await page.getByLabel("新时区").fill("Not/AZone");
    await expect(btn(page, "保存时区，返回待开始")).toBeDisabled();
    await page.getByLabel("新时区").fill("America/Los_Angeles");
    await btn(page, "保存时区，返回待开始").click();
    await expect(page.getByText(/时区已改为 America\/Los_Angeles/)).toBeVisible();
    await btn(page, "继续准备").click();
    await expect(page.getByText(/America\/Los_Angeles.*今天 2026-11-03/)).toBeVisible();
    await btn(page, "没有变化，继续").click();
    await expect(page.getByText(/实际筛查日.*2026-11-02/)).toBeVisible();
    await expect(page.getByText(/入门评估日.*2026-11-02/)).toBeVisible();
    await expect(page.getByText(/第 1 周开始日.*2026-11-03/)).toBeVisible();
    await btn(page, "返回档案").click();
    await btn(page, "继续准备").click();
    await page.getByText("修改前提、意见或训练条件", { exact: true }).click();
    await btn(page, "只更新前提或训练条件").click();
    await select(page, /近一年内做过体检吗/, "是，等结果");
    await expect(page.getByText(/请等拿到体检结果后继续/)).toBeVisible();
    page.once("dialog", (d) => d.accept());
    await btn(page, "返回档案").first().click();
    await btn(page, "继续准备").click();
    await expect(btn(page, "没有变化，继续")).toHaveCount(0);
    await btn(page, "继续核对前提").click();
    await expect(page.getByText(/已答完 12 题/)).toBeVisible();
    await expect(page.getByRole("group", { name: /近一年内做过体检吗/ }).locator('[aria-pressed="true"]')).toHaveCount(0);
    await expect(btn(page, "下一步")).toBeDisabled();
    await expect(btn(page, "今天开始第 1 周")).toHaveCount(0);
    expect((await api(page, "/api/profiles")).profiles).toHaveLength(0);
  } finally {
    await srv.close();
  }
});

async function oldGym(page: Page) {
  const answers = { stage: gym.stage, venue: "gym", product: gym.product };
  const { form } = await api(page, "/api/intake/form", answers);
  const screening = Object.fromEntries(form.screening.items.map((q: string) => [q, "否"]));
  return createByApi(page, api, "/api/profiles/from-intake", {
    input: {
      code: "旧档甲",
      birth: gym.birth,
      body: "不记",
      startDate: gym.startDate,
      timezone: "Asia/Shanghai",
      answers: { ...answers, screening },
    },
  });
}

test("旧档少一道筛查时须先补题，不能误报全答完", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    const { id } = await oldGym(page);
    srv.beforeScreeningUpgrade(id);
    await page.reload();
    await expect(page.getByText(/请补齐安全筛查.*打开筛查/).first()).toBeVisible();
    await nav(page, "家庭与档案");
    await expect(btn(page, "打开筛查")).toBeVisible();
    await expect(btn(page, "继续入门评估")).toHaveCount(0);
    await expect(btn(page, "重新确定首次开始日")).toHaveCount(0);
    await btn(page, "打开筛查").click();
    await expect(page.getByText(/需补答/).first()).toBeVisible();
    await page.locator("fieldset").filter({ hasText: "需补答" }).getByText("否", { exact: true }).click();
    await page.getByLabel(/逐项重新核对全部答案/).check();
    await btn(page, "保存本次筛查").click();
    await expect(btn(page, "继续入门评估")).toBeVisible();
  } finally {
    await srv.close();
  }
});

test("旧档跨日只保存原档前提，意见可用实际日期，核对完成才调整起点", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    const { id } = await oldGym(page);
    const path = "/api/profiles/" + id;
    await page.reload();
    const proceed = async (name: string) => {
      await nav(page, "家庭与档案");
      await btn(page, name).click();
      await page.getByLabel(/本人已阅读并同意本次准备说明/).check();
      await btn(page, "继续核对前提").click();
    };
    await proceed("继续入门评估");
    await select(page, /近一年内做过体检吗/, "是，已拿到结果");
    await select(page, /量过血压/, "否");
    await select(page, /已经量过了吗/, "是");
    await expect(page.getByText(/本次核对从 2026-11-02/)).toBeVisible();
    await btn(page, "保存前提，稍后继续").click();
    await expect(page.getByText(/已保存本次入门前提/)).toBeVisible();
    expect((await api(page, path + "/assessments")).assessments).toHaveLength(0);
    expect((await api(page, "/api/intake/prepare")).items).toHaveLength(0);
    await loginAt(page, srv, "2026-11-04");
    await proceed("重新确定首次开始日");
    await btn(page, "已明确同意按这份计划练习").click();
    await expect(page.getByLabel(/医生同意的日期/)).toHaveAttribute("min", "2026-11-02");
    await page.getByLabel(/医生同意的日期/).fill("2026-11-03");
    await next(page);
    await next(page);
    await next(page);
    await select(page, /最近 3 个月平均每周几天力量练习/, "1 天");
    await next(page);
    expect((await api(page, path)).profile.startDate).toBe(gym.startDate);
    await page.getByLabel(/本人已核实所有设备/).check();
    await btn(page, "今天开始第 1 周").click();
    await expect(page.getByText(/已完成「旧档甲」的首次入门/)).toBeVisible();
    expect((await api(page, path)).profile).toMatchObject({
      startDate: "2026-11-04",
      screening: { date: gym.startDate, doctorDate: "2026-11-03" },
    });
    expect((await api(page, path + "/assessments")).assessments).toHaveLength(1);
  } finally {
    await srv.close();
  }
});

test("只有一项医生意见待办时，继续准备直达该项并保留筛查日", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await createProfileByWizard(page, {
      ...gym,
      afterScreen: async () => {
        await select(page, /近一年内做过体检吗/, "是，已拿到结果");
        await select(page, /量过血压/, "否");
        await select(page, /已经量过了吗/, "是");
        await btn(page, "保存进度，稍后继续").click();
        return "exit";
      },
    });
    await expect(page.getByText("还需准备")).toBeVisible();
    await loginAt(page, srv, "2026-11-05");
    await btn(page, "继续准备").click();
    await expect(btn(page, "没有变化，继续")).toHaveCount(0);
    await btn(page, "核对这项意见").click();
    await expect(page.locator("#entry-opinion-bp")).toBeFocused();
    await btn(page, "已明确同意按这份计划练习").click();
    const date = page.getByLabel(/医生同意的日期/);
    await expect(date).toHaveAttribute("min", "2026-11-02");
    await date.fill("2026-11-04");
    await expect(btn(page, "下一步")).toBeEnabled();
  } finally {
    await srv.close();
  }
});

test("已保存的稳定期意向在测试前即可改选，重读起始期须知后仍用原代号", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await createProfileByWizard(page, {
      ...younger,
      direct: true,
      afterScreen: async () => {
        await btn(page, "保存进度，稍后继续").click();
        return "exit";
      },
    });
    await expect(page.getByText("还需准备")).toBeVisible();
    await loginAt(page, srv, "2026-11-03");
    await btn(page, "继续准备").click();
    await page.getByText("改选起始期", { exact: true }).click();
    await page.route("**/api/consents/notice?*", (route) => route.abort(), { times: 1 });
    await btn(page, "改为起始期，重新核对").click();
    await btn(page, "重新读取").click();
    await readNotice(page, /安全须知全文/);
    await btn(page, "确认并继续").click();
    const groups = page.locator('.qbox [role="group"]');
    await expect(groups).toHaveCount(12);
    for (const group of await groups.all()) await group.getByRole("button", { name: "否", exact: true }).click();
    await btn(page, "保存进度，稍后继续").click();
    await expect(page.getByText("还需准备")).toBeVisible();
    const { items } = await api(page, "/api/intake/prepare");
    expect(items).toMatchObject([{ code: younger.code, product: younger.product, screeningDate: "2026-11-03" }]);
  } finally {
    await srv.close();
  }
});

test("同日返回查看保留实测，跨午夜停留自动重核，不自动保存", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    srv.setNow(new Date("2026-11-02T15:59:40Z"));
    await init(page, srv);
    await page.clock.install();
    await createProfileByWizard(page, {
      ...younger,
      atDayCheck: async () => {
        await expect(page.locator(".entry-test-method")).toHaveCount(0);
        await expect(page.locator(".entry-safety p").first()).toBeVisible();
        expect(await page.locator(".entry-safety p").count()).toBeGreaterThan(1);
      },
      entry: async (pg) => {
        await expect(pg.locator(".entry-test-method")).toHaveCount(2);
        await pg.getByText("俯卧撑测试怎么做", { exact: true }).click();
        await expect(pg.locator(".entry-test-method").first()).toContainText("测出你俯卧撑的起始难度级");
        await pg.getByText("靠墙静蹲测试怎么做", { exact: true }).click();
        await expect(pg.locator(".entry-test-method").last()).toContainText("做一次靠墙静蹲");
        await fillStarterTests(pg);
      },
      atReview: async () => {
        await expect(page.getByText("入门核对结果")).toBeVisible();
        await btn(page, "上一步").click();
        await btn(page, "上一步").click();
        await expect(page.getByText(/仅返回查看会保留/)).toBeVisible();
        await next(page);
        await expect(page.getByLabel("做了几次")).toHaveValue("8");
        await expect(page.getByLabel("坚持了几秒")).toHaveValue("30");
        await next(page);
        await expect(btn(page, "今天开始第 1 周")).toBeEnabled();
        srv.setNow(new Date("2026-11-02T16:00:02Z"));
        await page.clock.fastForward(22000);
        await expect(page.getByText("档案所在地已换日")).toBeVisible();
        await expect(btn(page, "今天开始第 1 周")).toHaveCount(0);
        return "exit";
      },
    });
    expect((await api(page, "/api/profiles")).profiles).toHaveLength(0);
    expect((await api(page, "/api/intake/prepare")).items).toHaveLength(0);
  } finally {
    await srv.close();
  }
});

test("无运动测试时资料读取或结果预判失败均有重试入口，不重复开档", async ({ page }) => {
  const srv = await startLiveTestServer();
  const first = new Set(["open", "review"]);
  let writes = 0;
  try {
    await init(page, srv);
    await page.route("**/api/intake/prepare", (route) => {
      const req = route.request();
      const action = req.method() === "POST" ? req.postDataJSON().action : "";
      if (action === "save" || action === "start") writes++;
      if (first.delete(action)) return route.abort();
      return route.continue();
    });
    await createProfileByWizard(page, {
      ...gym,
      entry: async (pg) => {
        await btn(pg, "重新打开入门评估").click();
        await select(pg, /最近 3 个月平均每周几天力量练习/, "1 天");
      },
      atReview: async () => {
        await expect(btn(page, "今天开始第 1 周")).toBeDisabled();
        await btn(page, "重新核对入门结果").click();
        await expect(page.getByText("入门核对结果")).toBeVisible();
        expect(writes).toBe(0);
      },
    });
    expect(writes).toBe(1);
  } finally {
    await srv.close();
  }
});

test("开表后能放弃未完成评估只保存准备，取消退出保留输入", async ({ page }) => {
  const srv = await startLiveTestServer();
  let body: any;
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/api/intake/prepare") && req.postDataJSON().action === "save")
      body = req.postDataJSON();
  });
  try {
    await init(page, srv);
    await createProfileByWizard(page, {
      ...younger,
      entry: async (pg) => {
        await pg.getByLabel("做了几次").fill("7");
        page.once("dialog", (d) => d.dismiss());
        await btn(pg, "退出并清空").click();
        await expect(pg.getByLabel("做了几次")).toHaveValue("7");
        page.once("dialog", (d) => d.accept());
        await btn(pg, "只保存前面的资料").click();
        await expect(page.getByText("还需准备")).toBeVisible();
        expect(body.initialAssessment).toBeUndefined();
        expect(body.gate.dayChecked).toBeUndefined();
        expect(body.weightDate).toBeUndefined();
        expect((await api(page, "/api/intake/prepare")).items[0].hasEntry).toBe(false);
        expect((await api(page, "/api/profiles")).profiles).toHaveLength(0);
        return "exit";
      },
    });
  } finally {
    await srv.close();
  }
});

test("续办时重按相同训练频率保留本人已选的培训期", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await createProfileByWizard(page, {
      ...younger,
      entry: async pg => {
        await fillStarterTests(pg);
        await select(pg, /最近 3 个月平均每周几天力量练习/, "2 天及以上");
      },
      atReview: async () => { await btn(page, "要培训期").click(); },
      saveComplete: true,
    });
    await btn(page, "继续准备").click();
    await btn(page, "没有变化，继续").click();
    await expect(btn(page, "要培训期")).toHaveAttribute("aria-pressed", "true");
    await select(page, /启用时最近 3 个月平均每周力量练习/, "2 天及以上");
    await expect(btn(page, "要培训期")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("起始期第 1 周包含新手培训。")).toBeVisible();
    await expect(btn(page, "今天开始第 1 周")).toBeEnabled();
  } finally {
    await srv.close();
  }
});
