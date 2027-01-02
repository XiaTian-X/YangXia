// 真实打包器 + 临时服务端 + 文件夹输入。回调时序用受控播放时钟，短词另用浏览器实际解码。
import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exampleVoice } from "../test/voice-candidate-fixture.ts";
import { startLiveTestServer } from "./server.ts";

let temp: string;
test.beforeAll(() => {
  temp = mkdtempSync(join(tmpdir(), "yangxia-web-audition-"));
  exampleVoice(temp, "explanation");
  exampleVoice(temp, "short");
});
test.afterAll(() => { if (temp) rmSync(temp, { recursive: true, force: true }); });

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const folder = (page: Page) => page.getByLabel("选择候选文件夹");
async function open(page: Page, srv: Awaited<ReturnType<typeof startLiveTestServer>>) {
  await page.goto(srv.baseUrl);
  for (const [name, value] of Object.entries({ password: "CheckVoice2026!", confirmPassword: "CheckVoice2026!", setupCode: srv.setupCode }))
    await page.locator("input[name=" + name + "]").fill(value);
  await button(page, "创建管理员并进入").click();
  await button(page, "系统管理").click();
  await button(page, "管理跟练声音").click();
  await button(page, "检查本地文件").click();
  const outgoing: string[] = [];
  page.on("request", r => {
    if (r.method() !== "GET" || r.url().includes("/voices")) outgoing.push(new URL(r.url()).pathname);
  });
  return outgoing;
}

async function audioClock(page: Page) {
  await page.evaluate(() => {
    const queue: { end: () => void; duration: number; rate: number; offset: number }[] = [];
    Object.assign(window, { queue, AudioContext: class {
      state = "running";
      currentTime = 0;
      sampleRate = 44100;
      async resume() {}
      async close() { this.state = "closed"; }
      createBuffer(_channels: number, n: number, rate: number) {
        this.sampleRate = rate;
        return { getChannelData: () => new Float32Array(n) };
      }
      createBufferSource() {
        const clock = this;
        return {
          connect() {}, disconnect() {}, stop() {}, onended: () => {},
          start(_at: number, offset: number, duration: number) {
            const done = this.onended;
            queue.push({ offset, duration, rate: clock.sampleRate, end() { clock.currentTime = duration; done(); } });
          },
        };
      }
    } });
  });
}
const finish = (page: Page, which = -1) => page.evaluate(index => {
  const item = (window as unknown as { queue: { offset: number; duration: number; rate: number; end: () => void }[] }).queue.at(index)!;
  item.end();
  return [item.offset, item.duration, item.rate];
}, which);

test("本机候选 · 讲解连听，核对与返工互斥，换件后过期回调无效，全程不发请求", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const outgoing = await open(page, srv);
    await audioClock(page);
    await folder(page).setInputFiles(join(temp, "check", "explanation"));
    await expect(page.getByText("首批试样 · 4 / 4 项")).toBeVisible();
    await expect(page.getByText("讲解 01 + 02", { exact: true })).toBeVisible();
    await expect(page.getByText("核对三处", { exact: false })).toBeVisible();
    await expect(page.getByText(/第 2 段 · 段内 5.96 秒 · 本卡连听 11.96 秒/)).toBeVisible();
    const compare = page.getByLabel(/我已逐项/);
    const confirm = page.getByLabel(/我已听完整段/);
    await button(page, "试听").first().click();
    expect(await finish(page)).toEqual([0, 18, 44100]);
    await expect(compare).toBeDisabled();
    await button(page, "按顺序连听").click();
    expect(await finish(page)).toEqual([0, 30, 44100]);
    await compare.check();
    await button(page, "不看文字再听一遍").click();
    await expect(page.getByText("讲解 01 + 02", { exact: true })).toHaveCount(0);
    await button(page, "停止连听").click();
    await finish(page);
    await expect(confirm).toBeDisabled();
    await button(page, "不看文字再听一遍").click();
    await finish(page);
    await confirm.check();
    await expect(page.getByText(/本次试样已核听/)).toBeVisible();
    await button(page, "标记返工").nth(1).click();
    await expect(page.getByText(/讲解 05（T022-r1\/05）/)).toBeVisible();
    await expect(confirm).toHaveCount(0);
    await button(page, "取消返工标记").click();
    await expect(confirm).toBeDisabled();
    await button(page, "按顺序连听").click();
    await folder(page).setInputFiles(join(temp, "check", "explanation"));
    await expect(page.getByText("已播放 0 / 3")).toBeVisible();
    await finish(page);
    await expect(compare).toBeDisabled();
    await expect(button(page, "授权并发布")).toHaveCount(0);
    await button(page, "返回当前讲解").click();
    await expect(button(page, "添加跟练讲解")).toBeVisible();
    expect(outgoing).toEqual([]);
  } finally { await srv.close(); }
});

