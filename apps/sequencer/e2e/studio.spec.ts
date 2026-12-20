// 录音完全由合成 WAV 与假流驱动。不调用浏览器真实麦克风。
import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { APP, openMore, openSettings } from "./ui.ts";

function wav(seconds = 0.4, amplitude = 5500, stereo = false, hz = 44100) {
  const channels = stereo ? 2 : 1, stride = channels * 2;
  const n = Math.round(seconds * hz);
  const bytes = Buffer.alloc(44 + stride * n);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(channels, 22);
  bytes.writeUInt32LE(hz, 24); bytes.writeUInt32LE(hz * stride, 28);
  bytes.writeUInt16LE(stride, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(n * stride, 40);
  for (let i = 0; i < n; i++) bytes.writeInt16LE(Math.round(amplitude * Math.cos(i / 10)), 44 + i * stride + stride - 2);
  return bytes;
}
function file(buffer: Buffer, name = "input.wav") { return { buffer, name, mimeType: "audio/wav" }; }
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const choose = (page: Page, i: number) => page.locator(".trial-parts button").nth(i).click();
const put = (page: Page, ...files: ReturnType<typeof file>[]) => page.locator('.studio input[type="file"]').setInputFiles(files);

async function enter(page: Page) {
  await openMore(page, "studio");
  await page.getByRole("button", { name: /录讲解$/ }).click();
}
async function save(page: Page, name = "下载本段") {
  const pending = page.waitForEvent("download");
  await button(page, name).click();
  const download = await pending;
  return file(await readFile(await download.path()), download.suggestedFilename());
}

test("不建档即可比较口令，切换不自动播，不写偏好，窄屏可操作", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", r => { if (/^https?:/.test(r.url())) requests.push(r.url()); });
  await page.goto(APP);
  const state = await page.evaluate(() => JSON.stringify(localStorage));
  await openMore(page, "studio");
  const count = page.locator(".studio-cover b");
  await expect(count).toHaveText("3");
  await button(page, "试听口令").click();
  await expect(page.locator(".studio-bars .heard").first()).toBeVisible();
  await button(page, "暂停口令").click();
  await button(page, "继续试听").click();
  await page.getByText("全程领呼吸", { exact: true }).click();
  await expect(count).toHaveText("9");
  await expect(button(page, "试听口令")).toBeVisible();
  await button(page, "动作报数").click();
  await expect(count).toHaveText("10");
  await page.getByText("只报关键次数", { exact: true }).click();
  await expect(page.getByText(/整组 15 次中的前 8 次/)).toBeVisible();
  await expect(count).toHaveText("5");
  await button(page, "试听口令").click();
  await expect(page.locator(".studio-bars .heard").first()).toBeVisible();
  await button(page, "自己录讲解").click();
  await expect(page.getByText(/不会替换正式课/)).toBeVisible();
  await expect(page.getByText(/管理员本人录制/)).toBeVisible();
  await expect(page.getByText(/各级别的要求不叠加/)).toBeVisible();
  await choose(page, 1);
  await expect(page.getByText(/各级别的要求不叠加/)).toBeVisible();
  for (const width of [320, 360, 390, 844]) {
    await page.setViewportSize({ width, height: 700 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  expect(await page.evaluate(() => JSON.stringify(localStorage))).toBe(state);
  expect(requests).toEqual([]);
});

test("拒绝开麦仍可导入。首次超时不声称有原件，错误和重录不覆盖原段", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia: () => Promise.reject(new Error("denied")) },
  }));
  await page.goto(APP);
  await enter(page);
  await button(page, "录这一段").click();
  await expect(page.locator(".studio [role=alert]")).toContainText("导入 WAV");
  await put(page, file(wav(6.1)));
  await expect(page.getByText(/超时了/)).toBeVisible();
  await expect(page.getByText(/原来的录音/)).toHaveCount(0);
  await expect(button(page, "采用这段")).toHaveCount(0);
  await button(page, "重录").click();
  await expect(page.locator(".studio [role=alert]")).toContainText("先点「放弃本次」");
  await button(page, "放弃本次").click();
  await expect(button(page, "导入 WAV")).toBeVisible();
  for (const bad of [file(Buffer.from("bad")), file(wav(.4, 0))]) {
    await put(page, bad);
    await expect(page.locator(".studio [role=alert]")).toBeVisible();
  }
  await put(page, file(wav(6, 5000, true, 48000)));
  await button(page, "采用这段").click();
  await put(page, file(wav(6.1)));
  await expect(page.getByText(/原来的录音已保留/)).toBeVisible();
  await button(page, "听原段").click();
  await expect(button(page, "暂停")).toBeVisible();
  await button(page, "放弃本次").click();
  await openSettings(page);
  await enter(page);
  const one = await save(page);
  await page.reload();
  await enter(page);
  await choose(page, 4);
  await put(page, { ...one, name: "改名.wav" });
  await expect(page.locator(".trial-parts button").first()).toHaveAttribute("aria-pressed", "true");
  await button(page, "采用这段").click();
  await expect(page.getByText("已采用 1 / 7")).toBeVisible();
});

