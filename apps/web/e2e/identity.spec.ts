import { expect, test, type Page } from "@playwright/test";
import { api, mockRecipient } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createByApi, readNotice } from "./wizard.ts";

const password = "AdminPass123!";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const user = (page: Page, username: string, role = "member") =>
  api(page, "/api/admin/users", { username, role, password });

async function init(page: Page, srv: Awaited<ReturnType<typeof startLiveTestServer>>) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(srv.baseUrl);
  for (const [name, value] of Object.entries({ password, confirmPassword: password, setupCode: srv.setupCode })) {
    await page.locator("input[name=" + name + "]").fill(value);
  }
  await button(page, "创建管理员并进入").click();
  await expect(button(page, "系统管理")).toBeVisible();
}

async function profile(page: Page, code: string, { teen = false, isManaged = true } = {}) {
  const answers = teen ? { stage: "初中", product: "13-17岁-纯徒手版" } :
    { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
  const { form } = await api(page, "/api/intake/form", answers);
  const screening = Object.fromEntries(form.screening.items.map((x: string) => [x, "否"]));
  return createByApi(page, api, "/api/profiles/from-intake", {
    isManaged, input: {
      code, timezone: "Asia/Shanghai", startDate: "2026-11-02", wake: "07:00",
      answers: { ...answers, screening, conditions: teen ? { 家长在旁边: false, 没地方跳: true } : { 高血压: false } },
      ...(teen ? { school: { stage: "初中", entry: 2025 }, choices: ["door-row"] } :
        { birth: "1995-05", body: "不记", choices: ["table-row"] }),
    },
  });
}

test("断网退出遮住所有标签，刷新仍须核实，重试撤销原会话", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    const other = await page.context().newPage();
    await other.goto(srv.baseUrl);
    await expect(button(other, "退出")).toBeVisible();
    await page.route("**/api/auth/logout", r => r.abort());
    await button(page, "退出").click();
    await expect(button(page, "重试退出")).toBeVisible();
    await expect(other.locator(".app-shell")).toHaveCount(0);
    expect((await page.request.get(srv.baseUrl + "/api/auth/me")).status()).toBe(200);
    await page.reload();
    await expect(button(page, "重试退出")).toBeVisible();
    await expect(page.locator(".app-shell")).toHaveCount(0);
    await page.unroute("**/api/auth/logout");
    await page.route("**/api/auth/logout", r => r.fulfill({ status: 401, json: { code: "PROXY_LOGIN" } }), { times: 1 });
    await button(page, "重试退出").click();
    await expect(button(page, "重试退出")).toBeVisible();
    await button(page, "重试退出").click();
    await expect(page.getByRole("heading", { name: "登录家庭排课台" })).toBeVisible();
    await expect(page.getByText("已退出原会话。", { exact: true })).toBeVisible();
    expect((await page.request.get(srv.baseUrl + "/api/auth/me")).status()).toBe(401);
  } finally { await srv.close(); }
});

for (const state of ["丢失凭据", "换成失效凭据", "换成有效凭据"] as const) {
  test(`断网退出后${state}，提醒核对仍然有效的原会话`, async ({ page }) => {
    const srv = await startLiveTestServer();
    try {
      await init(page, srv);
      const original = (await api(page, "/api/auth/me")).session.id;
      await page.route("**/api/auth/logout", r => r.abort(), { times: 1 });
      await button(page, "退出").click();
      await expect(button(page, "重试退出")).toBeVisible();
      if (state === "丢失凭据") await page.context().clearCookies();
      else {
        await api(page, "/api/auth/login", { username: "admin", password });
        if (state === "换成失效凭据") await api(page, "/api/auth/logout", {});
      }

      await button(page, "重试退出").click();
      await expect(page.getByRole("alert")).toContainText("无法确认原会话是否已退出");
      await expect(page.getByRole("alert")).toContainText("登录和绑定的设备");
      await expect(page.locator(".app-shell")).toHaveCount(0);
      await button(page, "重新进入").click();
      if (state !== "换成有效凭据") {
        await page.locator('input[name="username"]').fill("admin");
        await page.locator('input[name="password"]').fill(password);
        await button(page, "登录").click();
      }
      await expect(button(page, "家庭与档案")).toBeVisible();
      expect((await api(page, "/api/auth/devices")).devices).toContainEqual(
        expect.objectContaining({ id: original, isCurrent: false }),
      );
    } finally { await srv.close(); }
  });
}

