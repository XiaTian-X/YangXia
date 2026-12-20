import { expect, test, type Page } from "@playwright/test";
import { APP, openMore } from "./ui.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

test("完整休息两版都能听到开始，切换即停且不写入跟练设置", async ({ page }) => {
  await page.goto(APP);
  await openMore(page, "studio");
  const before = await page.evaluate(() => JSON.stringify(localStorage));
  type Play = { duration: number; offset: number; tail: boolean; stopped: boolean };
  await page.evaluate(() => {
    const plays: Play[] = [];
    Object.assign(window, { plays });
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.context instanceof AudioContext && this.buffer) {
        const { duration, sampleRate } = this.buffer;
        // “开始”的第二个字在三响开始信号之后。读实际渲染的尾部，不等待整段播放。
        const go = (duration < 90 ? 60 : 90) + 0.24;
        const tail = this.buffer.getChannelData(0).subarray(Math.ceil((go + 0.26) * sampleRate));
        const entry = { duration, offset: args[1] ?? 0, tail: tail.some(v => Math.abs(v) > 0.001), stopped: false };
        plays.push(entry);
        const stop = this.stop.bind(this);
        this.stop = (...params) => { entry.stopped = true; stop(...params); };
      }
      start.apply(this, args);
    };
  });
  const plays = () => page.evaluate(() => (window as unknown as { plays: Play[] }).plays);
  const count = page.locator(".studio-cover b");
  await expect(button(page, "前 18 秒")).toHaveAttribute("aria-pressed", "true");
  let starts = 0;
  for (const seconds of [60, 90]) {
    await button(page, `完整 ${seconds} 秒`).click();
    await expect(button(page, "试听口令")).toBeVisible();
    await expect(page.locator(".studio-cover")).toContainText(seconds === 60 ? "1:01.84" : "1:31.84");
    if (starts) expect((await plays()).at(-1)?.stopped).toBe(true);
    for (const width of [320, 390, 844]) {
      await page.setViewportSize({ width, height: 700 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    // 交换试听顺序，换时长保留当前试听选择。
    const order = seconds === 60 ? [true, false] : [false, true];
    for (const [index, sparse] of order.entries()) {
      await expect(count).toHaveText(sparse ? "8" : seconds === 60 ? "32" : "47");
      await button(page, "试听口令").click();
      starts++;
      await expect.poll(async () => (await plays()).length).toBe(starts);
      const current = (await plays()).at(-1);
      expect(current?.duration).toBeCloseTo(seconds + 1.84, 5);
      expect(current).toMatchObject({ offset: 0, tail: true, stopped: false });
      if (starts === 1) {
        await expect(page.locator(".studio-bars .heard").first()).toBeVisible();
        await button(page, "暂停口令").click();
        await button(page, "继续试听").click();
        starts++;
        await expect.poll(async () => (await plays()).length).toBe(starts);
        expect((await plays()).at(-1)?.offset).toBeGreaterThan(0);
      }
      if (index === 0) {
        await page.getByText(sparse ? "全程领呼吸" : "开头领一轮", { exact: true }).click();
        await expect(button(page, "试听口令")).toBeVisible();
        expect((await plays()).at(-1)?.stopped).toBe(true);
      }
    }
  }
  await button(page, "动作报数").click();
  await expect(count).toHaveText("10");
  await expect(page.locator(".studio-cover")).toContainText("0:24");
  expect((await plays()).every(p => p.stopped)).toBe(true);
  await button(page, "组间休息").click();
  await button(page, "前 18 秒").click();
  await expect(count).toHaveText("3");
  await expect(page.locator(".studio-cover")).toContainText("0:18");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).toBe(before);
});

test("渲染未完成就切换休息时长，旧结果不出声", async ({ page }) => {
  await page.goto(APP);
  await openMore(page, "studio");
  await page.evaluate(() => {
    let started = 0;
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.context instanceof AudioContext) started++;
      start.apply(this, args);
    };
    OfflineAudioContext.prototype.startRendering = function () {
      return new Promise<AudioBuffer>(resolve => Object.assign(window, {
        finishRender: () => resolve(this.createBuffer(1, 44100, 44100)),
        getStarts: () => started,
      }));
    };
  });
  await button(page, "完整 90 秒").click();
  await button(page, "试听口令").click();
  await expect(button(page, "暂停口令")).toBeVisible();
  await button(page, "完整 60 秒").click();
  await expect(button(page, "试听口令")).toBeVisible();
  const starts = await page.evaluate(async () => {
    const w = window as unknown as { finishRender(): void; getStarts(): number };
    w.finishRender();
    await new Promise(resolve => requestAnimationFrame(resolve));
    return w.getStarts();
  });
  expect(starts).toBe(0);
  await expect(page.locator(".studio-bars .heard")).toHaveCount(0);
});
