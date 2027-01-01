import { expect, test, type Page, type Request, type APIRequestContext, type APIResponse } from "@playwright/test";
import { ASSESS_FORMAT, DAY_FORMAT } from "@yangxia/course-core";
import type { ScheduleResponse } from "../src/types.ts";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";

// 先在测试服务端生成真实结果，等另一条请求结束后才交还页面。
async function holdForm(page: Page, url: string) {
  type Held = { request: Request; response: APIResponse };
  let next!: (data: Held) => void;
  let release!: () => void;
  const caught = new Promise<Held>(resolve => { next = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let held = false;
  await page.route("**" + url, async route => {
    if (held) return route.fallback();
    held = true;
    const response = await route.fetch();
    next({ request: route.request(), response });
    await blocked;
    await route.fulfill({ response });
  });
  return async () => {
    const { request, response } = await caught;
    return {
      body: request.postDataJSON(), result: await response.json(),
      async release() {
        const done = page.waitForResponse(r => r.request() === request);
        release();
        await (await done).finished();
        await page.clock.runFor(50);
      },
    };
  };
}

for (const scenario of ["切回标签", "午夜补传", "午夜断网", "重算晚到", "核对晚到"] as const) test({
  切回标签: "原周两次散步、已开始的拉伸跨日核对，不抵主课、不代填习惯",
  午夜补传: "原周复盘始终在前台，跨午夜收到补传后先隐藏旧汇总，核对保留填写",
  午夜断网: "原周复盘前台跨午夜自动核对断网，切回同版恢复，补传后仍须核对并保留填写",
  重算晚到: "跨日交错 · 昨天的表单重算晚到，不清除午夜断网提醒",
  核对晚到: "跨日交错 · 昨天的表单重算先返回，仍接收午夜核对的新版本",
}[scenario], async ({ page, request }) => {
  const foreground = scenario !== "切回标签";
  const srv = await startLiveTestServer();
  const password = "AdminPass123!";
  const date = "2026-11-04";
  try {
    const overlapping = scenario === "重算晚到" || scenario === "核对晚到";
    const reviewAt = overlapping ? date + "T15:55Z" : foreground ? "2026-11-09T15:55Z" : "2026-11-09T02:00Z";
    if (foreground) await page.clock.install({ time: new Date(reviewAt) });
    await page.goto(srv.baseUrl);
    await page.locator('input[name="setupCode"]').fill(srv.setupCode);
    await page.locator('input[name="password"]').fill(password);
    await page.locator('input[name="confirmPassword"]').fill(password);
    await page.getByRole("button", { name: "创建管理员并进入" }).click();
    await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
    const answers = { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
    const intake = await api(page, "/api/intake/form", answers);
    const screening = Object.fromEntries((intake.form.screening.items as string[]).map(key => [key, "否"]));
    const { id } = await createByApi(page, api, "/api/profiles/from-intake", {
      isManaged: false,
      input: { answers: { ...answers, screening, conditions: { 高血压: false } }, startDate: "2026-11-02",
        timezone: "Asia/Shanghai", wake: "07:00", code: "活动复盘甲", birth: "1995-05", body: "不记", choices: ["table-row"] },
      initialAssessment: { schema: ASSESS_FORMAT, date: "2026-11-02", kind: "入门", base: 2,
        tests: [{ id: "pushup-test", level: 2, value: 8 }] },
    });
    const path = "/api/profiles/" + id;
    const read = () => api<ScheduleResponse>(page, path + "/schedule");
    const before = await read();
    await api(page, path + "/calendar", {
      action: "publish", pilotRevision: 1, expectedVersion: before.version, date: before.date, templateHash: before.templateHash,
      entries: [
        { date, kind: "recovery", relaxId: "lunch", start: "12:40", end: "12:55" },
        { date, kind: "recovery", relaxId: "mindful", start: "20:00", end: "20:20" },
        { date, kind: "recovery", relaxId: "stretch", start: "20:35", end: "20:47" },
        { date: "2026-11-05", kind: "recovery", relaxId: "walk", start: "20:00", end: "20:20" },
      ],
    });
    const published = (await read()).calendar!.published;
    const at = async (instant: string) => {
      srv.setNow(new Date(instant));
      await api(page, "/api/auth/login", { username: "admin", password, kind: "web" });
    };
    await at(date + "T12:30Z");
    for (const key of ["lunch", "mindful", "mindful"]) {
      await api(page, "/api/mobile/day-events", { profileId: id, event: {
        schema: DAY_FORMAT, id: key, date, decision: "照常", symptoms: { pain: false, dizzy: false, chest: false },
        recoveryAssignmentId: published.find(item => item.relaxId === key)!.id,
      } });
    }
    // 原手机只报开始。跨日后网页只提示同步已有记录，不要求到今天找昨天的活动。
    const headers = { "X-YangXia-Identity": "1", "X-YangXia-Calendar": "1", "X-YangXia-Course": "4",
      "X-YangXia-Activities": "1", "X-YangXia-Client": "android/3", "Content-Type": "application/json" };
    const login = await request.post(srv.baseUrl + "/api/auth/login", { headers,
      data: { username: "admin", password, kind: "mobile_account" } });
    expect(login.ok()).toBe(true);
    const { profiles } = await api(page, "/api/profiles");
    const grant = profiles.find((p: { id: string }) => p.id === id).grantId;
    const phone = { ...headers, "X-YangXia-Grant": grant, Authorization: "Bearer " + (await login.json()).token };
    const started = await request.post(srv.baseUrl + "/api/mobile/day-events", {
      headers: phone,
      data: { profileId: id, activityAction: { date, action: "start", expectedVersion: (await read()).version,
        assignmentId: published.find(item => item.relaxId === "stretch")!.id } },
    });
    expect(started.status()).toBe(200);
    const uploadStretch = async () => {
      const late = await request.post(srv.baseUrl + "/api/mobile/day-events", {
        headers: phone, data: { profileId: id, offline: true, event: {
          schema: DAY_FORMAT, id: "stretch-done", date, decision: "照常",
          symptoms: { pain: false, dizzy: false, chest: false },
          recoveryAssignmentId: published.find(item => item.relaxId === "stretch")!.id,
        } },
      });
      expect(late.status()).toBe(201);
    };
    const summary = page.getByRole("region", { name: "主课与独立活动" });
    const walk = page.getByLabel(/散步：这一周达标几天/);
    const refocus = () => page.evaluate(() => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    });
    const unverified = summary.getByRole("status").filter({ hasText: "未能核对最新记录" });
    const failAutoCheck = async (wake: () => Promise<void>) => {
      await page.route("**" + path + "/reviews/form", route => route.abort("internetdisconnected"), { times: 1 });
      const failed = page.waitForEvent("requestfailed", req => req.url().endsWith(path + "/reviews/form"));
      await wake();
      expect((await failed).postDataJSON()).toMatchObject({ startDate: "2026-11-02" });
      await expect(unverified).toHaveText("未能核对最新记录，以下是上次读取的结果。联网后切回这个标签页重试。");
      await expect(unverified).toBeVisible();
      await expect(summary).toContainText("独立活动安排 4 项 · 已收到完成记录 2 项");
      await expect(summary).toContainText("请按原日期核对已开始活动的结果");
      await expect(summary).not.toContainText(/今天有|「今天」查看|刷新网页/);
      await expect(page.getByRole("button", { name: "核对原周并保留填写" })).toHaveCount(0);
    };
    if (overlapping) {
      await at(reviewAt);
      await page.reload();
      await page.getByRole("button", { name: "评估与复盘", exact: true }).click();
      await expect(summary).toContainText("今天有 1 项已开始");
      await walk.fill("2");
      const url = path + "/reviews/form";
      const virtualNow = await page.evaluate(() => Date.now());
      await page.clock.fastForward(Date.parse(date + "T15:59:53Z") - virtualNow);
      const recalc = await holdForm(page, url);
      await page.locator('[data-review-field="symptoms"]').getByRole("button", { name: "没有" }).click();
      const old = await recalc();
      expect(old.body.symptoms).toBe(false);
      expect(old.result.today).toBe(date);
      srv.setNow(new Date(date + "T16:01Z"));
      if (scenario === "重算晚到") {
        await failAutoCheck(() => page.clock.fastForward(10000));
        await old.release();
        await expect(unverified).toBeVisible();
        await expect(summary).not.toContainText("今天有");
        await refocus();
        await expect(summary).toContainText("往日有 1 项已开始");
        await expect(unverified).toHaveCount(0);
      } else {
        await uploadStretch();
        const midnight = await holdForm(page, url);
        await page.clock.fastForward(10000);
        const fresh = await midnight();
        expect(fresh.result.version).toBeGreaterThan(old.result.version);
        await old.release();
        await fresh.release();
        await expect(summary).toHaveCount(0);
        await expect(page.getByRole("button", { name: "核对原周并保留填写" })).toBeEnabled();
      }
      await expect(walk).toHaveValue("2");
      return;
    }
    if (!foreground) {
      await page.reload();
      const currentDay = page.getByRole("button", { name: /^2026-11-04 / });
      await expect(currentDay).toContainText("已开始，待核对结果");
      await expect(currentDay).toHaveAccessibleName(/全身拉伸 · 已开始，待核对结果.*已锁定/);
      await currentDay.click();
      const schedule = page.getByRole("region", { name: "按日期安排课程" });
      await expect(schedule.getByLabel("全身拉伸开始时间", { exact: true })).toBeDisabled();
      await expect(schedule.getByText("查看全身拉伸说明", { exact: true })).toHaveCount(0);
      await expect(schedule.getByRole("button", { name: "按日发布" })).toBeDisabled();
      await schedule.getByRole("group", { name: "预览哪一项" }).getByRole("button", { name: "全身拉伸" }).click();
      await expect(schedule.getByRole("region", { name: "手机跟练预览" })).toContainText("已开始，待核对结果。请回原手机「今天」核对这次活动，不用重做。");
      await page.getByRole("button", { name: "评估与复盘", exact: true }).click();
      await expect(summary).toContainText("今天有 1 项已开始");
      await expect(summary).toContainText("请回原手机「今天」查看这次活动");
      // 不重新登录或重载原标签。档案已过午夜，UTC 仍是原日，档案版本没有变化。
      await walk.fill("2");
      const details = summary.getByText("按日期核对已发布的活动");
      await details.click();
      await expect(summary.locator("details")).toContainText("回到这个标签");
      await expect(summary.locator("details")).not.toContainText("刷新网页");
      await details.click();
      const version = (await read()).version;
      srv.setNow(new Date("2026-11-04T16:01Z"));
      await failAutoCheck(refocus);
      await expect(walk).toHaveValue("2");
      await refocus();
      await expect(summary).toContainText("往日有 1 项已开始");
      await expect(unverified).toHaveCount(0);
      await expect(summary).toContainText(/回到这个标签.*核对原周并保留填写/);
      await expect(summary).not.toContainText("刷新网页");
      await expect(summary).not.toContainText("「今天」查看");
      await expect(page.getByRole("button", { name: "核对原周并保留填写" })).toHaveCount(0);
      await expect(walk).toHaveValue("2");
      expect((await read()).version).toBe(version);
    }

    await at(reviewAt);
    await page.reload();
    await page.getByRole("button", { name: "评估与复盘", exact: true }).click();
    await expect(summary).toContainText("往日有 1 项已开始");
    await expect(summary).toContainText("「今天 → 刷新」同步已有记录");
    await expect(summary).toContainText("不用重做，也不要记到今天");
    await expect(summary).not.toContainText("「今天」查看");
    await expect(summary).toContainText("按记录核得 0 次训练");
    await expect(summary).toContainText("独立活动安排 4 项 · 已收到完成记录 2 项");
    await summary.getByText("按日期核对已发布的活动").click();
    await expect(summary.getByText("已收到完成记录", { exact: true })).toHaveCount(2);
    await expect(summary).toContainText("11/04 12:40–12:55 午餐后散步");
    await expect(summary).toContainText("11/04 20:00–20:20 晚餐后正念散步");
    await expect(summary.getByText("已开始，结果待核对", { exact: true })).toBeVisible();
    await expect(summary.getByText("这次尚未核实完成", { exact: true })).toBeVisible();
    await expect(page.locator("#rv-tr")).toHaveValue("0");
    for (const habit of ["散步", "冥想"]) {
      await expect(page.getByLabel(new RegExp(habit + "：这一周达标几天"))).toHaveValue("");
    }

    // 原设备跨日补传。保持前台或返回原标签，都不能自动接受新版本或抹掉填写。
    await walk.fill("3");
    const prior = (await read()).version;
    srv.setNow(new Date("2026-11-09T16:01Z"));
    const navigations: string[] = [];
    page.on("request", req => { if (req.isNavigationRequest()) navigations.push(req.url()); });
    if (scenario === "午夜断网") {
      // 还没有补传。标签始终在前台，只让浏览器时钟越过档案当地午夜。
      await failAutoCheck(() => page.clock.fastForward(6 * 60_000));
      await expect(walk).toHaveValue("3");
      const recovered = page.waitForResponse(res => res.url().endsWith(path + "/reviews/form") &&
        res.request().postDataJSON()?.startDate === "2026-11-02");
      await refocus();
      expect(await (await recovered).json()).toMatchObject({
        version: prior, today: "2026-11-10", form: { start: "2026-11-02" }, calendar: { recoveryCompleted: 2 },
      });
      await expect(summary).toContainText("往日有 1 项已开始");
      await expect(unverified).toHaveCount(0);
      await expect(walk).toHaveValue("3");
      await expect(page.getByLabel("核对哪一周")).toHaveValue("2026-11-02");
    }
    await uploadStretch();
    const updated = (await read()).version;
    expect(updated).toBeGreaterThan(prior);
    if (scenario === "午夜补传") {
      // 不切标签、不重新登录。只让浏览器到达档案当地的次日零点。
      const check = page.waitForResponse(res => res.url().endsWith(path + "/reviews/form") &&
        res.request().postDataJSON()?.startDate === "2026-11-02");
      await page.clock.fastForward(6 * 60_000);
      const response = await check;
      expect(await response.request().headerValue("X-YangXia-Grant")).toBe(grant);
      expect(await response.json()).toMatchObject({
        version: updated, today: "2026-11-10", form: { start: "2026-11-02" }, calendar: { recoveryCompleted: 3 },
      });
    } else await refocus();
    const stale = page.getByText(/档案有新记录。请重新读取后核对本周内容/);
    const keep = page.getByRole("button", { name: "核对原周并保留填写" });
    await expect(stale).toBeVisible();
    await expect(summary).toHaveCount(0);
    await expect(walk).toHaveValue("3");
    if (scenario === "午夜补传") {
      await page.route("**" + path + "/reviews/form", route => route.abort("internetdisconnected"), { times: 1 });
      const failed = page.waitForEvent("requestfailed", req => req.url().endsWith(path + "/reviews/form"));
      await keep.click();
      await failed;
      await expect(keep).toBeEnabled();
      await expect(summary).toHaveCount(0);
      await expect(walk).toHaveValue("3");
    }
    await keep.click();
    await expect(summary).toContainText("已收到完成记录 3 项");
    await expect(stale).toHaveCount(0);
    await expect(keep).toHaveCount(0);
    await expect(summary).not.toContainText("已开始，结果待核对");
    await expect(summary.getByText("已收到完成记录", { exact: true })).toHaveCount(3);
    await expect(page.locator("#rv-tr")).toHaveValue("0");
    await expect(page.getByLabel(/冥想：这一周达标几天/)).toHaveValue("");
    await expect(walk).toHaveValue("3");
    await expect(page.getByLabel("核对哪一周")).toHaveValue("2026-11-02");
    await expect(unverified).toHaveCount(0);
    expect(navigations).toEqual([]);
    expect((await read()).version).toBe(updated);
  } finally { await srv.close(); }
});

// 首次进复盘前先对齐两只时钟。手机只报开始，培训周另有完全没排活动的对照。
async function beforeMidnight(page: Page, request: APIRequestContext, srv: Awaited<ReturnType<typeof startLiveTestServer>>,
  scenario: "已开始" | "培训有活动" | "培训无活动" | "培训跨龄") {
  const training = scenario !== "已开始";
  const senior = scenario === "培训跨龄";
  const startDate = senior ? "2026-10-26" : "2026-11-02";
  if (senior) srv.setNow(new Date(startDate + "T03:00Z"));
  const date = "2026-11-04";
  const day = senior ? "2026-10-31" : training ? "2026-11-07" : date;
  const instant = new Date(day + "T15:59:55Z");
  const password = "AdminPass123!";
  await page.clock.install({ time: new Date(day + "T15:55Z") });
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="confirmPassword"]').fill(password);
  await page.getByRole("button", { name: "创建管理员并进入" }).click();
  await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
  const answers = senior ? { stage: "40–64 岁", venue: "home", product: "40-64岁-居家版" }
    : { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
  const intake = await api(page, "/api/intake/form", answers);
  const screening = Object.fromEntries((intake.form.screening.items as string[]).map(key => [key, "否"]));
  const { id } = await createByApi(page, api, "/api/profiles/from-intake", {
    isManaged: false,
    input: { answers: { ...answers, screening, conditions: { 高血压: false } }, startDate,
      timezone: "Asia/Shanghai", wake: "07:00", code: "跨日复盘甲", birth: senior ? "1961-11" : "1995-05", body: "不记", choices: ["table-row"] },
    initialAssessment: { schema: ASSESS_FORMAT, date: startDate, kind: "入门", base: training ? 0 : 2,
      ...(senior ? { prereqs: { checkup: true, bpOk: true } } : {}),
      tests: [{ id: "pushup-test", level: 2, value: 8 }] },
  });
  const path = "/api/profiles/" + id;
  const read = () => api<ScheduleResponse>(page, path + "/schedule");
  if (scenario === "已开始" || scenario === "培训有活动") {
    const before = await read();
    await api(page, path + "/calendar", {
      action: "publish", pilotRevision: 1, expectedVersion: before.version, date: before.date, templateHash: before.templateHash,
      entries: [{ date, kind: "recovery", relaxId: "stretch", start: "20:35", end: "20:47" }],
    });
    if (!training) {
      const published = await read();
      const { profiles } = await api(page, "/api/profiles");
      const grant = profiles.find((p: { id: string }) => p.id === id).grantId;
      srv.setNow(new Date(date + "T12:35Z"));
      const headers = { "X-YangXia-Identity": "1", "X-YangXia-Calendar": "1", "X-YangXia-Course": "4",
        "X-YangXia-Activities": "1", "X-YangXia-Client": "android/3", "Content-Type": "application/json" };
      const login = await request.post(srv.baseUrl + "/api/auth/login", { headers,
        data: { username: "admin", password, kind: "mobile_account" } });
      expect(login.ok()).toBe(true);
      const started = await request.post(srv.baseUrl + "/api/mobile/day-events", {
        headers: { ...headers, "X-YangXia-Grant": grant, Authorization: "Bearer " + (await login.json()).token },
        data: { profileId: id, activityAction: { date, action: "start", expectedVersion: published.version,
          assignmentId: published.calendar!.published[0].id } },
      });
      expect(started.status()).toBe(200);
    }
  }
  srv.setNow(instant);
  await api(page, "/api/auth/login", { username: "admin", password, kind: "web" });
  // 主导航等本次登录的两项初始化请求完成。重载前同时监听，避免漏收较快的响应。
  const [profiles, info] = await Promise.all([
    page.waitForResponse(r => r.request().method() === "GET" && r.url().endsWith("/api/profiles")),
    page.waitForResponse(r => r.request().method() === "GET" && r.url().endsWith("/api/agent/info")),
    page.reload(),
  ]);
  expect(profiles.ok()).toBe(true);
  expect(await profiles.json()).toMatchObject({ profiles: [{ id }] });
  expect(info.ok()).toBe(true);
  await info.finished();
  const open = page.getByRole("button", { name: "评估与复盘", exact: true });
  await expect(open).toBeVisible();
  await page.clock.fastForward(instant.getTime() - await page.evaluate(() => Date.now()));
  const url = path + "/reviews/form";
  const reads: Request[] = [], writes: string[] = [];
  page.on("request", req => {
    if (req.url().endsWith(url)) reads.push(req);
    if (req.isNavigationRequest() || ["/reviews", "/assessments", "/calendar"].some(k => req.url().endsWith(path + k)))
      writes.push(req.url());
  });
  return { open, url, reads, writes };
}

for (const outcome of ["同版跨日", "重读断网", "浏览器快几秒"] as const) {
  test(`首次复盘响应跨过档案午夜 · ${outcome}，只自动核对一次原周日期`, async ({ page, request }) => {
    const srv = await startLiveTestServer();
    try {
      const { open, url, reads, writes } = await beforeMidnight(page, request, srv, "已开始");
      const summary = page.getByRole("region", { name: "主课与独立活动" });
      const first = await holdForm(page, url);
      await open.click();
      const original = await first();
      expect(original.result.saved).toBeFalsy();
      expect(original.result).toMatchObject({ today: "2026-11-04", form: { start: "2026-11-02" },
        calendar: { activities: [{ date: "2026-11-04", status: "started" }] } });
      // 首次响应到达时上海已过零点，不能等到切回标签才重新核对。
      const ahead = outcome === "浏览器快几秒";
      srv.setNow(new Date(ahead ? "2026-11-04T15:59:58Z" : "2026-11-04T16:00:03Z"));
      await page.clock.fastForward(8000);
      if (outcome === "重读断网") {
        await page.route("**" + url, route => route.abort("internetdisconnected"), { times: 1 });
        await original.release();
        await expect(summary.getByRole("status")).toContainText("未能核对最新记录");
        await expect(summary).toContainText("请按原日期核对已开始活动的结果");
        await expect(summary).not.toContainText(/今天有|「今天」查看/);
      } else {
        const reread = await holdForm(page, url);
        await original.release();
        await expect.poll(() => reads.length).toBe(2);
        const fresh = await reread();
        expect(fresh.result).toMatchObject({ today: ahead ? "2026-11-04" : "2026-11-05", version: original.result.version });
        await expect(summary.getByText(/今天有|「今天」查看/)).toHaveCount(0);
        await fresh.release();
        await expect(summary).toContainText(ahead ? "今天有 1 项已开始" : "往日有 1 项已开始");
        if (!ahead) await expect(summary).not.toContainText(/今天有|「今天」查看/);
      }
      await page.clock.runFor(1000);
      expect(reads).toHaveLength(2);
      expect(reads[1].postDataJSON()).toMatchObject({ startDate: "2026-11-02" });
      if (ahead) {
        srv.setNow(new Date("2026-11-04T16:00:10Z"));
        await page.clock.fastForward(11000);
        await expect(summary).toContainText("往日有 1 项已开始");
        await page.clock.fastForward(15000);
        expect(reads).toHaveLength(3);
      }
      expect(writes).toEqual([]);
    } finally { await srv.close(); }
  });
}

test("培训第七天恰逢满 65 岁，保留旧周填写，昨天的同周重算晚到也不能再开放评估或重练", async ({ page, request }) => {
  const srv = await startLiveTestServer();
  try {
    const { open, url, writes } = await beforeMidnight(page, request, srv, "培训跨龄");
    await open.click();
    const walk = page.getByLabel(/散步：这一周达标几天/);
    await expect(page.getByText(/2026-11-01 起再核对能否评估/)).toBeVisible();
    await walk.fill("2");
    const recalc = await holdForm(page, url);
    await page.locator('[data-review-field="symptoms"]').getByRole("button", { name: "没有" }).click();
    const old = await recalc();
    expect(old.body).toMatchObject({ symptoms: false, startDate: "2026-10-26" });
    expect(old.result).toMatchObject({ today: "2026-10-31", form: { training: { attempt: 1 } } });
    const check = page.waitForResponse(res => res.url().endsWith(url));
    srv.setNow(new Date("2026-10-31T16:00:03Z"));
    await page.clock.fastForward(8000);
    expect(await (await check).json()).toMatchObject({
      version: old.result.version, today: "2026-11-01",
      form: { start: "2026-10-26", seniorSwitch: true, training: null, next: [] },
    });
    const checkOldWeek = async () => {
      await expect(page.getByText(/已满 65 岁，停止旧课/)).toBeVisible();
      await expect(page.getByRole("button", { name: /做掌握评估|第 1 周重来一次|推到第 2 周/ })).toHaveCount(0);
      await expect(page.getByLabel("核对哪一周")).toHaveValue("2026-10-26");
      await expect(walk).toHaveValue("2");
    };
    await checkOldWeek();
    await old.release();
    await checkOldWeek();
    expect(writes).toEqual([]);
  } finally { await srv.close(); }
});

for (const scenario of ["零点后初次打开", "等补核时切回标签"] as const) {
  test(`培训第七天浏览器快几秒 · ${scenario}，以服务端日期为准且只补核一次`, async ({ page, request }) => {
    const srv = await startLiveTestServer();
    try {
      const { open, url, reads, writes } = await beforeMidnight(page, request, srv, "培训无活动");
      const early = page.getByText(/2026-11-08 起再核对能否评估/);
      const assessment = page.getByRole("button", { name: "去做掌握评估", exact: true });
      const walk = page.getByLabel(/散步：这一周达标几天/);
      const returning = scenario === "等补核时切回标签";
      if (returning) {
        await open.click();
        await expect(early).toBeVisible();
        await walk.fill("2");
      }
      // 浏览器 00:00:03，档案服务端仍为 23:59:58。两种入口都不能直接按浏览器放行。
      srv.setNow(new Date("2026-11-07T15:59:58Z"));
      const previousDay = async (wake: () => Promise<void>) => {
        const held = await holdForm(page, url);
        await wake();
        const reply = await held();
        expect(reply.result.today).toBe("2026-11-07");
        await reply.release();
        await expect(early).toBeVisible();
        await expect(assessment).toHaveCount(0);
      };
      if (returning) {
        await previousDay(() => page.clock.fastForward(8000));
        await previousDay(() => page.evaluate(() => { window.dispatchEvent(new Event("focus")); }));
      } else {
        await page.clock.fastForward(8000);
        await previousDay(() => open.click());
        await walk.fill("2");
      }
      const beforeRetry = reads.length;
      expect(beforeRetry).toBe(returning ? 3 : 1);
      srv.setNow(new Date("2026-11-07T16:00:08Z"));
      await page.clock.fastForward(11000);
      await expect(assessment).toBeEnabled();
      await expect(early).toHaveCount(0);
      await expect(walk).toHaveValue("2");
      await page.clock.fastForward(15000);
      expect(reads).toHaveLength(beforeRetry + 1);
      expect(reads.at(-1)!.postDataJSON()).toMatchObject({ startDate: "2026-11-02" });
      expect(writes).toEqual([]);
    } finally { await srv.close(); }
  });
}

for (const scenario of ["培训有活动", "培训无活动", "培训无活动断网"] as const) {
  test(`${scenario} · 第六天跨入第七天，服务端核实原周日期后才开放掌握评估，保留填写`, async ({ page, request }) => {
    const srv = await startLiveTestServer();
    try {
      const scheduled = scenario === "培训有活动";
      const { open, url, reads, writes } = await beforeMidnight(page, request, srv, scheduled ? "培训有活动" : "培训无活动");
      const first = page.waitForResponse(res => res.url().endsWith(url));
      await open.click();
      const original = await (await first).json();
      expect(original).toMatchObject({ today: "2026-11-07", form: { start: "2026-11-02", week: 1, training: { attempt: 1 } } });
      expect(original.calendar.activities?.length ?? 0).toBe(scheduled ? 1 : 0);
      const early = page.getByText(/2026-11-08 起再核对能否评估/);
      const assessment = page.getByRole("button", { name: "去做掌握评估", exact: true });
      const walk = page.getByLabel(/散步：这一周达标几天/);
      const notYet = async () => {
        await expect(early).toBeVisible();
        await expect(assessment).toHaveCount(0);
        await expect(page.getByRole("button", { name: /第 1 周重来一次/ })).toBeDisabled();
      };
      await notYet();
      await walk.fill("2");
      srv.setNow(new Date("2026-11-07T16:00:03Z"));
      const offline = scenario === "培训无活动断网";
      const warning = page.getByText(/未能核对.*日期/);
      if (offline) {
        await page.route("**" + url, route => route.abort("internetdisconnected"), { times: 1 });
        await page.clock.fastForward(8000);
        await expect(warning).toBeVisible();
        await notYet();
        await expect(walk).toHaveValue("2");
      }
      const reread = await holdForm(page, url);
      if (offline) await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      else await page.clock.fastForward(8000);
      await expect.poll(() => reads.length).toBe(offline ? 3 : 2);
      const fresh = await reread();
      expect(fresh.body).toMatchObject({ startDate: "2026-11-02" });
      expect(fresh.result).toMatchObject({ version: original.version, today: "2026-11-08",
        form: { start: "2026-11-02", week: 1, training: { attempt: 1 } } });
      await notYet();
      await fresh.release();
      await expect(assessment).toBeEnabled();
      await expect(early).toHaveCount(0);
      await expect(warning).toHaveCount(0);
      await expect(page.getByRole("button", { name: /推到第 2 周/ })).toBeDisabled();
      await expect(walk).toHaveValue("2");
      await expect(page.getByLabel("核对哪一周")).toHaveValue("2026-11-02");
      expect(writes).toEqual([]);
    } finally { await srv.close(); }
  });
}