test("没有广播时旧表单仍不能借新 Cookie 写入，同账号重登也须丢弃旧页面", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await user(page, "second", "admin");
    await button(page, "系统管理").click();
    await page.getByPlaceholder("新用户名").fill("stale");
    await page.getByPlaceholder(/初始密码/).fill(password);
    const old = (await api(page, "/api/auth/me")).session.id;
    // 模拟另一个旧客户端完成登录，故意绕开本页的跨标签通知。
    await api(page, "/api/auth/login", { username: "second", password, kind: "web" });
    const write = page.waitForResponse(r => r.url().endsWith("/api/admin/users") && r.request().method() === "POST");
    await button(page, "创建成员账号").click();
    const result = await write;
    expect(result.request().headers()["x-yangxia-session"]).toBe(old);
    expect(result.status()).toBe(409);
    await expect(button(page, "重新进入")).toBeVisible();
    await expect(page.getByPlaceholder("新用户名")).toHaveCount(0);
    expect((await api(page, "/api/admin/users")).users.some((u: any) => u.username === "stale")).toBe(false);
    await button(page, "重新进入").click();
    await expect(page.locator(".appbar .who")).toContainText("second");
    await api(page, "/api/auth/login", { username: "second", password, kind: "web" });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await expect(button(page, "重新进入")).toBeVisible();
  } finally { await srv.close(); }
});

test("换绑核对按目标重置，解除保留档案，其他管理员不能办未成年人的监护事项", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await user(page, "linked");
    await user(page, "otheradmin", "admin");
    const { id } = await profile(page, "代管甲");
    const child = await profile(page, "代管乙", { teen: true });
    await page.reload();
    await button(page, "家庭与档案").click();
    await page.getByLabel("切换当前档案").selectOption(id);
    const panel = page.getByText("核对、关联或解除本人账号", { exact: true });
    await panel.click();
    await button(page, "关联本人账号").click();
    const approve = async () => {
      await page.getByLabel("输入当前档案代号").fill("代管甲");
      for (const label of [/已当面核对，还是/, /已同步旧设备/, /已了解撤权/]) await page.getByLabel(label).check();
    };
    await page.getByLabel("接收的本人账号").fill("other");
    await approve();
    await page.getByLabel("接收的本人账号").fill("linked");
    await expect(button(page, "确认关联本人账号")).toBeDisabled();
    await approve();
    await button(page, "确认关联本人账号").click();
    await expect(page.getByText("本人账号 linked", { exact: true })).toBeVisible();
    await button(page,"撤回并删除…").click();
    await expect(page.getByText("只解除与成员账号 linked 的关联，保留该账号")).toBeVisible();
    await expect(page.getByText(/独立对话会保留/)).toBeVisible();
    await button(page,"不删了").click();
    await panel.click();
    await button(page, "解除原关联").click();
    await approve();
    await button(page, "确认解除关联").click();
    await expect.poll(async () => (await api(page, "/api/profiles/" + id)).memberUserId).toBeNull();
    await api(page, "/api/auth/login", { username: "otheradmin", password, kind: "web" });
    await page.reload();
    await button(page, "家庭与档案").click();
    await page.getByLabel("切换当前档案").selectOption(child.id);
    const card = page.locator(".grid-3 .card", { hasText: "代管乙" });
    await expect(card).toContainText("登记监护人");
    await expect(card.getByRole("button", { name: "手机扫码绑定" })).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    await expect(button(page, "撤回并删除…")).toHaveCount(0);
    await expect(button(page, "本人在场，一起看")).toHaveCount(0);
  } finally { await srv.close(); }
});

