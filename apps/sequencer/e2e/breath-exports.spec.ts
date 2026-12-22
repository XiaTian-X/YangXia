// 从实际下载的音轨排除打点干扰。三份文件的时钟、画面节奏、音量和打点设置相同。
import { expect, test, type Page } from "@playwright/test";
import { buildSrt, buildTimeline, type Course } from "@yangxia/course-core";
import { readFileSync } from "node:fs";
import { VoiceBank } from "../src/audio/voice-bank.ts";
import { APP, loadCourse, openMore } from "./ui.ts";
import { timedCourse } from "./timed-course.ts";

function sample(lead: number, required: boolean): Course {
  const course = timedCourse({ lead, required });
  return { ...course, name: required ? `计时领${lead}次` : "仅打点",
    presentation: { sequencer: { ...course.presentation?.sequencer, voiceBake: false } } };
}

async function save(page: Page, course: Course, kind: string) {
  await loadCourse(page, course, course.name);
  await openMore(page, "export");
  const download = page.waitForEvent("download", { timeout: 120_000 });
  await page.locator(`[data-export="${kind}"]`).click();
  return (await download).path();
}

for (const kind of ["wav", "webm"]) {
  test(`${kind} 关闭语音报数，计时动作的 15 个换气点方向正确且只响一次`, async ({ page }) => {
    await page.goto(APP);
    const course = sample(2, true);
    const timeline = buildTimeline(course, { voiceDuration: new VoiceBank("female", 60).seconds });
    const first = timeline.events.find(e => e.state === "action")!.time;
    if (kind === "wav") {
      const srt = await save(page, course, "srt");
      expect(readFileSync(srt, "utf8")).toBe(buildSrt(timeline.events, timeline.totalDuration));
    }
    const files = [
      await save(page, course, kind),            // A 先领两次，关闭人声
      await save(page, sample(0, true), kind),   // B 全部用时间轴原有提示音
      await save(page, sample(0, false), kind),  // C 仅打点
    ];
    const rate = kind === "wav" ? 44100 : 48000;
    // 在独立空白页读取浏览器下载的 WAV 或 WebM（含 Opus），不读取渲染前的缓存。
    const readback = await page.context().newPage();
    await readback.setContent('<input type="file" multiple>');
    await readback.locator("input").setInputFiles(files);
    const { duration, tracks, beats } = await readback.evaluate(async ({ rate, first }) => {
      const ctx = new OfflineAudioContext(2, 1, rate);
      const files = Array.from(document.querySelector("input")!.files!);
      const audio = await Promise.all(files.map(async f => ctx.decodeAudioData(await f.arrayBuffer())));
      const [a, b, c] = audio.map(x => x.getChannelData(0));
      const beats = Array.from({ length: 30 }, (_, second) => {
        // 对齐动作开始，取每秒前 150ms。相减去掉同拍木鱼，保留换气音。
        const start = Math.round(rate * (first + second));
        let reference = 0, error = 0;
        let onset = -1, expectedOnset = -1;
        let x = 0, y = 0;
        for (let i = 0; i < rate * 0.15; i++) {
          const p = start + i;
          const signal = b[p] - c[p];
          if (onset < 0 && Math.abs(a[p] - c[p]) > 0.01) onset = i;
          if (expectedOnset < 0 && Math.abs(signal) > 0.01) expectedOnset = i;
          reference += signal ** 2;
          error += (a[p] - b[p]) ** 2;
          // 吸气在第二个分音有 880Hz；呼气是下降到 523Hz 的短音。
          const angle = 2 * Math.PI * 880 * i / rate;
          x += signal * Math.cos(angle);
          y += signal * Math.sin(angle);
        }
        return { second, reference, error, onset, expectedOnset, high: Math.hypot(x, y) / rate };
      });
      return { duration: audio[0].duration, tracks: audio.map(x => x.numberOfChannels), beats };
    }, { rate, first });
    await readback.close();
    expect(tracks).toEqual([2, 2, 2]);
    expect(Math.abs(duration - timeline.totalDuration)).toBeLessThan(kind === "wav" ? 2 / rate : 0.1);
    for (const beat of beats) {
      const { second, reference, error, onset, expectedOnset, high } = beat;
      if (second % 2) {
        expect(error, `第 ${second} 秒不加提示音`).toBeLessThan(0.001);
        continue;
      }
      expect(reference, `第 ${second} 秒对照不能只有打点`).toBeGreaterThan(0.01);
      expect(expectedOnset).toBeGreaterThanOrEqual(0);
      expect(onset).toBeGreaterThanOrEqual(0);
      expect(Math.abs(onset - expectedOnset) / rate).toBeLessThanOrEqual(1 / 60);
      expect(high > 0.00015, `第 ${second} 秒应${second % 4 ? "吸" : "呼"}`).toBe(second % 4 === 2);
      expect.soft(error / reference, `第 ${second} 秒漏声、重声或错拍`).toBeLessThan(0.04);
    }
  });
}
