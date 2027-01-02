// 本机复听只截合成样课的连续时间轴。没有本包的完整发声与原提示音就不出该片段。
import circuit from "../contracts/fixtures/courses/ok-a18-home-w1-d-circuit.json" with { type: "json" };
import home from "../contracts/fixtures/courses/ok-a18-home-w1-a.json" with { type: "json" };
import alternating from "../contracts/fixtures/courses/alternating.json" with { type: "json" };
import { buildPlayerPlan, type PlayerPlanResult, type PlayerTimelineEvent } from "../packages/course-core/src/player.ts";
import type { Course, PlaybackSettings } from "../packages/course-core/src/types.ts";

const RATE = 22050;
const playbackRate = (bpm: number) => Math.round(RATE / Math.max(.78, Math.min(1, 76 / bpm)));
type Clips = ReadonlyMap<string, Int16Array>;
type Context = { id: string; label: string; text: string; itemIds: string[]; pcm: Int16Array };

// 与 Android OfflineAudioMixer 同一 12 ms 余弦交叉淡化。每次拼接后先取整。
export function joinVoicePcm(a: Int16Array, b: Int16Array): Int16Array {
  const n = Math.min(Math.round(.012 * RATE), Math.floor(Math.min(a.length, b.length) / 2));
  const out = new Int16Array(a.length + b.length - n);
  out.set(a);
  for (let i = 0; i < n; i++) {
    const k = a.length - n + i;
    const fade = .5 * (1 + Math.cos(Math.PI * (i + .5) / n));
    out[k] = Math.round(a[k] * fade + b[i] * (1 - fade));
  }
  out.set(b.subarray(n), a.length);
  return out;
}

function spoken(clips: Clips, tokens: string[] | null, text?: string) {
  if (!tokens?.length) return;
  const ids = tokens.map(t => "tok:" + t);
  const parts: Int16Array[] = [];
  for (const id of ids) {
    const part = clips.get(id);
    if (!part?.some(Boolean)) return;
    parts.push(part);
  }
  const pcm = parts.reduce(joinVoicePcm);
  // OfflinePhrase.prepare 先要求组成词齐备。只有未超出拼接长度的整句可替代。
  const whole = text && clips.get("phrase:" + text);
  if (whole && whole.length <= pcm.length && whole.some(Boolean)) return { pcm: whole, ids: ["phrase:" + text] };
  return { pcm, ids };
}

function cue(e: PlayerTimelineEvent) {
  switch (e.cueType) {
    case "intro-cue": case "side-switch": return "cue_intro";
    case "count-321": return "cue_count_321";
    case "count-go": return "cue_count_go";
    case "rep": return e.isSetFinalRep ? "cue_rep_final" : e.isLastThree ? "cue_rep_last3" : "cue_rep";
    case "up": return "cue_up_" + (e.style === "woodblock" ? "bell" : e.style);
    case "sub": return "cue_sub";
    case "hold": return "cue_hold";
    case "rest-tick": return "cue_rest_tick";
    case "none": return;
  }
}

// 同一固定混音余量，保留安卓打点 70%、方向音和人声的相对音量。只对高拍速人声按
// 原播放采样率换算桌面试听波形，不变更动作时钟，不模拟设备扬声器、系统音量或延迟。
function mix(out: Int16Array, start: number, pcm: Int16Array, volume: number, rate = RATE) {
  const size = Math.round(pcm.length * RATE / rate);
  if (!size || start + size > out.length) return false;
  for (let i = 0; i < size; i++) {
    const x = i * rate / RATE;
    const j = Math.floor(x);
    const value = pcm[j] + ((pcm[j + 1] ?? pcm[j]) - pcm[j]) * (x - j);
    out[start + i] += Math.round(value * volume / 250);
  }
  return true;
}

function words(tokens: string[]) {
  return tokens.map(t => t === "10_short" || t === "10" ? "十" : /^\d$/.test(t) ? "零一二三四五六七八九"[+t] : t).join("");
}