test("建档换关联人须重答，切档后丢弃迟到配对码、助手草稿和旧线程", async ({ page }) => {
  const srv = await startLiveTestServer();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  try {
    await init(page, srv);
    await user(page, "first");
    await user(page, "second");
    const a = await profile(page, "甲");
    const b = await profile(page, "乙");
    for (const [profileId, title] of [[a.id, "甲的对话"], [b.id, "乙的对话"], [null, "未关联的对话"]]) {
      await api(page, "/api/agent/threads", { profileId, title, skill: "general" });
    }
    await page.reload();
    await button(page, "家庭与档案").click();
    await page.getByLabel("切换当前档案").selectOption(a.id);
    await button(page, "新建档案").click();
    await page.getByRole("button", { name: /家里的老人、成年人/ }).click();
    await page.getByLabel(/档案代号/).fill("待建");
    await page.getByLabel(/关联的成员账号/).selectOption({ label: "first" });
    await page.getByLabel(/关联账号由这位使用者本人独用/).check();
    await button(page, "下一步").click();
    await page.getByRole("button", { name: /^65 岁以上/ }).click();
    await button(page, "下一步").click();
    await readNotice(page, /健康信息告知全文/);
    await page.getByRole("navigation", { name: "建档步骤" }).getByRole("button", { name: /建档之前/ }).click();
    await page.getByLabel(/关联的成员账号/).selectOption({ label: "second" });
    await expect(button(page, "下一步")).toBeDisabled();
    await page.getByLabel(/关联账号由这位使用者本人独用/).check();
    await button(page, "下一步").click();
    await page.getByRole("button", { name: /^65 岁以上/ }).click();
    await button(page, "下一步").click();
    await expect(page.locator(".consent-check input")).not.toBeChecked();
    page.once("dialog", d => d.accept());
    await button(page, "退出建档").click();
    await page.route("**/pairing-code", async route => {
      const response = await route.fetch();
      await wait;
      await route.fulfill({ response });
    });
    const pending = page.waitForRequest("**/pairing-code");
    await page.locator(".grid-3 .card", { hasText: "甲" }).getByRole("button", { name: "手机扫码绑定" }).click();
    await pending;
    await page.getByLabel("切换当前档案").selectOption(b.id);
    const done = page.waitForResponse("**/pairing-code");
    release();
    await done;
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await mockRecipient(page);
    await button(page, "养夏助手").click();
    await expect(button(page, "乙的对话")).toBeVisible();
    await page.locator(".chat-layout input").fill("乙的草稿");
    await page.getByLabel("切换当前档案").selectOption(a.id);
    await expect(button(page, "甲的对话")).toBeVisible();
    await expect(button(page, "乙的对话")).toHaveCount(0);
    await expect(page.locator(".chat-layout input")).toHaveValue("");
    let releaseStream!: () => void;
    const stream = new Promise<void>(resolve => { releaseStream = resolve; });
    await page.route("**/messages", async route => {
      await stream;
      await route.fulfill({ contentType: "text/event-stream", body: 'event: text_delta\ndata: {"text":"迟到的甲消息"}\n\n' });
    });
    await page.locator(".chat-layout input").fill("甲的消息");
    const sending = page.waitForRequest("**/messages");
    await button(page, "发送").click();
    const sent = await sending;
    expect(sent.headers()["x-yangxia-session"]).toBeTruthy();
    const cancelled = page.waitForEvent("requestfailed", r => r === sent);
    await button(page, "查看未关联对话和建档讲解").click();
    releaseStream();
    await cancelled;
    await expect(page.getByText("迟到的甲消息")).toHaveCount(0);
    await expect(button(page, "未关联的对话")).toBeVisible();
    await expect(button(page, "甲的对话")).toHaveCount(0);
  } finally { release(); await srv.close(); }
});


