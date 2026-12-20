// 纯合成短音和隔离回环站点。实际 WebAudio 走完两遍，验证本地校对与授权的分界。
// 这些操作不验证口播语义或真人听感。
import { expect, test } from "@playwright/test";
import { startLiveTestServer } from "./server.ts";
import { t022Wav } from "../test/t022-fixture.ts";

test("跟练声音只在确认范围后上传，刷新、撤回和删除保留独立语义", async ({ page }) => {
  test.setTimeout(195_000);
  const srv = await startLiveTestServer();
  const uploads: string[] = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.url().includes("/api/admin/voices/")) uploads.push(new URL(r.url()).pathname);
  });
  try {
    await page.setViewportSize({width: 1360, height: 910});
    await page.goto(srv.baseUrl);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    for (const [name, value] of Object.entries({ password: "TestAudio2026!", confirmPassword: "TestAudio2026!", setupCode: srv.setupCode }))
      await page.locator("input[name=" + name + "]").fill(value);
    await button("创建管理员并进入").click();
    await button("系统管理").click();
    await button("管理跟练声音").click();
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