test("本机候选 · 原速短词真实播放，内置对照不算核听，组合连听不代确认，切换目录和手机宽度", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const outgoing = await open(page, srv);
    await page.setViewportSize({ width: 360, height: 800 });
    await folder(page).setInputFiles(join(temp, "check"));
    await page.getByRole("button", { name: /^短口令 ·/ }).click();
    await expect(page.getByText("首批试样 · 8 / 8 项")).toBeVisible();
    await button(page, "试听").first().click();
    await expect(button(page, "再听").first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await audioClock(page);
    await button(page, "听内置对照").first().click();
    expect((await finish(page))[2]).toBe(22050);
    await expect(page.getByText(/^已播放 1 \//)).toBeVisible();
    await button(page, "按顺序连听").click();
    await finish(page);
    await expect(page.getByText(/^已播放 8 \//)).toBeVisible();
    await button(page, "连听口令组合").click();
    await finish(page);
    await expect(page.getByLabel(/我已逐项/)).toBeEnabled();
    await expect(page.getByLabel(/我已逐项/)).not.toBeChecked();
    await page.getByRole("button", { name: /^动作讲解 ·/ }).click();
    await expect(page.getByText("已播放 0 / 3")).toBeVisible();
    await page.getByRole("button", { name: /^短口令 ·/ }).click();
    await expect(page.getByLabel(/我已逐项/)).toBeEnabled();
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    // 页面缓存返回会先遮挡全站，恢复并核过身份后，仍不应重现上次的核听进度。
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await expect(button(page, "选择文件夹")).toBeVisible();
    await expect(button(page, "按顺序连听")).toHaveCount(0);
    await folder(page).setInputFiles(join(temp, "job-short"));
    await expect(page.getByRole("alert").filter({hasText: "没找到 candidate.json"})).toBeVisible();
    const broken = mkdtempSync(join(temp, "broken-"));
    writeFileSync(join(broken, "candidate.json"), "{}");
    await folder(page).setInputFiles(broken);
    await expect(page.getByText(/候选清单不完整/)).toBeVisible();
    expect(outgoing).toEqual([]);
  } finally { await srv.close(); }
});

test("本机候选 · 仅收到依赖前文的第 2 段时指明补交位置，不提供空播放", async ({ page }) => {
  const path = exampleVoice(join(temp, "incomplete"), "explanation", false, "T022-r1/02");
  const srv = await startLiveTestServer();
  try {
    const outgoing = await open(page, srv);
    await folder(page).setInputFiles(path);
    await expect(page.getByRole("alert").filter({ hasText: "当前没有可听片段" })).toBeVisible();
    await expect(page.getByText("待补交 · T022-r1/01")).toBeVisible();
    await expect(page.getByText("待补前段 · T022-r1/02")).toBeVisible();
    await expect(button(page, "试听")).toHaveCount(0);
    await expect(button(page, "按顺序连听")).toHaveCount(0);
    await expect(page.getByLabel(/我已逐项/)).toHaveCount(0);
    expect(outgoing).toEqual([]);
  } finally { await srv.close(); }
});

test("复用旧口令 · 误选复听或定稿目录时指回本机听辨页，不执行外部文件或上传", async ({ page }) => {
  const path = mkdtempSync(join(temp, "assembly-"));
  writeFileSync(join(path, "assembly.json"), '{"schema":"yangxia.voice-assembly/1"}');
  const srv = await startLiveTestServer();
  try {
    const outgoing = await open(page, srv);
    await expect(page.getByText(/复用旧口令时.*听辨\.html/)).toBeVisible();
    await folder(page).setInputFiles(path);
    const alert = page.getByRole("alert").filter({ hasText: /仅供本机复听.*不能按本人录音发布.*听辨\.html/ });
    await expect(alert).toBeVisible();
    await button(page, "移除预览").click();
    writeFileSync(join(path, "听辨.html"), "<script>document.title='误执行'</script>");
    await folder(page).setInputFiles(path);
    await expect(alert).toBeVisible();
    await expect(button(page, "试听")).toHaveCount(0);
    expect(await page.title()).not.toBe("误执行");
    expect(outgoing).toEqual([]);
  } finally { await srv.close(); }
});