test("退出回执迟到不进入新账号，登录回执与 Cookie 不符时拒绝打开", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await user(page, "another", "admin");
    await page.route("**/api/auth/logout", async route => {
      const response = await route.fetch();
      await api(page, "/api/auth/login", { username: "another", password, kind: "web" });
      await route.fulfill({ response });
    });
    await button(page, "退出").click();
    await expect(page.getByRole("heading", { name: "登录家庭排课台" })).toBeVisible();
    expect((await api(page, "/api/auth/me")).user.username).toBe("another");
    await page.route("**/api/auth/login", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), sessionId: "stale-session" } });
    });
    await page.locator('input[name="username"]').fill("admin");
    await page.locator('input[name="password"]').fill(password);
    await button(page, "登录").click();
    await expect(button(page, "重新进入")).toBeVisible();
    await expect(page.locator(".app-shell")).toHaveCount(0);
  } finally { await srv.close(); }
});

test("暂无档案时退出空白向导后，可查看登录设备并让旧设备下线", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await api(page, "/api/auth/login", { username: "admin", password, kind: "web" });
    await page.reload();
    await button(page, "家庭与档案").click();
    await button(page, "退出建档").click();
    await expect(page.getByText(/请联系持有人核对本人关联/)).toBeVisible();
    await expect(button(page, "下线")).toBeVisible();
    await expect(button(page, "新建档案")).toBeVisible();
    page.once("dialog", d => d.accept());
    await button(page, "下线").click();
    await expect(button(page, "下线")).toHaveCount(0);
    await expect(page.getByText("这台", { exact: true })).toBeVisible();
  } finally { await srv.close(); }
});

test("代号预查拒绝已有本人档案，不能从步骤条绕过或提交问卷内容", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await profile(page, "原本人", { isManaged: false });
    await page.reload();
    await button(page, "家庭与档案").click();
    await button(page, "新建档案").click();
    await page.getByRole("button", { name: /^我自己/ }).click();
    const check = page.waitForResponse(r => r.url().endsWith("/api/intake/identity"));
    await page.getByLabel(/档案代号/).fill("另建");
    const result = await check;
    expect(result.request().postDataJSON()).toEqual({ who: "self", code: "另建" });
    expect(result.status()).toBe(409);
    const step = page.getByRole("navigation", { name: "建档步骤" });
    await expect(page.getByRole("alert")).toContainText("已有本人档案");
    await expect(button(page, "下一步")).toBeDisabled();
    await expect(step.getByRole("button", { name: /学段和场地/ })).toHaveCount(0);
    await expect(page.getByRole("group", { name: "使用者处于哪个阶段" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "建档之前" })).toBeVisible();
    await expect(page.locator('.preparation-progress [aria-current="step"]')).toContainText("给谁用");
    await page.getByRole("button", { name: /家里的老人、成年人/ }).click();
    await button(page, "下一步").click();
    await expect(step.locator('[aria-current="step"]')).toContainText("学段和场地");
  } finally { await srv.close(); }
});

test("历史资料可查原菜单和月度总结，不提供写入、开练或复盘入口", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    const {id} = await profile(page, "已归档");
    await api(page, "/api/agent/threads", { profileId:null, title:"保留的独立对话" });
    srv.retainHistory(id);
    await page.reload();
    await button(page, "家庭与档案").click();
    await button(page, "查阅已保存资料").click();
    await expect(button(page, "到排课中心查看本周安排")).toHaveCount(0);
    await expect(button(page, "去评估与周复盘")).toHaveCount(0);
    await expect(page.getByRole("group", { name: "新写资料" })).toHaveCount(0);
    for (const [label, kind] of [["菜单","menu"], ["月度总结","monthly_summary"]]) {
      await button(page, label).click();
      await expect(page.getByText("旧稿 " + kind, {exact:true})).toBeVisible();
      await expect(page.getByText(/这份档案只供查阅/)).toBeVisible();
    }
    await button(page, "返回家庭与档案查阅记录").click();
    await expect(button(page,"撤回并删除…")).toBeVisible();
    await button(page,"养夏助手").click();
    await expect(button(page,"保留的独立对话")).toBeVisible();
    await expect(button(page,"回到当前档案对话")).toHaveCount(0);
  } finally { await srv.close(); }
});

