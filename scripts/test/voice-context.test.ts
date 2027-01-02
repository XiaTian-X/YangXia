import { describe, expect, it } from "vitest";
import { shortContexts } from "../voice-context.ts";
import android from "../../apps/android/app/src/main/assets/audio/audio_manifest.json" with { type: "json" };
import { buildPlayerPlan } from "../../packages/course-core/src/player.ts";
import type { Course } from "../../packages/course-core/src/types.ts";
import circuit from "../../contracts/fixtures/courses/ok-a18-home-w1-d-circuit.json" with { type: "json" };

const rate = 22050;
const firstBatch = ["1", "2", "3", "10", "10_short", "吸", "呼", "本组完成"].map(t => "tok:" + t);

// 只用公开清单上的帧数。词用不同的常量波，打点在首帧留记号，两个方向的记号相反。
function fake(proof = false) {
  const clips = new Map<string, Int16Array>();
  for (const [id, e] of Object.entries(android.entries)) {
    if (proof && e.category !== "cue" && !firstBatch.includes(id)) continue;
    const pcm = new Int16Array(e.lengthSamples);
    if (e.category === "cue") pcm[0] = id.endsWith("inhale") ? 500 : id.endsWith("exhale") ? -500 : 250;
    else pcm.fill(250 * (clips.size + 1));
    clips.set(id, pcm);
  }
  return clips;
}
function contexts(clips: Map<string, Int16Array>) {
  const all = shortContexts(clips);
  expect(all.every(x => /^context-[a-z0-9-]+$/.test(x.id))).toBe(true);
  expect(new Set(all.map(x => x.id)).size).toBe(all.length);
  expect(all.every(x => x.itemIds.length && x.itemIds.every(k => /^(tok|phrase):/.test(k) && clips.has(k)))).toBe(true);
  return new Map(all.map(x => [x.id.slice("context-".length), x]));
}

