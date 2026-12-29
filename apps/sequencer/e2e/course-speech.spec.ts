import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { buildSrt, type Course, settingsOf } from "@yangxia/course-core";
import { audibleTimeline } from "../src/audio/utterances.ts";
import { VoiceBank } from "../src/audio/voice-bank.ts";
import { APP, endLive, liveButton, loadCourse, openMore, openSettings, option, pressed, startLive } from "./ui.ts";

function sample(speech: "digits" | "separate", reps = 15): Course {
  const coaching = { speech, prefs: { breathLead: speech === "digits" ? 2 : "all" as const, breathAfter: "quiet" as const } };
  return {
    schema: "yangxia.course/1", id: "c_hearcounts", name: "按次声音", age: "a18",
    source: { product: "18-39岁-居家版", week: 1 }, coaching,
    presentation: { sequencer: { preCountdown: false, music: "none", voiceEngine: "embedded" } },
    blocks: [{ kind: "sets", items: [{
      exercise: "squat", name: "徒手深蹲", mode: "reps", sets: 1, reps, rest: 0,
      tempo: { start: "down", down: 2, up: 1 }, quote: ["合成样例"],
    }] }],
  };
}
const button = (p: Page, name: string) => p.getByRole("button", { name, exact: true });
const prefs = (p: Page) => p.evaluate(() => JSON.parse(localStorage.getItem("yangxia.sequencer.prefs.v1") ?? "{}"));

test("随课和本人选 2 分开；切换本课与旧读法、后台及退出试听都不改设置", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(APP);
  await loadCourse(page, sample("digits"), "按次声音");
  await expect(page.locator('[data-speech="digits"]')).toContainText("前两次");
  await openSettings(page);
  await expect(pressed(page, "breathLead")).toHaveAttribute("data-value","course");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await option(page, "countTiming", "on-rep").click();
  expect(await prefs(page)).toEqual({ countTiming:"on-rep" });
  await option(page, "breathLead", "2").click();
  expect(await prefs(page)).toEqual({ countTiming:"on-rep",breathLead:2 });
  await page.locator('[data-nav="today"]').click();
  await expect(page.locator('[data-speech="separate"]')).toContainText("从第 3 次");
  await openMore(page, "studio");
  await expect(button(page,"本课读法")).toHaveAttribute("aria-pressed","true");
  await expect(page.locator(".studio-cover b")).toHaveText("6"); // 前两次各吸呼，第三、第四次各一个数
  await button(page,"试听口令").click();
  await expect(page.locator(".studio-bars .heard").first()).toBeVisible();
  await button(page,"原读法").click();
  await expect(button(page,"试听口令")).toBeVisible();
  await button(page,"试听口令").click();
  await expect(button(page,"暂停口令")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(button(page,"试听口令")).toBeVisible();
  await button(page,"动作报数").click();
  await expect(page.getByText(/历史样例/)).toBeVisible();
  expect(await prefs(page)).toEqual({ countTiming:"on-rep",breathLead:2 });
  await openSettings(page);
  await option(page,"breathLead","course").click();
  expect(await prefs(page)).toEqual({ countTiming:"on-rep" });
  await loadCourse(page,sample("separate"),"按次声音");
  await expect(page.locator("[data-speech]")).toContainText("全程领呼吸");
  await expect(page.locator("[data-speech] summary")).toHaveCount(0);
  await openMore(page, "studio");
  await expect(page.locator(".studio-cover b")).toHaveText("8");
  await button(page, "原读法").click();
  await expect(page.locator(".studio")).toContainText("可能连读");
});

test("首声只领呼，暂停再继续不补报数字，原换向点仍有人声", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, sample("separate"), "按次声音");
  await page.evaluate(() => {
    const notes: { at: number; length: number }[] = [];
    const prototype = AudioBufferSourceNode.prototype, start = prototype.start;
    prototype.start = function(at = 0, ...args: number[]) {
      if (this.context instanceof AudioContext) notes.push({ at, length: this.buffer!.length });
      return start.call(this, at, ...args);
    };
    Object.assign(window, { notes });
  });
  const read = () => page.evaluate(() => (window as unknown as { notes: { at: number; length: number }[] }).notes);
  await startLive(page);
  await expect.poll(async () => (await read()).length, {intervals:[20]}).toBe(1);
  await liveButton(page, "[data-pause]").click();
  await liveButton(page, "[data-resume]").click();
  await expect.poll(async () => (await read()).length).toBeGreaterThanOrEqual(2);
  const [a, b] = await read();
  const bank = new VoiceBank("female", 60);
  expect(a.length).toBe(bank.token("吸").length);
  expect(b.length).toBe(bank.token("呼").length);
  expect(b.at - a.at).toBeCloseTo(2, 1);
  await endLive(page);
});

for (const kind of ["wav","webm"]) {
  test(kind + " 下载读回只领呼吸，不插数字或最后三次，字幕仍按动作原拍", async ({page}) => {
    const course=sample("separate",4);
    const timeline=audibleTimeline(course,settingsOf(course),new VoiceBank("female",60));
    const start=timeline.events[0].time;
    expect(timeline.events.filter(e => e.screenCount).map(e => e.screenCount)).toEqual([1, 2, 3, 4]);
    expect(timeline.events.some(e => e.voice2 || /\d|最后三次/.test(e.voice ?? ""))).toBe(false);
    expect(timeline.events[3]).toMatchObject({ voice: "吸", isLastThree: true });
    await page.goto(APP);
    await loadCourse(page,course,course.name);
    await openMore(page,"export");
    const save = async (format: string) => {
      const d = page.waitForEvent("download");
      await page.locator('[data-export="'+format+'"]').click();
      return (await d).path();
    };
    if (kind==="wav") expect(readFileSync(await save("srt"),"utf8")).toBe(buildSrt(timeline.events,timeline.totalDuration));
    const path=await save(kind);
    const reader=await page.context().newPage();
    await reader.setContent('<input type="file">');
    await reader.locator("input").setInputFiles(path);
    const result=await reader.evaluate(async at => {
      const data = await document.querySelector("input")!.files![0].arrayBuffer();
      const audio = await new OfflineAudioContext(2,1,44100).decodeAudioData(data);
      const x = audio.getChannelData(0);
      const energy = (offset:number) => {
        let out=0;
        for (let i=0;i<3900;i++) out += x[Math.floor((at+offset)*44100)+i]**2;
        return out/3900;
      };
      return { voiced:[.11,2.11,3.11,5.11,6.11,8.11,9.11].map(energy), gaps:[.5,1.11,1.5,2.6,3.5,4.11,4.5,6.5,7.11,7.5,10.11].map(energy), duration:audio.duration };
    },start);
    expect(Math.min(...result.voiced)).toBeGreaterThan(.001);
    expect(Math.max(...result.gaps)).toBeLessThan(.0001);
    expect(Math.abs(result.duration-timeline.totalDuration)).toBeLessThan(.1);
    await reader.close();
  });
}