test("发送前能核对接收方，渠道变化或核对失败保留草稿，不新建空对话", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    await user(page, "reader");
    await api(page, "/api/auth/login", { username:"reader", password, kind:"web" });
    await page.reload();
    await expect(button(page, "养夏助手")).toBeVisible();
    let mode = "failed";
    const writes: string[] = [];
    page.on("request", req => {
      if (req.method() === "POST" && req.url().includes("/api/agent/threads")) writes.push(req.url());
    });
    await page.route("**/api/agent/info", async route => {
      if (mode === "failed") return route.abort();
      const res = await route.fetch();
      const json = { ...await res.json(), configured: mode === "ready" || mode === "changed",
        providerName: mode === "empty" ? null : mode === "changed" ? "新服务" : "模拟服务", providerRegion:"本机" };
      await route.fulfill({response:res,json});
    });
    await button(page, "养夏助手").click();
    const recipient = page.locator("#agent-recipient");
    const input = page.getByRole("textbox", {name: "消息"});
    const retry = button(page, "重新核对接收方");
    await expect(recipient).toContainText("暂时无法核对接收方");
    await expect(recipient).not.toContainText(/尚未设置|未发送/);
    await input.fill("合成草稿");
    for (const [state, message] of [["empty", "尚未设置助手服务"], ["offline", "助手暂不可用"]]) {
      mode = state;
      await retry.click();
      await expect(recipient).toContainText(message);
      await expect(button(page, "到系统管理核对模型")).toHaveCount(0);
      await expect(button(page, "发送")).toBeDisabled();
    }
    mode = "ready";
    await retry.click();
    await expect(recipient).toContainText("当前对话未关联档案");
    for (const width of [390,679,680,1440]) {
      await page.setViewportSize({width,height:840});
      await button(page,"发送").scrollIntoViewIfNeeded();
      await expect(recipient).toContainText("模拟服务」（本机）");
      await expect(recipient).toBeInViewport({ratio:1});
      await expect(button(page, "发送")).toHaveAccessibleDescription(/模拟服务.*本机/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    }
    mode = "changed";
    await button(page, "发送").click();
    await expect(recipient).toContainText("接收方已变化，消息未发送");
    await expect(input).toHaveValue("合成草稿");
    mode = "failed";
    await input.press("Enter");
    await expect(recipient).toContainText("暂时无法核对");
    await expect(input).toHaveValue("合成草稿");
    expect(writes).toEqual([]);
  } finally { await srv.close(); }
});

test("本人在另一台设备确认后，回到助手重核同一份档案并保留草稿，训练须知独立处理", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page,srv);
    const p = await profile(page, "切换确认", {isManaged:false});
    let missing = true;
    // 模拟另一设备完成健康信息确认。两次都还缺训练须知，不能据此拦截助手。
    await page.route("**/api/profiles", async route => {
      const response = await route.fetch();
      const data = await response.json();
      const record = data.profiles.find((r:{id:string})=>r.id===p.id);
      Object.assign(record, {consentMissing:missing?2:1, consentBlocked:true, healthBlocked:false});
      await route.fulfill({response,json:data});
    });
    await page.route("**/consents", async route => {
      const response = await route.fetch();
      const data = await response.json();
      for (const item of data.status.items) {
        if (item.kind === "健康信息") item.status = missing ? "过期" : "齐";
        if (item.kind === "风险告知" && item.scope === "训练") item.status = "缺";
      }
      await route.fulfill({response,json:data});
    });
    await mockRecipient(page);
    await page.reload();
    await button(page,"养夏助手").click();
    const input = page.getByRole("textbox",{name:"消息"});
    const status = page.locator("#agent-recipient");
    await expect(status).toContainText("这份档案的助手先停用");
    await input.fill("保留这段草稿");
    for (const label of ["去家庭与档案核对", '去"家庭与档案"看']) {
      const leaving = page.waitForEvent("dialog");
      const navigate = button(page,label).click();
      const prompt = await leaving;
      expect(prompt.message()).toContain("清空未发送的草稿");
      await prompt.dismiss();
      await navigate;
      await expect(input).toHaveValue("保留这段草稿");
    }
    await expect(button(page,"发送")).toBeDisabled();
    missing = false;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(button(page,"发送")).toBeEnabled();
    await expect(status).not.toContainText("助手先停用");
    await expect(input).toHaveValue("保留这段草稿");
    await expect(page.getByText(/还有告知没确认/)).toBeVisible();
    await page.route("**/consents", route => route.abort(), { times:1 });
    await button(page,"发送").click();
    await expect(status).toContainText("暂时无法核对健康信息确认");
    await expect(status).not.toContainText("未发送");
    missing = true;
    await button(page,"重新核对接收方").click();
    await expect(status).toContainText("这份档案的助手先停用");
    await expect(button(page,"发送")).toBeDisabled();
    await expect(input).toHaveValue("保留这段草稿");
  } finally { await srv.close(); }
});

