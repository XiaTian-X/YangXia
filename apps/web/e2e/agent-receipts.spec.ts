import { expect, test, type Page } from "@playwright/test";
import { DECLARATION } from "@yangxia/course-core";
import { api, mockRecipient } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";

type Server = Awaited<ReturnType<typeof startLiveTestServer>>;
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const card = (page: Page) => page.getByTestId("agent-confirm-card");
const receipt = (page: Page) => page.getByTestId("agent-receipt");

async function setup(page: Page, srv: Server) {
  await page.goto(srv.baseUrl);
  const password = "AdminPass123!";
  for (const [name, value] of Object.entries({ password, confirmPassword: password, setupCode: srv.setupCode })) {
    await page.locator("input[name=" + name + "]").fill(value);
  }
  await button(page, "创建管理员并进入").click();
  await expect(button(page, "去建档")).toBeVisible();
  const answers = { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
  const { form } = await api(page, "/api/intake/form", answers);
  const screening = Object.fromEntries(form.screening.items.map((x: string) => [x, "否"]));
  const { id } = await createByApi(page, api, "/api/profiles/from-intake", {
    input: {
      code: "回执甲", timezone: "Asia/Shanghai", startDate: "2026-11-02", wake: "07:00",
      birth: "1995-05", body: "不记", choices: ["table-row"],
      answers: { ...answers, screening, conditions: { 高血压: false } },
    },
    initialAssessment: { schema: "yangxia.assessment" + "/1", date: "2026-11-02", kind: "入门", base: 0,
      tests: [{ id: "pushup-test", level: 2, value: 8 }] },
  });
  const { thread } = await api(page, "/api/agent/threads", { profileId: id, title: "合成对话" });
  await open(page, srv);
  return { thread, path: "/api/agent/threads/" + thread.id, profileId: id };
}

async function open(page: Page, srv: Server) {
  await mockRecipient(page);
  await page.goto(srv.baseUrl);
  await button(page, "养夏助手").click();
  await expect(button(page, "合成对话")).toBeDisabled();
}

async function send(page: Page) {
  await page.getByPlaceholder("输入问题或指令").fill("核对合成样例");
  await button(page, "发送").click();
}

test("真实确认成功后回读断开，连续点击与重读只写一次，删除对话保留业务记录", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path } = await setup(page, srv);
    await send(page);
    await expect(card(page)).toContainText("cardioClear");
    const version = async () => (await api(page, "/api/profiles")).profiles[0].version;
    const before = await version();
    let writes = 0;
    let failReads = false;
    await page.route("**" + path + "/confirm", async route => {
      writes++;
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      failReads = true;
      await route.fulfill({ response });
    });
    await page.route("**" + path, route => failReads && route.request().method() === "GET" ? route.abort() : route.continue());
    const confirm = button(page, "确认并保存");
    await expect(confirm).toBeEnabled();
    await confirm.evaluate((el: HTMLButtonElement) => { el.click(); el.click(); });
    await expect(receipt(page)).toContainText("已保存");
    await expect(page.getByRole("alert")).toContainText("对话暂未更新。无需再次提交。");
    await expect(card(page)).toHaveCount(0);
    failReads = false;
    await button(page, "重新读取对话").click();
    await expect(page.getByText(/用户已确认并完成写入/)).toBeVisible();
    await expect(receipt(page)).toContainText("已保存");
    await button(page, "删除当前对话").click();
    await expect(receipt(page)).toHaveCount(0);
    expect(writes).toBe(1);
    expect(await version()).toBe(before + 1);
  } finally { await srv.close(); }
});

test("另页取消与服务端过期均不可二次确认，重开缺提醒时只能核对或取消", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path } = await setup(page, srv);
    await send(page);
    await expect(button(page, "确认并保存")).toBeEnabled();
    const other = await page.context().newPage();
    await open(other, srv);
    await expect(card(other)).toContainText("无法核对原预览");
    await expect(button(other, "确认并保存")).toBeDisabled();
    await button(other, "取消").click();
    await expect(receipt(other)).toContainText("本次操作已取消");
    await other.close();
    let count = 0;
    page.on("request", req => { if (req.url().endsWith(path + "/confirm")) count++; });
    await button(page, "确认并保存").click();
    await expect(receipt(page)).toContainText("可能已处理或过期");
    await send(page);
    await expect(button(page, "确认并保存")).toBeEnabled();
    srv.setNow(new Date("2026-11-02T03:15:01Z"));
    await button(page, "确认并保存").click();
    await expect(receipt(page)).toHaveCount(2);
    await expect(card(page)).toHaveCount(0);
    expect(count).toBe(0);
  } finally { await srv.close(); }
});

function stream(events: Record<string, unknown>[]) {
  return {
    contentType: "text/event-stream",
    body: events.map(ev => "event: " + ev.type + "\ndata: " + JSON.stringify(ev) + "\n\n").join(""),
  };
}

