import { test, expect, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import preact from "@preact/preset-vite";
import { build } from "vite";
import { t022Wav } from "../test/t022-fixture.ts";

// 不依赖管理端接线，也不把测试入口打入网页。单独在无网络的页面内检查真实组件。
let code = "", css = "";
test.beforeAll(async () => {
  const bundle = await build({
    configFile: false, logLevel: "error", plugins: [preact()],
    build: {
      write: false, lib: {
        entry: fileURLToPath(new URL("./voice-review-harness.tsx", import.meta.url)),
        name: "VoiceReviewHarness", formats: ["iife"],
      },
    },
  });
  for (const out of Array.isArray(bundle) ? bundle : [bundle]) {
    if (!("output" in out)) continue;
    for (const part of out.output) {
      if (part.type === "chunk") code += part.code;
      else if (part.fileName.endsWith(".css")) css += part.source;
    }
  }
  expect(code.length).toBeGreaterThan(0);
  expect(css).toContain(".voice-review");
});

async function mount(page: Page, shortWindow = false) {
  await page.context().setOffline(true);
  await page.setContent(`<html lang="zh-CN"><body${shortWindow ? " data-short-window" : ""}></body></html>`);
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: code });
}
const field = (page: Page, name: string) => page.getByTestId("voice-review-" + name);
const load = (page: Page, data = t022Wav()) => field(page, "file").setInputFiles({ name: "不按文件名配对.wav", mimeType: "audio/wav", buffer: data });
const empty = (page: Page) => expect(page.getByTestId("result")).toHaveText("空");

async function controlledAudio(page: Page) {
  await page.evaluate(() => {
    const list: { offset: number; duration: number; advance: (seconds: number) => void; end: (early?: boolean) => void }[] = [];
    Object.assign(window, { list, AudioContext: class {
      state = "running";
      currentTime = 0;
      sampleRate = 44100;
      async resume() {}
      async close() { this.state = "closed"; }
      createBuffer() { return { getChannelData: () => new Float32Array(2205000) }; }
      createBufferSource() {
        const clock = this;
        return {
          onended: () => {}, connect() {}, disconnect() {}, stop() {},
          start(_at: number, offset: number, duration: number) {
            const onended = this.onended;
            list.push({ offset, duration, advance(seconds) { clock.currentTime = seconds; }, end(early) {
              if (!early) clock.currentTime = duration;
              onended();
            } });
          },
        };
      }
    } });
  });
}
const end = (page: Page, at = -1) => page.evaluate(i => {
  const { list } = window as unknown as { list: { end: () => void; offset: number; duration: number }[] };
  const entry = list.at(i)!;
  entry.end();
  return [entry.offset, entry.duration];
}, at);

async function finish(page: Page) {
  await field(page, "full").click();
  expect(await end(page)).toEqual([0, 50]);
  for (let i = 1; i <= 7; i++) await field(page, "check-" + i).check();
  await field(page, "blind").click();
  await expect(field(page, "check-1")).toHaveCount(0);
  await empty(page);
  expect(await end(page)).toEqual([0, 50]);
  await empty(page);
  await field(page, "confirm").check();
  await expect(page.getByTestId("result")).toHaveText("audio/wav 4410062");
}

