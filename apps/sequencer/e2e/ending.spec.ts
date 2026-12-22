import { expect, test, type Page } from "@playwright/test";
import type { Course } from "@yangxia/course-core";
import { readFileSync } from "node:fs";
import { APP, loadCourse, openMore } from "./ui.ts";

// 两次深蹲导出只有报数时机不同，方便在实际音轨里相减消除同拍打点。
type Mode = "on-up" | "on-rep" | "timed";
function sample(mode: Mode): Course {
  return {
    schema: "yangxia.course/1", id: "c_ending01", name: "收尾样例 " + mode, age: "a18",
    source: { product: "18-39岁-居家版", week: 1 },
    coaching: { part: { n: 1, of: 2 }, prefs: {
      breathLead: 0, breathAfter: "quiet", countTiming: mode === "on-rep" ? "on-rep" : "on-up",
    } },
    presentation: { sequencer: { voiceEngine: "embedded", preCountdown: false, music: "none" } },
    blocks: [{ kind: "sets", items: [mode === "timed"
      ? { exercise: "plank", name: "平板支撑", mode: "timed", sets: 1, duration: 5, rest: 0, quote: ["样例"] }
      : { exercise: "squat", name: "徒手深蹲", mode: "reps", sets: 1, reps: 1, rest: 0,
        tempo: { start: "down", down: 2, up: 1 }, quote: ["样例"] },
    ] }],
  };
}

async function save(page: Page, kind: string) {
  const download = page.waitForEvent("download", { timeout: 90_000 });
  await page.locator(`[data-export="${kind}"]`).click();
  return (await download).path();
}

test("第一部分末拍保留结束音和应报的数字，音视频、字幕和导出说明不宣告整课完成", async ({ page }) => {
  await page.goto(APP);
  // 核对每次离线渲染实际排入的人声及视频绘字，再从导出的文件独立核对音轨。
  await page.evaluate(() => {
    const words = new Set<string>();
    const phrases: number[] = [];
    Object.assign(window, { words, phrases });
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.context instanceof OfflineAudioContext && this.buffer) phrases.push(args[0] ?? 0);
      start.apply(this, args);
    };
    const proto = OffscreenCanvasRenderingContext2D.prototype;
    proto.fillText = new Proxy(proto.fillText, {
      apply(fn, ctx, args) { words.add(args[0]); return Reflect.apply(fn, ctx, args); },
    });
  });

  const files = { wav: [] as string[], webm: [] as string[] };
  for (const mode of ["on-up", "on-rep", "timed"] as const) {
    const course = sample(mode);
    await loadCourse(page, course, course.name);
    await openMore(page, "export");
    const scope = page.locator("[data-media-scope]");
    await expect(scope).toBeVisible();
    await expect(scope).not.toContainText("全部完成");
    const srt = readFileSync(await save(page, "srt"), "utf8");
    const last = srt.trim().split(/\r?\n\r?\n/).at(-1)!;
    expect(srt).not.toMatch(/全部完成|本组完成/);
    expect(last).toContain(mode === "timed" ? "00:00:05,080 --> 00:00:08,010" : "00:00:02,080 --> 00:00:05,110");
    expect(last).toMatch(mode === "timed" ? /平板支撑.*计时结束.*5\s*秒/ : /徒手深蹲.*1\s*\/\s*1\s*次/);
    files.wav.push(await save(page, "wav"));
    files.webm.push(await save(page, "webm"));
    const { text, voices } = await page.evaluate(() => {
      const { words, phrases } = window as unknown as { words: Set<string>; phrases: number[] };
      const result = Array.from(words).join("\n");
      words.clear();
      return { text: result, voices: phrases.splice(0).map(t => Math.round(1000 * t)) };
    });
    // WAV 和 WebM 各渲染一次。每次只报“一”或原倒数，不在归零时另说一句。
    const times = mode === "timed" ? [70, 1070, 2070, 3070, 4070] : [mode === "on-up" ? 65 : 2065];
    expect(voices).toEqual([...times, ...times]);
    expect(text).not.toMatch(/全部完成|本组完成|完成一次|次完成/);
    expect(text).toMatch(mode === "timed" ? /计时结束/ : /1\s*\/\s*1/);
  }

  const readback = await page.context().newPage();
  await readback.setContent('<input type="file" multiple>');
  for (const kind of ["wav", "webm"] as const) {
    const rate = kind === "wav" ? 44100 : 48000;
    await readback.locator("input").setInputFiles(files[kind]);
    const { tracks, correlation, power } = await readback.evaluate(async rate => {
      const ctx = new OfflineAudioContext(2, 1, rate);
      const files = Array.from(document.querySelector("input")!.files!);
      const audio = await Promise.all(files.map(async f => ctx.decodeAudioData(await f.arrayBuffer())));
      const tracks = audio.map((buffer, i) => {
        const pcm = buffer.getChannelData(0);
        const at = Math.round(rate * (i === 2 ? 5.08 : 2.08));
        // 原结束和弦最后一个音在 +220ms 进入。随后应留白，旧完成宣告会延续到留白区。
        let x = 0, y = 0, tail = 0;
        for (let j = Math.round(0.24 * rate); j < Math.round(0.32 * rate); j++) {
          const angle = 2 * Math.PI * 2093 * j / rate;
          x += pcm[at + j] * Math.cos(angle);
          y += pcm[at + j] * Math.sin(angle);
        }
        for (let j = at + Math.round(0.7 * rate); j < pcm.length; j++) tail += pcm[j] ** 2;
        return { duration: buffer.duration, chord: Math.hypot(x, y) / (0.08 * rate), tail: tail / rate };
      });
      // “一”应从首拍移到末拍。先消去各自底音，再比对同一个数字的波形和能量。
      const [up, rep] = audio.map(b => b.getChannelData(0));
      let a = 0, b = 0, ab = 0;
      for (let j = Math.round(0.08 * rate); j < Math.round(0.33 * rate); j++) {
        const first = up[j] - rep[j];
        const last = rep[j + 2 * rate] - up[j + 2 * rate];
        a += first * first;
        b += last * last;
        ab += first * last;
      }
      return { tracks, correlation: ab / Math.sqrt(a * b), power: Math.min(a, b) / rate };
    }, rate);
    expect(power, kind + " 末次数字未消失").toBeGreaterThan(0.0001);
    expect(correlation, kind + " 两处数字一致").toBeGreaterThan(0.7);
    for (const [i, track] of tracks.entries()) {
      const label = kind + [" 开始时报数", " 做完时报数", " 计时归零"][i];
      expect(Math.abs(track.duration - (i === 2 ? 8.13 : 5.23)), label).toBeLessThan(kind === "wav" ? 2 / rate : 0.1);
      expect(track.chord, label + " 结束和弦").toBeGreaterThan(0.01);
      expect(track.tail, label + " 结束后无口令").toBeLessThan(0.00001);
    }
  }
  await readback.close();
});