function excerpt(
  clips: Clips, plan: PlayerPlanResult, select: (e: PlayerTimelineEvent) => boolean, tokensOnly: boolean,
) {
  const { events } = plan.timeline;
  const start = events.findIndex(select);
  if (start === -1) return;
  let end = start + 1;
  while (end < events.length && select(events[end])) end++;
  // 先消除从数百秒时间轴相减带来的浮点误差，再把半帧向上取整。
  const at = (time: number) => Math.round((time - events[start].time) * RATE + 1e-7);
  const pcm = new Int16Array(at(events[end]?.time ?? plan.timeline.totalDuration));
  const { breathVolume, voiceVolume, bpm } = plan.effectiveSettings;
  const rate = playbackRate(bpm);
  const used = new Set<string>();
  const text: string[] = [];
  for (let i = start; i < end; i++) {
    const e = events[i];
    // WorkoutSound 以事件时间同时启动打点、方向音与离线人声，不使用编排器的 voiceOffset。
    const offset = at(e.time);
    const play = (key: string, volume: number) => {
      const part = clips.get(key);
      return part?.some(Boolean) && mix(pcm, offset, part, volume);
    };
    const tick = cue(e);
    if (tick && !play(tick, 70)) return;
    const p = e.breathPluck;
    if (p && !play(`breath_${p.isRestPhase ? "rest" : "action"}_${p.direction}`, breathVolume)) return;
    if (!e.voice) continue;
    const first = spoken(clips, e.voiceTokens, tokensOnly ? undefined : e.voice);
    if (!first || !mix(pcm, offset, first.pcm, Math.round(voiceVolume * e.voiceVolScale), rate)) return;
    first.ids.forEach(id => used.add(id));
    text.push(words(e.voiceTokens!));
    if (e.voice2) {
      // 双声在实际播放率下核整帧，第二声只用“本组完成”词元，不用可选整句。
      const second = spoken(clips, e.voice2.tokens);
      const delay = Math.round(e.voice2.delay * rate);
      const window = (events[i + 1]?.time ?? plan.timeline.totalDuration) - e.time;
      if (!second || first.pcm.length >= delay || delay + second.pcm.length >= Math.round(window * rate) ||
          !mix(pcm, offset + Math.round(delay * RATE / rate), second.pcm, voiceVolume, rate)) return;
      second.ids.forEach(id => used.add(id));
      text.push(words(e.voice2.tokens));
    }
  }
  if (used.size) return { pcm, itemIds: [...used], text: text.join("、") };
}

function sample(prefs: Partial<PlaybackSettings> = {}, base = home as Course, training = false) {
  const coaching: Course["coaching"] = training
    ? { speech: "separate", training: true, prefs: { breathLead: "all", breathAfter: "pluck" } }
    : { speech: "digits" };
  return buildPlayerPlan({ ...base, coaching }, {}, { music: "none", voiceEngine: "embedded", ...prefs });
}