test("逐段复听后还须脱稿连听和本人核对，任何撤销都让父组件失去旧副本", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", r => requests.push(r.url()));
  await mount(page);
  await controlledAudio(page);
  await load(page);
  await empty(page);
  await expect(field(page, "confirm")).toBeDisabled();
  const times = [0, 6, 18, 30, 35, 40, 43, 49];
  for (let i = 1; i <= 7; i++) {
    await expect(field(page, "check-" + i)).toBeDisabled();
    await field(page, "play-" + i).click();
    const start = i === 2 ? 0 : times[i - 1];
    expect(await end(page)).toEqual([start, times[i] - start]);
    await field(page, "check-" + i).check();
  }
  await field(page, "blind").click();
  await page.getByRole("button", { name: "停止", exact: true }).click();
  await end(page);
  await expect(field(page, "confirm")).toBeDisabled();
  await field(page, "blind").click();
  await end(page);
  await field(page, "confirm").check();
  await expect(page.getByTestId("result")).toHaveText("audio/wav 4410062");
  const tag = await page.evaluate(() => (window as unknown as { reviewedWav: Blob }).reviewedWav.slice(44, 54).text());
  expect(tag).toBe("T022-r1/00");
  await field(page, "confirm").uncheck();
  await empty(page);
  await field(page, "confirm").check();
  await field(page, "check-3").uncheck();
  await empty(page);
  await expect(field(page, "blind")).toBeDisabled();
  await field(page, "check-3").check();
  await expect(field(page, "confirm")).toBeDisabled();
  await finish(page);
  await load(page, t022Wav({ silentPart: 5 }));
  await expect(page.getByRole("alert")).toContainText("第 5 段");
  await empty(page);
  expect(requests).toEqual([]);
});

test("第 2 段连听标准版，单项与整稿在本段暂停后都不从中途起播", async ({ page }) => {
  await mount(page);
  await controlledAudio(page);
  await expect(page.getByText(/合成语音.*检查本地文件/)).toBeVisible();
  await load(page);
  const pair = field(page, "play-2");
  await expect(pair).toHaveText("连听第 1、2 段");
  const pauseAndReplay = async (name: string, seconds: number, length: number, resumeAt = 0) => {
    const button = field(page, name);
    await button.click();
    await page.evaluate(n => {
      const { list } = window as unknown as { list: { advance: (seconds: number) => void }[] };
      list.at(-1)!.advance(n);
    }, seconds);
    await expect(page.locator(".vr-player .vr-clock")).toHaveText(`00:${String(seconds).padStart(2, "0")} / 00:50`);
    await button.click();
    await expect(button).toHaveText(resumeAt === 0 ? "从第 1 段重新连听" : "继续试听");
    await end(page); // 已暂停的音源即使回报结束也不能算听完。
    if (name === "play-2") {
      await expect(field(page, "check-1")).toBeDisabled();
      await expect(field(page, "check-2")).toBeDisabled();
    }
    if (name === "blind") await expect(field(page, "confirm")).toHaveCount(0);
    else await expect(field(page, "confirm")).toBeDisabled();
    await empty(page);
    await button.click();
    expect(await end(page)).toEqual([resumeAt, length - resumeAt]);
  };
  await pauseAndReplay("play-2", 6, 18);
  for (const i of [1, 2]) {
    await expect(field(page, "check-" + i)).toBeEnabled();
    await expect(field(page, "check-" + i)).not.toBeChecked();
  }
  await expect(field(page, "check-3")).toBeDisabled();
  await pauseAndReplay("full", 12, 50);
  await pauseAndReplay("full", 18, 50, 18);
  for (let i = 1; i <= 7; i++) await field(page, "check-" + i).check();
  await pauseAndReplay("blind", 17, 50);
  await expect(field(page, "confirm")).toBeEnabled();
  await empty(page);
});

test("换稿、禁用、关闭页面后不接收旧文件和旧音源的完成事件", async ({ page }) => {
  await mount(page);
  await controlledAudio(page);
  await load(page);
  await field(page, "full").click();
  await page.evaluate(() => (window as unknown as { list: { end(early: boolean): void }[] }).list[0].end(true));
  await expect(page.getByRole("alert")).toContainText("没有播放到末尾");
  await expect(field(page, "check-1")).toBeDisabled();
  await field(page, "full").click();
  await field(page, "play-5").click();
  await end(page, 1);
  await expect(field(page, "check-1")).toBeDisabled();
  await field(page, "clear").click();
  await end(page);
  await load(page);
  await expect(field(page, "check-5")).toBeDisabled();
  await finish(page);
  await page.getByRole("button", { name: "切换禁用" }).click();
  await empty(page);
  await expect(field(page, "file")).toBeDisabled();
  await page.getByRole("button", { name: "切换禁用" }).click();
  await empty(page);
  await expect(field(page, "confirm")).toHaveCount(0);
  await expect(field(page, "full")).toHaveCount(0);
  await load(page);
  await finish(page);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await empty(page);
  await expect(field(page, "confirm")).toHaveCount(0);
  await load(page);
  await finish(page);
  await page.getByRole("button", { name: "切换页面" }).click();
  await empty(page);
});