test("断流与多卡分离，存疑重读不解锁，详情有旧卡或百条消息也不覆盖成功回执，失权清除", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { thread, path } = await setup(page, srv);
    const cards = [1, 2, 3].map(week => ({
      id: "review-" + week, toolName: "submit_weekly_review", summary: "合成原周 " + week,
      preview: { action: "submit_weekly_review", week, review: {}, text: DECLARATION, changes: [], unresolved: [], retired: 0 },
    }));
    let denied = false;
    const calls: string[] = [];
    await page.route("**" + path, route => denied ? route.fulfill({ status: 403, json: { code: "FORBIDDEN" } }) : route.fulfill({
      json: {
        thread, messages: Array.from({ length: 100 }, (_, id) => ({ id, role: "user", content: { text: "合成历史" } })),
        pendingConfirmations: cards.map(c => ({ ...c, expiresAt: "2026-11-02T03:15:00Z" })),
      },
    }));
    await page.route("**" + path + "/messages", route => route.fulfill(stream(cards.map(c => ({
      type: "confirmation_required", ...c, confirmationId: c.id, warnings: [{ path: "review", message: "保留原提醒" }],
    })))));
    await page.route("**" + path + "/confirm", route => {
      const { confirmationId } = route.request().postDataJSON();
      calls.push(confirmationId);
      if (confirmationId === "review-1") return route.abort();
      if (confirmationId === "review-2") return route.fulfill({ json: { ok: true, result: { ok: true, data: { id: "r", version: 3 } } } });
      return route.fulfill({ status: 409, json: { code: "CONFIRMATION_ALREADY_HANDLED" } });
    });
    await send(page);
    await expect(page.getByText(/回复中断/)).toBeVisible();
    const week = (n: number) => card(page).filter({ hasText: "合成原周 " + n });
    await expect(week(1)).toContainText("保留原提醒");
    await week(1).getByRole("button", { name: "确认并保存" }).click();
    await expect(receipt(page)).toContainText("还不能确定是否已保存");
    await button(page, "核对结果").click();
    await expect(week(1)).toHaveCount(0);
    await week(2).getByRole("button", { name: "确认并保存" }).click();
    await expect(receipt(page).filter({ hasText: "第 2 周复盘已保存" })).toBeVisible();
    await expect(week(2)).toHaveCount(0);
    await week(3).getByRole("button", { name: "取消" }).click();
    await expect(receipt(page).filter({ hasText: "尚不能确认是否已取消" })).toBeVisible();
    await expect(card(page)).toHaveCount(0);
    denied = true;
    await button(page, "核对结果").first().click();
    await expect(page.getByText(/当前无权查看/)).toBeVisible();
    await expect(receipt(page)).toHaveCount(0);
    await expect(page.getByText("合成历史")).toHaveCount(0);
    expect(calls).toEqual(cards.map(c => c.id));
  } finally { await srv.close(); }
});

test("直接发课独立交付，按记录查已作废，隐藏原始工具值与待确认结果，切换未关联对话不串资料", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, profileId } = await setup(page, srv);
    const one = { courseName: "合成课甲", courseRecordId: "p1", follow: [{ name: "另做甲", reason: "见原文" }], notes: ["提示甲"] };
    const two = { courseName: "合成课乙", courseRecordId: "p2", follow: ["另做乙"], notes: ["提示乙"] };
    const data = {
      ...one, declaration: DECLARATION, parts: [one, two], partsNote: "当天按顺序完成，合计一次",
      checks: [{ ask: "现场核对", stop: "未通过请停" }], warnings: [{ message: "原提醒" }], raw: "不可显示",
    };
    await page.route("**" + path + "/messages", route => route.fulfill(stream([
      { type: "tool_result", toolName: "publish_course", toolCallId: "x", result: { ok: true, data } },
      { type: "tool_result", toolName: "publish_course", toolCallId: "y", result: { ok: true, pendingConfirmation: true, data } },
      { type: "done", text: "" },
    ])));
    await page.route("**/api/profiles/*/schedule", route => route.fulfill({ json: {
      profileId, activeCourses: [], invalidatedCourses: [{ id: "p2" }],
    } }));
    await page.setViewportSize({ width: 390, height: 844 });
    await send(page);
    await expect(receipt(page)).toHaveCount(1);
    for (const item of ["已作废", "未经专业审核", "第 1 部分", "合成课乙", "另做甲", "另做乙", "提示乙", "未通过请停", "原提醒", "跟练版本及分课"]) {
      await expect(receipt(page)).toContainText(item);
    }
    await expect(page.getByText("不可显示")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await button(page, "查看未关联对话和建档讲解").click();
    await expect(receipt(page)).toHaveCount(0);
    await expect(page.getByText("合成课乙")).toHaveCount(0);
  } finally { await srv.close(); }
});

