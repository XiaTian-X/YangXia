// 纯合成短音和隔离回环站点。实际 WebAudio 走完两遍，验证本地校对与授权的分界。
// 这些操作不验证口播语义或真人听感。
import { expect, test, type Page } from "@playwright/test";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { t022Wav } from "../test/t022-fixture.ts";

const base = "/api/admin/voices";
type Server = Awaited<ReturnType<typeof startLiveTestServer>>;
async function openAdmin(page: Page, srv: Server) {
  await page.setViewportSize({width: 1360, height: 910});
  await page.goto(srv.baseUrl);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  for (const [name, value] of Object.entries({ password: "TestAudio2026!", confirmPassword: "TestAudio2026!", setupCode: srv.setupCode }))
    await page.locator("input[name=" + name + "]").fill(value);
  await button("创建管理员并进入").click();
  await button("系统管理").click();
  await button("管理跟练声音").click();
  await expect(button("添加跟练讲解")).toBeVisible();
  await expect(page.getByText(/首周「腿臀训练」.*50 秒.*本人.*家庭.*同名不保证同声/)).toBeVisible();
  return button;
}

test("跟练声音只在确认范围后上传，刷新、撤回和删除保留独立语义", async ({ page }) => {
  test.setTimeout(195_000);
  const srv = await startLiveTestServer();
  const uploads: string[] = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.url().includes("/api/admin/voices/")) uploads.push(new URL(r.url()).pathname);
  });
  try {
    const button = await openAdmin(page, srv);
    await button("添加跟练讲解").click();
    const testId = (id: string) => page.getByTestId("voice-review-" + id);
    const choose = (buffer: Buffer) => testId("file").setInputFiles({ name: "sample.wav", mimeType: "audio/wav", buffer });
    await choose(t022Wav({ silentPart: 5 }));
    await expect(page.getByRole("alert")).toContainText("第 5 段");
    await choose(t022Wav());
    await expect(testId("confirm")).toBeDisabled();
    await testId("full").click();
    await expect(testId("check-7")).toBeEnabled({ timeout: 70_000 });
    for (let n = 1; n <= 7; n++) await testId("check-" + n).check();
    await testId("blind").click();
    await expect(testId("confirm")).toBeEnabled({ timeout: 70_000 });
    await testId("confirm").check();
    await expect(page.getByRole("radio", {name: "仅自己"})).not.toBeChecked();
    await expect(button("授权并发布")).toHaveCount(0);
    await page.getByRole("radio", {name: "指定现有成员和设备"}).check();
    await expect(button("授权并发布")).toHaveCount(0);
    await page.getByRole("radio", {name: "仅自己"}).check();
    await testId("confirm").uncheck();
    await expect(button("授权并发布")).toHaveCount(0);
    await testId("confirm").check();
    await expect(page.getByRole("radio", {name: "仅自己"})).not.toBeChecked();
    await page.getByRole("radio", {name: "仅自己"}).check();
    expect(uploads).toEqual([]);
    await button("授权并发布").click();
    await expect(page.getByRole("status").filter({ hasText: "无需重新发课" })).toBeVisible();
    expect(uploads).toEqual(["/api/admin/voices/preview", "/api/admin/voices/publish"]);
    await button("调整使用范围").click();
    await page.getByLabel(/重新授权给本人/).check();
    await button("授权并更新范围").click();
    await expect(page.getByRole("status").filter({ hasText: "已更新使用范围" })).toBeVisible();
    await button("停止作为默认").click();
    await button("确认停止作为默认").click();
    await expect(page.getByText("已停止默认", { exact:true })).toBeVisible();
    await button("撤回授权").click();
    await expect(page.getByText(/另存的文件无法收回/)).toBeVisible();
    await button("确认撤回授权").click();
    await expect(page.getByText("已撤回",{exact:true})).toBeVisible();
    await button("删除播放副本").click();
    await button("确认删除播放副本").click();
    await expect(page.getByRole("status").filter({ hasText: "已删除服务器" })).toBeVisible();
  } finally { await srv.close(); }
});

// 补测只模拟音源时钟，校稿与授权仍走实际页面，发布、停用及回执用本用例的回环服务。
async function review(page: Page) {
  await page.evaluate(() => {
    Object.assign(window, { AudioContext: class {
      state = "running";
      currentTime = 0;
      sampleRate = 44100;
      async resume() {}
      async close() { this.state = "closed"; }
      createBuffer() { return { getChannelData: () => new Float32Array(2205000) }; }
      createBufferSource() {
        const clock = this;
        return {
          onended() {}, connect() {}, disconnect() {}, stop() {},
          start(_at: number, _offset: number, duration: number) {
            queueMicrotask(() => { clock.currentTime += duration; this.onended(); });
          },
        };
      }
    } });
  });
  const field = (name: string) => page.getByTestId("voice-review-" + name);
  await field("file").setInputFiles({ name: "sample.wav", mimeType: "audio/wav", buffer: t022Wav() });
  await field("full").click();
  for (let n = 1; n <= 7; n++) await field("check-" + n).check();
  await field("blind").click();
  await field("confirm").check();
}