test("分段 WAV 重开后按段恢复，混合稿严格 50 秒且不能当恢复文件", async ({ page }) => {
  await page.goto(APP);
  await enter(page);
  const pieces = [];
  const starts = [0, 6, 18, 30, 35, 40, 43];
  for (const i of starts.keys()) {
    await choose(page, i);
    if (i === 4) await expect(page.getByText(/三个“别”字/)).toBeVisible();
    if (i === 6) await expect(page.getByText(/读完结束提醒，最后留白 1 秒/)).toBeVisible();
    await put(page, file(wav(.4, 3000 + i * 500)));
    await button(page, "采用这段").click();
    pieces.push(await save(page));
    expect(pieces[i].name).toBe(`T022-r1-0${i + 1}.wav`);
  }
  await page.reload();
  await enter(page);
  await put(page, pieces[0], { ...pieces[0], name: "copy.wav" });
  await expect(page.getByText(/多个文件/)).toBeVisible();
  const wrong = Buffer.from(pieces[2].buffer);
  wrong.write("T022-r2", wrong.indexOf("T022-r1"));
  await put(page, pieces[0], file(wrong));
  await expect(page.getByText(/稿本或段号不匹配/)).toBeVisible();
  await expect(button(page, "采用这段")).toHaveCount(0);
  await put(page, ...pieces.reverse());
  await expect(page.getByText(/已导入 7 段/)).toBeVisible();
  for (const i of starts.keys()) {
    await choose(page, i);
    await expect(button(page, "连听 50 秒")).toHaveCount(0);
    await expect(button(page, "下载试听稿")).toHaveCount(0);
    await button(page, "采用这段").click();
  }
  await expect(page.getByText(/管理员本人.*系统管理 → 跟练声音.*T022-r1-试听稿\.wav.*T022-r1\/00/)).toBeVisible();
  await expect(page.getByText(/保留七段原件.*多选分段 WAV 导入.*完整试听稿不能恢复分段/)).toBeVisible();
  await button(page, "连听 50 秒").click();
  await expect(button(page, "暂停")).toBeVisible();
  await button(page, "暂停").click();
  const mix = await save(page, "下载试听稿");
  expect(mix.name).toBe("T022-r1-试听稿.wav");
  expect(mix.buffer.includes("T022-r1/00")).toBe(true);
  await expect(page.getByText(/完整试听稿已发起下载/)).toBeVisible();
  const data = mix.buffer.indexOf("data") + 8;
  expect(mix.buffer.length - data).toBe(50 * 44100 * 2);
  for (const [i, t] of starts.entries()) {
    expect(Math.abs(mix.buffer.readInt16LE(data + t * 88200) - (3000 + i * 500))).toBeLessThan(10);
    expect(mix.buffer.readInt16LE(data + (t + 1) * 88200)).toBe(0);
  }
  expect(mix.buffer.subarray(data + 49 * 88200).every(b => b === 0)).toBe(true);
  await put(page, { ...mix, name: pieces[0].name });
  await expect(page.getByText(/试听稿只能复听/)).toBeVisible();
  await expect(page.getByText("已采用 7 / 7")).toBeVisible();

  // 新录音尚未采用时，即使切到其他段，整段下载也必须明确沿用原录音。
  await choose(page, 4);
  await put(page, file(wav(.4, 9000)));
  await expect(button(page, "替换原段")).toBeVisible();
  await choose(page, 0);
  await expect(page.getByText(/第 5 段的新录音尚未采用.*仍用原段/)).toBeVisible();
  expect((await save(page, "下载试听稿")).buffer.equals(mix.buffer)).toBe(true);
  await choose(page, 4);
  await button(page, "替换原段").click();
  await expect(page.getByText(/新录音尚未采用/)).toHaveCount(0);
  const changed = await save(page, "下载试听稿");
  const start = data + 35 * 88200, end = data + 40 * 88200;
  expect(changed.buffer.subarray(0, start).equals(mix.buffer.subarray(0, start))).toBe(true);
  expect(Math.abs(changed.buffer.readInt16LE(start) - 9000)).toBeLessThan(10);
  expect(changed.buffer.subarray(end).equals(mix.buffer.subarray(end))).toBe(true);
  await button(page, "撤销采用").click();
  await expect(button(page, "下载试听稿")).toHaveCount(0);
});