test("空对话创建期间接收方改变，服务端拒绝旧请求并保留草稿，不发送历史", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    await init(page,srv);
    const set = (value:string) => api(page,"/api/admin/settings",{items:[{key:"agent.provider",value}]},"PATCH");
    await set("deepseek");
    await button(page,"养夏助手").click();
    const recipient=page.locator("#agent-recipient");
    await expect(recipient).toContainText("DeepSeek");
    const input=page.getByRole("textbox",{name:"消息"});
    const message="只给原接收方的草稿";
    await input.fill(message);
    await page.route("**/api/agent/threads", async route => {
      const response = await route.fetch();
      await set("openai");
      await route.fulfill({response});
    }, {times:1});
    const refused = page.waitForResponse("**/messages");
    await button(page,"发送").click();
    const res = await refused;
    expect(res.status()).toBe(409);
    expect((await res.json()).code).toBe("AGENT_RECIPIENT_CHANGED");
    await expect(input).toHaveValue(message);
    await expect(page.locator(".bubble.user")).toHaveCount(0);
    await expect(recipient).toContainText("接收方已变化，消息未发送");
    await expect(recipient).toContainText("OpenAI");
    const path=new URL(res.url()).pathname.replace(/\/messages$/,"");
    expect((await api(page,path)).messages).toHaveLength(0);
    await button(page,"家庭与档案").click();
    await expect(page.locator(".declbar")).toContainText("OpenAI");
    await expect(page.locator(".declbar")).not.toContainText("DeepSeek");
  } finally {await srv.close();}
});

test("另一设备更换接收方，已确认列表和页眉在前台同步，迟到的旧来源不能覆盖",async({page})=>{
  const srv=await startLiveTestServer();
  try {
    await init(page,srv);
    await profile(page,"接收方",{isManaged:false});
    await page.reload();
    await button(page,"家庭与档案").click();
    const row=page.locator('[data-consent="健康信息-本人-训练"]');
    await expect(row).toContainText("已确认");
    let release!:()=>void;
    const wait=new Promise<void>(done=>{release=done});
    let started!:()=>void;
    const reading=new Promise<void>(done=>{started=done});
    const set=async(value:string)=>{
      await api(page,"/api/admin/settings",{items:[{key:"agent.provider",value}]},"PATCH");
      await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
    };
    await page.route("**/api/agent/info",async route=>{
      const response=await route.fetch();
      started(); await wait;
      await route.fulfill({response});
    },{times:1});
    await set("deepseek");
    await reading;
    await expect(row).toContainText("要重新确认");
    await set("openai");
    await expect(page.locator(".declbar")).toContainText("OpenAI");
    const delayed=page.waitForResponse("**/api/agent/info");
    release();
    await delayed;
    await row.getByRole("button",{name:"看完、重新确认"}).click();
    await expect(page.getByRole("region",{name:"健康信息告知全文"})).toContainText("OpenAI");
    await expect(page.locator(".declbar")).toContainText("OpenAI");
    await expect(page.getByRole("dialog").getByRole("button",{name:"确认",exact:true})).toBeDisabled();
  } finally {await srv.close();}
});