describe("安卓短口令的本机复听", () => {
  it("首批八词同拍对比前三次，领呼不念数字，第三次接原数，末拍保留组间完成", () => {
    const clips = fake(true), all = contexts(clips);
    expect(all.has("timed")).toBe(false);
    expect(all.has("alternate")).toBe(false);
    const gain = (t: string, volume = 92) => Math.round(clips.get("tok:" + t)![0] * volume / 250);
    const normal = all.get("digits")!, two = all.get("lead-two")!, full = all.get("training")!;
    expect(normal.text).toBe("一、二、三");
    expect(two.text).toBe("吸、呼、吸、呼、三");
    expect(full.text).toBe("吸、呼、吸、呼、吸、呼");
    for (const take of [normal, two, full]) expect(take.pcm.length).toBe(9 * rate);
    expect(two.itemIds).toEqual(["tok:吸", "tok:呼", "tok:3"]);
    for (let rep = 0; rep < 3; rep++) {
      const start = 3 * rate * rep;
      expect(normal.pcm[start]).toBe(70 + 130 + gain(String(rep + 1)));
      expect(normal.pcm[start + 2 * rate]).toBe(70 - 130);
      expect(full.pcm[start]).toBe(70 + gain("吸", 57));
      expect(full.pcm[start + 2 * rate]).toBe(70 + gain("呼", 57));
      expect(two.pcm[start]).toBe((rep < 2 ? full : normal).pcm[start]);
      expect(two.pcm[start + 2 * rate]).toBe((rep < 2 ? full : normal).pcm[start + 2 * rate]);
    }
    expect(all.get("training-end")!.text).toBe("吸、本组完成");
    expect(all.get("training-end")!.pcm[2 * rate]).toBe(70 - 130 + gain("本组完成"));
  });

  it("短十在 265 帧内淡接，十一至十三必听拼接；整词只在包内读法且不超窗时替代", () => {
    const clips = fake(true);
    clips.set("phrase:11", new Int16Array(1000).fill(250));
    clips.set("phrase:12", new Int16Array(4079 + 7001 - 265 + 1).fill(250));
    const all = contexts(clips);
    const splice = all.get("teens")!, pack = all.get("teens-pack")!;
    expect(splice.text).toBe("十一、十二、十三");
    expect(splice.itemIds).toEqual(["tok:10_short", "tok:1", "tok:2", "tok:3"]);
    const middle = (clips.get("tok:10_short")![0] + clips.get("tok:1")![0]) / 2;
    expect(splice.pcm[4079 - 265 + 132]).toBe(Math.round(middle * 92 / 250));
    expect(splice.pcm[4079 + 6434 - 265 - 1]).toBeGreaterThan(0);
    expect(splice.pcm[4079 + 6434 - 265]).toBe(0);
    expect(pack.text).toBe("十、十一、十二、十三");
    expect(pack.itemIds).toEqual(["tok:10", "phrase:11", "tok:10_short", "tok:2", "tok:3"]);
    expect(pack.pcm[3 * rate + 1]).toBe(92);
    expect(pack.pcm[6 * rate + 1]).toBe(splice.pcm[3 * rate + 1]);
  });

  it("只取原计划组末窗口，候选更短或有整词也不提前第二声，组末提示仍用原词元", () => {
    const clips = fake();
    clips.set("tok:10", new Int16Array(2000).fill(250));
    clips.set("phrase:15", new Int16Array(2000).fill(500));
    clips.set("phrase:本组完成", new Int16Array(1000).fill(150));
    const all = contexts(clips);
    const ten = all.get("ten")!, fifteen = all.get("fifteen-60")!;
    expect(ten.text).toBe("十、本组完成");
    expect(ten.itemIds).toEqual(["tok:10", "tok:本组完成"]);
    expect(fifteen.itemIds).toEqual(["phrase:15", "tok:本组完成"]);
    for (const [e, at] of [[ten, 11074], [fifteen, 15117]] as const) {
      expect(e.pcm.length).toBe(Math.round(rate * 1.95));
      expect(e.pcm[at - 1]).toBe(0);
      expect(e.pcm[at]).toBe(Math.round(clips.get("tok:本组完成")![0] * 92 / 250));
    }
    clips.set("tok:10", new Int16Array(12000).fill(250));
    expect(contexts(clips).has("ten")).toBe(false);
  });

  it("无原方向音、缺词、空词或全静音时整段略过，不用整词顶替缺件，不影响独立可听段", () => {
    expect(shortContexts(new Map())).toEqual([]);
    const clips = fake(true);
    clips.delete("tok:1");
    clips.set("phrase:11", new Int16Array(1000).fill(250));
    clips.set("tok:2", new Int16Array());
    clips.set("tok:3", new Int16Array(1000));
    expect([...contexts(clips).keys()]).toEqual(["training", "ten", "training-end"]);
    clips.delete("breath_action_exhale");
    expect([...contexts(clips).keys()]).toEqual(["training"]);
    clips.delete("cue_rep");
    expect(shortContexts(clips)).toEqual([]);
  });

  it("末五秒不丢数、不合读；交替收回只报总数，整课最后不宣告全部完成", () => {
    const clips = fake(), all = contexts(clips);
    const timed = all.get("timed")!;
    expect(timed.pcm.length).toBe(5 * rate);
    expect(timed.text).toBe("五、四、三、二、一");
    for (let i = 0; i < 5; i++) {
      const at = i * rate;
      expect(timed.pcm[at] - timed.pcm[at + 1]).toBe([70, 200, 70, -60, 70][i]);
    }
    expect(all.get("alternate")!.text).toBe("一、二、三、四");
    expect(all.get("alternate-end")!.text).toBe("二十四、本组完成");
    expect(all.get("alternate-final")!.text).toBe("二十四");
    expect(all.get("last-three")!.text).toBe("十三、十四、十五、本组完成");
    expect(all.get("rest")!.text).toBe("休息九十秒、深吸气、慢呼气");
    expect(all.get("next-1")!.text).toBe("准备下一组、三、二、一、开始");
    expect(all.get("next-2")!.text).toBe("准备下一项、三、二、一、开始");
  });

  it("快慢拍改准备倒数间隔与人声播放率，组末时钟不改，逐个核对 40–110 BPM 的双声窗口", () => {
    const clips = fake(), all = contexts(clips);
    expect(all.get("prep-40")!.pcm.length).toBe(Math.round(rate * 7.55));
    expect(all.get("prep-110")!.pcm.length).toBe(Math.round(rate * 6.29));
    for (let bpm = 40; bpm <= 110; bpm++) {
      const { timeline: { events } } = buildPlayerPlan({ ...circuit as Course, coaching: { speech: "digits" } }, {},
        { countTiming: "on-rep", bpm });
      const playbackRate = Math.round(rate / Math.max(.78, Math.min(1, 76 / bpm)));
      const double = events.filter(e => e.voice2 && e.phaseGroup.endsWith("-set-1"));
      expect(double.map(e => e.voice)).toEqual(["15", "10", "12", "20"]);
      if (bpm === 60) expect(double.map(e => Math.round(e.voice2!.delay * rate))).toEqual([15117, 11074, 15225, 17810]);
      for (const e of double) {
        const n = e.voiceTokens!.reduce((sum, t) => sum + clips.get("tok:" + t)!.length - (sum ? 265 : 0), 0);
        const delay = Math.round(e.voice2!.delay * playbackRate);
        expect(delay).toBeGreaterThan(n);
        const window = events[events.indexOf(e) + 1].time - e.time;
        expect(window).toBeCloseTo(1.95, 8);
        expect(delay + clips.get("tok:本组完成")!.length).toBeLessThan(Math.round(playbackRate * window));
        const sample = all.get("fifteen-" + bpm);
        if (!sample || e.voice !== "15") continue;
        const at = Math.round(delay * rate / playbackRate);
        expect(sample.pcm.length).toBe(Math.round(rate * 1.95));
        expect(sample.pcm[at - 1]).toBe(0);
        expect(sample.pcm[at]).toBeGreaterThan(0);
      }
    }
    for (const bpm of [60, 76, 88, 110]) expect(all.has("fifteen-" + bpm)).toBe(true);
  });

  it("输入只读，顺序不影响复现，输出不共享；同拍三声满幅不溢出", () => {
    const clips = fake(true);
    for (const pcm of clips.values()) pcm.fill(32767);
    const a = contexts(clips), b = contexts(new Map([...clips].reverse()));
    expect([...a.keys()]).toEqual([...b.keys()]);
    for (const [id, { pcm }] of a) {
      expect(pcm.every((n, i) => n >= 0 && n === b.get(id)!.pcm[i])).toBe(true);
    }
    a.get("digits")!.pcm[0] = 0;
    expect(b.get("digits")!.pcm[0]).toBeGreaterThan(0);
    expect([...clips.values()].every(pcm => pcm.every(v => v === 32767))).toBe(true);
  });
});