test("等待授权时换段、离页或关闭视图，迟到流立即释放，不开启录音", async ({ page }) => {
  await page.addInitScript(() => {
    const test = { closed: 0, started: 0, open: () => {} };
    Object.assign(window, { test });
    Object.defineProperty(navigator, "mediaDevices", { value: {
      getUserMedia: () => new Promise(resolve => {
        test.open = () => resolve({ getTracks: () => [{ stop: () => test.closed++ }] });
      }),
    } });
    Object.defineProperty(window, "MediaRecorder", { value: class { start() { test.started++; } } });
  });
  await page.goto(APP);
  for (const [i, path] of ["part", "leave", "pagehide"].entries()) {
    await enter(page);
    await button(page, "录这一段").click();
    await expect(page.getByText("等待麦克风")).toBeVisible();
    await expect(page.getByText(/切段或离开会取消这次录音请求/)).toBeVisible();
    if (path === "part") await choose(page, 2);
    if (path === "leave") await openSettings(page);
    if (path === "pagehide") await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    const result = await page.evaluate(async () => {
      const t = (window as unknown as { test: { open(): void; closed: number; started: number } }).test;
      t.open(); await Promise.resolve();
      return [t.closed, t.started];
    });
    expect(result).toEqual([i + 1, 0]);
  }
});

// 停止后浏览器最后一批音频可能比下一次导航晚。用可控回调覆盖该窗口。
test("点停立即释放输入，尾帧回到原段，取消后的尾帧不能覆盖", async ({ page }) => {
  await page.addInitScript(encoded => {
    const state = { closed: 0, deliver: () => {} };
    Object.assign(window, { state });
    Object.defineProperty(navigator, "mediaDevices", { value: {
      getUserMedia: async () => ({ getTracks: () => [{ stop: () => state.closed++ }] }),
    } });
    Object.defineProperty(window, "MediaRecorder", { value: class {
      state = "inactive";
      ondataavailable?: (event: { data: Blob }) => void;
      onstop?: () => void;
      start() { this.state = "recording"; }
      stop() {
        this.state = "inactive";
        const bytes = state.closed === 3 ? new Uint8Array([0, 0]) : Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
        const data = this.ondataavailable, stop = this.onstop;
        state.deliver = () => {
          data?.({ data: new Blob([bytes], { type: "audio/wav" }) });
          stop?.();
        };
      }
    } });
  }, wav(.5).toString("base64"));
  const deliver = () => page.evaluate(() => {
    const state = (window as unknown as { state: { closed: number; deliver(): void } }).state;
    state.deliver();
    return state.closed;
  });
  await page.goto(APP);
  await enter(page);
  await button(page, "录这一段").click();
  await expect(page.getByText(/请先点「停止录音」再切段/)).toBeVisible();
  await button(page, "停止录音").click();
  await choose(page, 1);
  await expect(button(page, "取消处理")).toBeVisible();
  await openSettings(page);
  expect(await deliver()).toBe(1);
  await enter(page);
  await expect(page.locator(".trial-parts button").first()).toHaveAttribute("data-state", "待复听");
  await choose(page, 0);
  await expect(button(page, "重录")).toHaveCount(0);
  await button(page, "采用这段").click();
  await button(page, "重录").click();
  await button(page, "停止录音").click();
  await button(page, "取消处理").click();
  expect(await deliver()).toBe(2);
  await expect(button(page, "听本段")).toBeVisible();
  await expect(button(page, "替换原段")).toHaveCount(0);
  await button(page, "重录").click();
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  expect(await deliver()).toBe(3);
  await expect(button(page, "听本段")).toBeVisible();
  await button(page, "重录").click();
  await button(page, "停止录音").click();
  expect(await deliver()).toBe(4);
  await expect(page.locator(".trial-status")).toHaveText("录音失败");
  await expect(page.locator(".studio [role=alert]")).toContainText("原来的录音已保留");
  await button(page, "重录").click();
  await expect(page.locator(".trial-status")).toHaveText("录音中");
  await expect(page.locator(".studio [role=alert]")).toHaveCount(0);
  await button(page, "取消").click();
  await expect(page.locator(".trial-status")).toHaveText("已采用");
});

test("渲染中再次暂停保留进度，进入今天后未完成的试听不能发声", async ({ page }) => {
  await page.goto(APP);
  await openMore(page, "studio");
  await button(page, "试听口令").click();
  await expect(page.locator(".studio-bars .heard").nth(1)).toBeVisible();
  await button(page, "暂停口令").click();
  const before = await page.locator(".studio-bars .heard").count();
  await page.evaluate(() => {
    const orig = OfflineAudioContext.prototype.startRendering;
    const waiting: (() => void)[] = [];
    let started = 0;
    OfflineAudioContext.prototype.startRendering = function () {
      return new Promise<AudioBuffer>(resolve => waiting.push(() => resolve(orig.call(this))));
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.context instanceof AudioContext) started++;
      return start.apply(this, args);
    };
    Object.assign(window, { waiting, starts: () => started });
  });
  await button(page, "继续试听").click();
  await button(page, "暂停口令").click();
  await expect(page.locator(".studio-bars .heard")).toHaveCount(before);
  await button(page, "继续试听").click();
  await page.locator('[data-nav="today"]').click();
  const count = await page.evaluate(async () => {
    const w = window as unknown as { waiting: (() => void)[]; starts(): number };
    for (const run of w.waiting) run();
    await new Promise(resolve => setTimeout(resolve, 450));
    return w.starts();
  });
  expect(count).toBe(0);
});
