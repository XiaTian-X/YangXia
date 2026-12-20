// 固定的声音对照，不读取当前课程、设备设置或自己的报数录音。
import { repBeats, type TimelineEvent } from "@yangxia/course-core";
import { createMasterChain, scheduleBreathRhythmPluck, scheduleCueSound, scheduleVoiceWaveform } from "./sounds.ts";
import { VoiceBank } from "./voice-bank.ts";
import { SAMPLE_RATE } from "./voice-synth.ts";

export type Scene = "rest" | "rep";
export type RestPreview = 18 | 60 | 90;
type PreviewCue = Pick<TimelineEvent, "time" | "voice" | "cueType" | "voiceOffset" | "voiceVolScale" | "breathPluck">;

const breathGain = 0.65;
const beats = repBeats({ start: "down", down: 2, up: 1 }, "a18");

// 普通样课 E04、E08 的末三拍各 1.08 秒。“开始”后还有两段起拍准备。
const countdownTime = (rest: number, step: number) => ((rest - 3) * 100 + step * 108) / 100;
const afterGo = 0.75;
const beforeAction = 0.85;

function restCues(length: RestPreview, sparse: boolean): PreviewCue[] {
  const rest = length === 18 ? 90 : length;
  const cues: PreviewCue[] = [];
  // 这两段样课最后一次领呼吸都在剩 8 秒。剩 6 秒只有准备口令。
  for (let time = 0; time < Math.min(length, rest - 3); time++) {
    const main = time === 0 ? `休息 ${rest} 秒` : time === rest - 6 ? "准备下一项" : null;
    const direction = time > 0 && time < rest - 6 && time % 2 === 0 ? (time % 4 === 2 ? "inhale" : "exhale") : null;
    const lead = direction && (!sparse || time <= 4);
    cues.push({
      time, voice: main ?? (lead ? direction === "inhale" ? "深吸气" : "慢呼气" : null),
      cueType: "rest-tick", voiceOffset: -0.01, voiceVolScale: main ? 1 : breathGain,
      breathPluck: direction ? { direction, isRestPhase: true } : null,
    });
  }
  if (length === 18) return cues;
  for (let step = 0; step < 3; step++) {
    cues.push({ time: countdownTime(rest, step), voice: String(3 - step), cueType: "count-321",
      voiceOffset: -0.01, voiceVolScale: 1, breathPluck: null });
  }
  const go = countdownTime(rest, 3);
  cues.push({ time: go, voice: "开始", cueType: "count-go", voiceOffset: 0, voiceVolScale: 1, breathPluck: null });
  cues.push({ time: go + afterGo, voice: null, cueType: "none", voiceOffset: 0, voiceVolScale: 1, breathPluck: null });
  return cues;
}

// 取 15 次徒手深蹲的前 8 次。第 8 次是原组的中点，片段到头不报完成。
function repCue(time: number, sparse: boolean): PreviewCue {
  const index = time % beats.length;
  const beat = beats[index];
  const n = Math.floor(time / beats.length) + 1;
  let voice: string | null = null;
  if (index === 0) {
    if (n <= 2) voice = `${n}，吸`;
    else if (!sparse || n === 8) voice = String(n);
  } else if (n <= 2 && beat.breath === "exhale") voice = "呼";
  return {
    time, voice, cueType: beat.type, voiceOffset: -0.015, voiceVolScale: index === 0 ? 1 : breathGain * 0.95,
    breathPluck: n > 2 && beat.breath !== "none" ? { direction: beat.breath, isRestPhase: false } : null,
  };
}

export function previewCues(scene: Scene, sparse: boolean, rest: RestPreview = 18): PreviewCue[] {
  return scene === "rest" ? restCues(rest, sparse) : Array.from({ length: 24 }, (_, time) => repCue(time, sparse));
}

// 同一份内置波形供两版共用。只离线渲染，播放、暂停和切换由试听页管理。
let bank: VoiceBank | undefined;
const sampleBank = () => bank ??= new VoiceBank("female", 60);

export function previewDuration(scene: Scene, rest: RestPreview = 18): number {
  if (scene === "rep") return 24;
  if (rest === 18) return 18;
  // 播到下一动作首拍前。若以后“开始”波形更长，试听仍要听全，不改正式课时钟。
  const tail = Math.max(afterGo + beforeAction, sampleBank().seconds("开始") + 0.12);
  return countdownTime(rest, 3) + tail;
}

export async function renderPreview(scene: Scene, sparse: boolean, rest: RestPreview = 18): Promise<AudioBuffer> {
  const frames = Math.round(previewDuration(scene, rest) * SAMPLE_RATE);
  const ctx = new OfflineAudioContext(2, frames, SAMPLE_RATE);
  const master = createMasterChain(ctx);
  const voice = sampleBank();
  for (const cue of previewCues(scene, sparse, rest)) {
    scheduleCueSound(ctx, master, cue.time, cue.cueType, "woodblock", false, false);
    if (cue.breathPluck) {
      scheduleBreathRhythmPluck(ctx, master, cue.time + 0.015, cue.breathPluck.direction, breathGain, cue.breathPluck.isRestPhase);
    }
    if (cue.voice) {
      const wave = voice.phrase(cue.voice);
      if (!wave?.length) throw new Error("缺少试听口令");
      scheduleVoiceWaveform(ctx, master, Math.max(0.005, cue.time + cue.voiceOffset), wave, 0.92 * cue.voiceVolScale);
    }
  }
  return ctx.startRendering();
}