async function addSynthetic(page: Page, srv: Server, timbre: string, target: string) {
  const { version } = await api(page, base);
  const { previewId } = await api(page, base + "/preview", {
    version, scope: "family", targets: [target], scriptId: "T022-r1", timbre, approved: true,
  });
  const { session } = await api(page, "/api/auth/me");
  const response = await page.request.post(srv.baseUrl + base + "/publish", {
    headers: { "Content-Type": "audio/wav", Origin: srv.baseUrl, "X-YangXia-Session": session.id,
      "X-YangXia-CSRF": "1", "X-YangXia-Preview": previewId },
    data: t022Wav(),
  });
  expect(response.ok()).toBe(true);
  return (await response.json()).releaseId as string;
}

test("停用后按原稿和音色重新添加，重新选人，丢回执只查一次，其他音色与旧记录不变", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const button = await openAdmin(page, srv);
    const [owner] = (await api(page, base)).options;
    await api(page, "/api/admin/users", { username: "listener", password: "SamplePass2026!", role: "member" });
    const other = (await api(page, base)).options.find((o: { label: string }) => o.label === "listener");
    const original = await addSynthetic(page, srv, "default", owner.id);
    const stopped = await addSynthetic(page, srv, "male", owner.id);
    await api(page, base + "/change", { version: (await api(page, base)).version, id: stopped, action: "stop" });
    const before = await api(page, base);
    const panel = page.getByRole("region", { name: "跟练声音" });
    await panel.getByRole("button", { name: "刷新" }).click();
    await button("重新添加此音色").click();
    await expect(panel.getByRole("heading", { name: /重新添加此音色.*T022-r1.*音色 male/ })).toBeVisible();
    await review(page);
    await expect(panel.getByRole("radio", { name: "指定现有成员和设备" })).toBeChecked();
    await expect(panel.getByRole("radio", { name: "仅自己" })).toHaveCount(0);
    await expect(panel.getByLabel(owner.label, { exact: true })).not.toBeChecked();
    await expect(button("授权并发布")).toHaveCount(0);
    await panel.getByLabel("listener", { exact: true }).check();
    await expect(panel.getByText(/本次选择.*音色 male.*listener/)).toBeVisible();
    const sent: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().includes(base)) sent.push(new URL(request.url()).pathname);
    });
    await page.route("**" + base + "/publish", async route => {
      const result = await route.fetch();
      expect(result.ok()).toBe(true);
      await route.abort();
    });
    const preview = page.waitForRequest("**" + base + "/preview");
    await button("授权并发布").click();
    expect((await preview).postDataJSON()).toEqual({
      version: before.version, scope: "family", targets: [other.id], renew: [], approved: true, scriptId: "T022-r1", timbre: "male",
    });
    await expect(panel.getByRole("status")).toContainText(/音色 male.*listener.*已发布/);
    expect(sent).toEqual([base + "/preview", base + "/publish", base + "/receipt"]);
    const after = await api(page, base);
    expect(after.defaultTimbre).toBe(before.defaultTimbre);
    expect(after.releases).toHaveLength(3);
    for (const id of [original, stopped]) {
      expect(after.releases.find((r: { id: string }) => r.id === id)).toEqual(before.releases.find((r: { id: string }) => r.id === id));
    }
    const added = after.releases.find((r: { id: string }) => ![original, stopped].includes(r.id));
    expect(added).toMatchObject({ scriptId: "T022-r1", timbre: "male", targets: [other.id], status: "active" });
    await expect(button("重新添加此音色")).toHaveCount(0);
    await button("查看已发布的同音色").click();
    await expect(page.locator("#voice-" + added.id)).toBeFocused();
  } finally { await srv.close(); }
});

test("旧单稿接口重开不发送新字段，结果读回不符时不报成功，其他管理员的对象不展示", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const button = await openAdmin(page, srv);
    const panel = page.getByRole("region", { name: "跟练声音" });
    const { options, version } = await api(page, base);
    const old = { id: "older", scope: "self", status: "stopped", mine: true, targets: [], updatedAt: "2026-11-02T02:00:00Z" };
    const hidden = { ...old, id: "theirs", scope: "family", status: "active", mine: false };
    await page.route("**" + base, route => route.fulfill({ json: { options, version, releases: [old, hidden] } }));
    await panel.getByRole("button", { name: "刷新" }).click();
    await expect(panel.getByText("仅发布者可查看接收对象")).toBeVisible();
    await button("重新添加此音色").click();
    await review(page);
    await expect(panel.getByText(/本次选择.*音色 default.*仅自己/)).toBeVisible();
    const preview = page.waitForRequest("**" + base + "/preview");
    await button("授权并发布").click();
    expect((await preview).postDataJSON()).toEqual({ version, scope: "self", targets: [], renew: [], approved: true });
    await expect(panel.getByRole("alert")).toContainText("当前讲解与本次操作不一致");
    await expect(panel.getByRole("status")).toHaveCount(0);
  } finally { await srv.close(); }
});
