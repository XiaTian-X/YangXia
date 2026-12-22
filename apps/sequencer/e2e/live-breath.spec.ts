import { expect, test, type Page } from "@playwright/test";
import type { Course } from "@yangxia/course-core";
import { APP, discardRecord, endLive, liveButton, loadCourse, openSettings, startLive } from "./ui.ts";
import { timedCourse } from "./timed-course.ts";

const course: Course = {
  ...timedCourse(), presentation: { sequencer: { preCountdown: false, voiceEngine: "tts", music: "none" } },
};

type Probe = { notes: [number, string, number][]; peaks: number[]; spoken: string[]; tick: number; closed: boolean };
const read = (page: Page) => page.evaluate(() => (window as unknown as { probe: Probe }).probe);

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const probe: Probe = { notes: [], peaks: [], spoken: [], tick: -1, closed: false };
    Object.assign(window, { probe });
    Object.defineProperty(window, "SpeechSynthesisUtterance", { value: class {
      text: string;
      constructor(text: string) { this.text = text; }
    } });
    Object.defineProperty(window, "speechSynthesis", { value: Object.assign(new EventTarget(), {
      getVoices: () => [{ voiceURI: "test", lang: "zh-CN", name: "中文" }],
      speak: ({ text }: SpeechSynthesisUtterance) => { if (text.trim()) probe.spoken.push(text); },
      cancel() {},
    }) });

    // 只观察浏览器真实调度。区分动作提示音、预备倒数和普通打点，吸气的两个分音都要在。
    const firstHz = new WeakMap<AudioParam, number>();
    const output = new WeakMap<AudioNode, AudioNode>();
    AudioParam.prototype.setValueAtTime = new Proxy(AudioParam.prototype.setValueAtTime, {
      apply(fn, param, args) { firstHz.set(param, args[0]); return Reflect.apply(fn, param, args); },
    });
    AudioNode.prototype.connect = new Proxy(AudioNode.prototype.connect, {
      apply(fn, node, args) { output.set(node, args[0]); return Reflect.apply(fn, node, args); },
    });
    let ctx: BaseAudioContext | undefined;
    let first = 0;
    let tick = 0;
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (at = 0) {
      start.call(this, at);
      if (ctx !== this.context) {
        ctx = this.context;
        first = at;
        probe.closed = false;
        probe.notes = [];
        probe.peaks = [];
        this.context.addEventListener("statechange", () => { if (this.context.state === "closed") probe.closed = true; });
      }
      const hz = firstHz.get(this.frequency);
      const note = this.type === "triangle" && hz === 523.25 * 1.18 ? "呼"
        : this.type === "sine" && hz === 587.33 ? "吸" : this.type === "sine" && hz === 880 ? "吸尾" : null;
      if (!note) {
        tick = at;
        probe.tick = Math.round(at - first);
        return;
      }
      probe.notes.push([probe.tick, note, Math.round((at - tick) * 1000)]);
      if (note === "吸尾") return;
      // 旁路读取换气声道经过音量控制的实际输出，不采集麦克风或其他应用的声音。
      const trim = output.get(output.get(this)!)!;
      const analyser = this.context.createAnalyser();
      analyser.fftSize = 32768;
      trim.connect(analyser);
      setTimeout(() => {
        const samples = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(samples);
        if (this.context === ctx) probe.peaks.push(samples.reduce((max, v) => Math.max(max, Math.abs(v)), 0));
        trim.disconnect(analyser);
      }, 300);
    };
  });
  await page.goto(APP);
});