test("当次写入回执缺项且对话读取失败，按原操作给出核对入口，不猜测成功", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path } = await setup(page, srv);
    let sent = 0;
    await page.route("**" + path + "/messages", route => {
      sent++;
      return route.fulfill(stream([
        { type: "tool_result", toolName: "save_meal_plan", toolCallId: "m", result: { ok: true } },
        { type: "tool_result", toolName: "publish_course", toolCallId: "c", result: { ok: true, data: { courseName: "不可展示" } } },
        { type: "tool_result", toolName: "get_profile_state", toolCallId: "r", result: { ok: true } },
        { type: "tool_result", toolName: "publish_course", toolCallId: "p", result: { ok: true, pendingConfirmation: true } },
        { type: "done", text: "" },
      ]));
    });
    await page.route("**" + path, route => route.abort(), { times: 1 });
    await send(page);
    await expect(page.getByRole("alert")).toContainText("对话暂未更新");
    await expect(receipt(page)).toHaveCount(2);
    for (const tab of ["饮食与模板", "排课中心"]) {
      const result = receipt(page).filter({ hasText: "去" + tab + "核对" });
      await expect(result).toContainText("还不能确定是否已保存");
      await expect(result).not.toContainText(/菜单已保存|已收到课程发布结果|不可展示/);
    }
    await button(page, "重新读取对话").click();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(receipt(page)).toHaveCount(2);
    expect(sent).toBe(1);
  } finally { await srv.close(); }
});

test("确认前重读原对话返回普通 404，清除旧卡与正文且不发送确认", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path } = await setup(page, srv);
    await send(page);
    await expect(button(page, "确认并保存")).toBeEnabled();
    await expect(card(page)).toContainText("cardioClear");
    let posts = 0;
    page.on("request", req => { if (req.url().endsWith(path + "/confirm")) posts++; });
    await page.route("**" + path, route => route.fulfill({ status: 404, body: "Not Found" }));
    await button(page, "确认并保存").click();
    await expect(page.getByRole("alert")).toContainText("当前无权查看");
    await expect(card(page)).toHaveCount(0);
    await expect(page.getByText("核对合成样例")).toHaveCount(0);
    await expect(button(page, "合成对话")).toHaveCount(0);
    expect(posts).toBe(0);
  } finally { await srv.close(); }
});

test("操作前核对失败不发请求，明确拒绝保留原因，版本冲突禁用旧卡", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path } = await setup(page, srv);
    await send(page);
    const confirm = button(page, "确认并保存");
    await expect(confirm).toBeEnabled();
    let writes = 0;
    await page.route("**" + path + "/confirm", route => {
      writes++;
      return route.fulfill(writes === 1
        ? { status: 422, json: { code: "PROFILE_VALIDATION_FAILED", message: "请核对录入日期" } }
        : { status: 409, json: { code: "VERSION_CONFLICT", message: "档案已更新" } });
    });
    await page.route("**" + path, route => route.abort(), { times: 1 });
    await button(page, "取消").click();
    await expect(page.getByRole("alert")).toContainText("尚未发出取消请求");
    await button(page, "重新读取对话").click();
    await expect(confirm).toBeEnabled();
    expect(writes).toBe(0);
    await confirm.click();
    await expect(receipt(page)).toContainText("尚未保存");
    await expect(receipt(page)).toContainText("请核对录入日期");
    await confirm.click();
    await expect(receipt(page)).toContainText("原确认卡已失效");
    await expect(card(page)).toHaveCount(0);
    expect(writes).toBe(2);
  } finally { await srv.close(); }
});

test("代管档案确认后切回本人，迟到的保存回执不串到本人对话", async ({ page }) => {
  const srv = await startLiveTestServer();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  try {
    const { profileId } = await setup(page, srv);
    const answers = { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
    const { form } = await api(page, "/api/intake/form", answers);
    const screening = Object.fromEntries(form.screening.items.map((x: string) => [x, "否"]));
    const managed = await createByApi(page, api, "/api/profiles/from-intake", {
      isManaged: true, input: {
        code: "代管乙", timezone: "Asia/Shanghai", startDate: "2026-11-02", wake: "07:00",
        birth: "1996-04", body: "不记", choices: ["table-row"],
        answers: { ...answers, screening, conditions: { 高血压: false } },
      },
    });
    await page.reload();
    const profiles = page.getByLabel("切换当前档案");
    await profiles.selectOption(managed.id);
    await button(page, "养夏助手").click();
    await send(page);
    await expect(button(page, "确认并保存")).toBeEnabled();
    await page.route("**/api/agent/threads/*/confirm", async route => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await wait;
      await route.fulfill({ response });
    });
    const response = page.waitForResponse(res => res.url().endsWith("/confirm"));
    const request = page.waitForRequest(req => req.url().endsWith("/confirm"));
    await button(page, "确认并保存").click();
    await request;
    await profiles.selectOption(profileId);
    await expect(button(page, "合成对话")).toBeDisabled();
    release();
    await response;
    await expect(page.getByText(/档案 回执甲/)).toBeVisible();
    await expect(receipt(page)).toHaveCount(0);
    await expect(card(page)).toHaveCount(0);
    await expect(page.getByText(/cardioClear/)).toHaveCount(0);
  } finally { release(); await srv.close(); }
});