test("音质提示只供复听，仍可依原流程校对，换文件不沿用旧疑点", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", r => requests.push(r.url()));
  await mount(page);
  await controlledAudio(page);
  const wav = t022Wav({ silentPart: 5 });
  wav.writeInt16LE(3200, 62 + 2 * (35 * 44100 + 4410));
  await load(page, wav);
  const notes = page.getByTestId("voice-quality");
  await notes.locator("summary").click();
  await expect(notes).toContainText("第 5 段");
  await expect(notes).toContainText("声音太短");
  await expect(field(page, "check-5")).toBeDisabled();
  await finish(page);
  await load(page);
  await expect(field(page, "check-5")).toBeDisabled();
  await expect(notes).toHaveCount(0);
  await empty(page);
  expect(requests).toEqual([]);
});

test("短口令试听拒绝超过样本范围的窗口，也不接收前一次的结束回调", async ({ page }) => {
  await mount(page, true);
  await controlledAudio(page);
  const play = page.getByRole("button", { name: "试听后半秒" });
  await play.click();
  await page.getByRole("button", { name: "超出一个采样点" }).click();
  await expect(page.getByRole("alert")).toContainText("试听范围与录音不符");
  expect(await end(page)).toEqual([0.5, 0.5]);
  await expect(page.locator("output")).toHaveText("未播完");
  await play.click();
  expect(await end(page)).toEqual([0.5, 0.5]);
  await expect(page.locator("output")).toHaveText("播完");
});

test("慢读取不覆盖新结果，未完成或拒播不能确认", async ({ page }) => {
  await mount(page);
  await page.evaluate(() => {
    const original = File.prototype.arrayBuffer;
    let first = true;
    File.prototype.arrayBuffer = async function () {
      if (first) {
        first = false;
        await new Promise<void>(resolve => Object.assign(window, { finishRead: resolve }));
      }
      return original.call(this);
    };
  });
  await load(page);
  await expect(page.getByText(/正在检查/)).toBeVisible();
  await load(page, t022Wav({ tag: "T022-r1/03" }));
  await expect(page.getByRole("alert")).toContainText("分段录音");
  await page.evaluate(() => (window as unknown as { finishRead: () => void }).finishRead());
  await page.waitForTimeout(120);
  await expect(field(page, "full")).toHaveCount(0);
  await page.evaluate(() => { Object.assign(window, { AudioContext: class { constructor() { throw Error(); } } }); });
  await load(page);
  await field(page, "full").click();
  await expect(page.getByRole("alert")).toContainText("无法播放");
  await expect(field(page, "check-1")).toBeDisabled();
  await empty(page);
});

test("真实浏览器音频节点按键开始和暂停，窄屏不溢出", async ({ page }) => {
  await mount(page);
  await load(page);
  await field(page, "play-5").click();
  await expect(field(page, "play-5")).toHaveText("暂停试听");
  await field(page, "play-5").click();
  await expect(field(page, "play-5")).toHaveText("继续试听");
  await expect(field(page, "check-5")).toBeDisabled();
  for (const width of [320, 390, 680, 1280]) {
    await page.setViewportSize({ width, height: 720 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  await field(page, "play-6").click();
  await expect(field(page, "check-6")).toBeEnabled({ timeout: 12000 });
  await expect(field(page, "check-5")).toBeDisabled();
  await empty(page);
});