for (const mode of ["安卓", "其他平台", "不支持参数", "不支持模式", "设备错误"] as const) {
  test(`实时音频启动 · ${mode}`, async ({ page }) => {
    const sample = timedCourse();
    await loadCourse(page, sample, sample.name);
    await openSettings(page);
    await page.locator('[data-setting="voiceBake"]').uncheck();
    await page.evaluate(mode => {
      const userAgent = mode === "其他平台" ? "Mozilla/5.0 (Macintosh)" : "Mozilla/5.0 (Linux; Android 15; wv)";
      Object.defineProperty(navigator, "userAgent", { value: userAgent });
      const calls: AudioContextOptions[][] = [];
      Object.assign(window, { calls });
      window.AudioContext = new Proxy(AudioContext, {
        construct(target, args) {
          calls.push(args);
          if (mode === "不支持参数" && args.length) throw new TypeError("不支持音频参数");
          if (mode === "不支持模式" && args.length) throw new DOMException("不支持输出模式", "NotSupportedError");
          if (mode === "设备错误") throw new DOMException("无法打开音频设备", "InvalidStateError");
          return Reflect.construct(target, args);
        },
      });
    }, mode);
    if (mode === "设备错误") {
      await page.locator('[data-nav="today"]').click();
      await page.locator("[data-start]").click();
      await expect(page.getByText(/播放未能启动/)).toBeVisible();
      expect((await read(page)).notes).toEqual([]);
    } else {
      await startLive(page);
      await expect.poll(async () => (await read(page)).notes).toEqual([[0, "呼", 15]]);
      await liveButton(page, "[data-pause]").click();
      await liveButton(page, "[data-resume]").click();
      await endLive(page);
    }
    const playback = [{ latencyHint: "playback" }];
    const calls = await page.evaluate(() => (window as unknown as { calls: AudioContextOptions[][] }).calls);
    expect(calls).toEqual(mode === "其他平台" ? [[]] : mode.startsWith("不支持") ? [playback, []] : [playback]);
  });
}

test("计时仅设逐项下限，关闭语音后 15 个换气点都有同拍方向声，开启系统朗读不叠加", async ({ page }) => {
  await loadCourse(page, course, course.name);
  const voice = page.locator('[data-setting="voiceBake"]');
  await openSettings(page);
  await voice.uncheck();
  await startLive(page);
  const expected: Probe["notes"] = [];
  for (let sec = 0; sec < 30; sec += 2) {
    if (sec % 4 === 0) expected.push([sec, "呼", 15]);
    else expected.push([sec, "吸", 15], [sec, "吸尾", 53]);
  }
  await expect.poll(async () => (await read(page)).tick, { timeout: 12000 }).toBeGreaterThanOrEqual(5);
  expect((await read(page)).notes.slice(0, 4)).toEqual(expected.slice(0, 4));
  await expect(page.locator("[data-done]")).toBeVisible({ timeout: 45000 });
  const { notes, peaks, spoken } = await read(page);
  expect(notes).toEqual(expected);
  expect(spoken).toEqual([]);
  expect(peaks).toHaveLength(15);
  expect(peaks.every(p => p > 0.11 && p < 0.19), String(peaks)).toBe(true);

  await discardRecord(page);
  await openSettings(page);
  await voice.check();
  await startLive(page);
  await expect.poll(async () => (await read(page)).spoken, { timeout: 12000 }).toContain("呼");
  await expect.poll(async () => (await read(page)).tick).toBeGreaterThanOrEqual(5);
  const active = await read(page);
  expect(active.spoken).toEqual(["30秒", "吸", "呼"]);
  expect(active.notes.filter(([second]) => second < 5)).toEqual([[0, "呼", 15]]);
  await endLive(page);
  await discardRecord(page);

  await openSettings(page);
  await voice.uncheck();
  await startLive(page);
  await expect.poll(async () => (await read(page)).notes.slice(0, 4), { timeout: 10000 }).toEqual(expected.slice(0, 4));
  expect((await read(page)).spoken).toEqual(active.spoken);
  await endLive(page);
});

test("关人声后暂停跳段不排新提示，恢复只领当前段，停止后不再发声", async ({ page }) => {
  await loadCourse(page, { ...course, presentation: { sequencer: { preCountdown: true, music: "none" } } }, course.name);
  await openSettings(page);
  await page.locator('[data-setting="voiceBake"]').uncheck();
  await startLive(page);
  await liveButton(page, "[data-pause]").click();
  await liveButton(page, '[aria-label="下一段"]').click();
  await page.waitForTimeout(300);
  expect((await read(page)).notes).toEqual([]);
  await liveButton(page, "[data-resume]").click();
  await expect.poll(async () => (await read(page)).notes.map(n => n[1])).toEqual(["呼", "吸", "吸尾"]);
  await liveButton(page, "[data-pause]").click();
  await liveButton(page, '[aria-label="上一段"]').click();
  await liveButton(page, "[data-resume]").click();
  await page.waitForTimeout(2100);
  expect((await read(page)).notes.map(n => n[1])).toEqual(["呼", "吸", "吸尾"]);
  await endLive(page);
  await expect.poll(async () => (await read(page)).closed).toBe(true);
});