/** 输入及输出均为 22,050 Hz 单声道。itemIds 仅含实际听到的人声原键，供局部返工。 */
export function shortContexts(clips: Clips): Context[] {
  const result: Context[] = [];
  const add = (id: string, label: string, plan: PlayerPlanResult, select: (e: PlayerTimelineEvent) => boolean, tokensOnly = false) => {
    const cut = excerpt(clips, plan, select, tokensOnly);
    if (cut) result.push({ id: "context-" + id, label, ...cut });
  };
  const normal = sample(), trained = sample({}, home as Course, true);
  const after = sample({ countTiming: "on-rep" });
  const reps = (from: number, to: number) => (e: PlayerTimelineEvent) =>
    e.phaseGroup === "ex-0-set-1" && !!e.view.rep && e.view.rep.n >= from && e.view.rep.n <= to;
  add("digits", "普通 · 数字和方向音", normal, reps(1, 3));
  add("lead-two", "领前两次 · 第三次报三", sample({ breathLead: 2 }), reps(1, 3));
  add("training", "全程领呼 · 前三次", trained, reps(1, 3));
  add("teens", "短十拼接 · 十一至十三", normal, reps(11, 13), true);
  add("teens-pack", "包内读法 · 对比十和十一至十三", normal, reps(10, 13));
  const ending = (item: number) => (e: PlayerTimelineEvent) =>
    e.phaseGroup === `ex-${item}-set-1` && e.isSetFinalRep && e.cueType === "rep";
  add("ten", "做完时报 · 十与组末提示", after, ending(1));
  add("training-end", "全程领呼 · 组末保留完成词", trained, reps(15, 15));

  add("timed", "计时末五秒 · 换气听方向音", trained,
    e => e.phaseGroup === "ex-3-set-1" && !!e.view.secLeft && e.view.secLeft <= 5);
  add("alternate", "交替 · 只报总数，不念左右", sample({}, alternating as Course), reps(1, 4));
  const alternate = sample({ countTiming: "on-rep" }, alternating as Course);
  add("alternate-end", "交替 · 收回后报总数和组末提示", alternate, ending(0));
  add("alternate-final", "交替 · 最后收回只报总数", alternate,
    e => e.phaseGroup === "ex-0-set-2" && e.view.done);
  add("last-three", "末三次 · 逐个数字和组末提示", normal, reps(13, 15));
  add("rest", "组间休息 · 深吸气与慢呼气", normal,
    e => e.phaseGroup === "ex-0-rest-1" && e.view.restTotal !== null &&
      e.view.secLeft !== null && e.view.restTotal - e.view.secLeft < 6);
  for (const [group, label] of [[1, "下一组"], [2, "下一项"]] as const) {
    add("next-" + group, "休息末段 · 准备" + label, normal,
      e => e.phaseGroup === `ex-0-rest-${group}` && (e.view.secLeft ?? 0) <= 6);
  }
  for (const bpm of [40, 110]) {
    add("prep-" + bpm, `准备倒数 · ${bpm} BPM`, sample({ bpm }), e => e.phaseGroup === "ex-0-prep");
  }
  add("fifteen-60", "十五与组末提示 · 60 BPM", after, ending(0));
  for (const bpm of [76, 88, 110]) {
    add("fifteen-" + bpm, `十五与组末提示 · ${bpm} BPM`, sample({ bpm, countTiming: "on-rep" }), ending(0));
  }
  return result;
}

// 组末数字与“本组完成”在同一音轨中。完整词和退回拼读的分支均需有空间，撤句后按实收数量计。
export function checkClosingWindows(clips: Clips) {
  let checks = 0, minGapMs = Infinity, minTailMs = Infinity;
  for (let bpm = 40; bpm <= 110; bpm++) {
    const { timeline: { events } } = sample({ countTiming: "on-rep", bpm }, circuit as Course);
    const rate = playbackRate(bpm);
    const endings: string[] = [];
    for (const [i, e] of events.entries()) {
      if (!e.voice2 || !e.phaseGroup.endsWith("-set-1")) continue;
      const first = spoken(clips, e.voiceTokens), second = spoken(clips, e.voice2.tokens);
      const whole = clips.get("phrase:" + e.voice);
      if (!first || !second || !e.voice || e.voice2.text !== "本组完成" || !events[i + 1]) {
        throw Error("组末数字或完成词不完整。");
      }
      endings.push(e.voice);
      const delay = Math.round(e.voice2.delay * rate);
      const tail = Math.round((events[i + 1].time - e.time) * rate) - delay - second.pcm.length;
      for (const pcm of whole ? [first.pcm, whole] : [first.pcm]) {
        const gap = delay - pcm.length;
        if (gap <= 0 || tail <= 0 || pcm.length > first.pcm.length) {
          throw Error(bpm + " BPM 下“" + e.voice + "”与组末提示不适配。");
        }
        minGapMs = Math.min(minGapMs, gap * 1000 / rate);
        minTailMs = Math.min(minTailMs, tail * 1000 / rate);
        checks++;
      }
    }
    if (endings.join(",") !== "15,10,12,20") throw Error("组末核听样例变化，请先核对原时序。");
  }
  return { checks, minGapMs, minTailMs };
}
