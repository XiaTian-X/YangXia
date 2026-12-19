// 固定的声音对照，不读取当前课程、设备设置或自己的报数录音。
import { repBeats, type TimelineEvent } from "@yangxia/course-core";
import { createMasterChain, scheduleBreathRhythmPluck, scheduleCueSound, scheduleVoiceWaveform } from "./sounds.ts";
import { VoiceBank } from "./voice-bank.ts";
import { SAMPLE_RATE } from "./voice-synth.ts";

export type Scene = "rest" | "rep";
type PreviewCue = Pick<TimelineEvent, "time" | "voice" | "cueType" | "voiceOffset" | "voiceVolScale" | "breathPluck">;

const seconds = { rest: 18, rep: 24 };
const breathGain = 0.65;
const beats = repBeats({ start: "down", down: 2, up: 1 }, "a18");

// 取 90 秒休息的开头。两版每次换气都响提示音，精简版只在第一轮领读。
function restCue(time: number, sparse: boolean): PreviewCue {
  const direction = time > 0 && time % 2 === 0 ? (time % 4 === 2 ? "inhale" : "exhale") : null;
  let voice: string | null = null;
  if (time === 0) voice = "休息 90 秒";
  else if (direction && (!sparse || time <= 4)) voice = direction === "inhale" ? "深吸气" : "慢呼气";
  return {
    time, voice, cueType: "rest-tick", voiceOffset: -0.01, voiceVolScale: time === 0 ? 1 : breathGain,
    breathPluck: direction ? { direction, isRestPhase: true } : null,
  };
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

export function previewCues(scene: Scene, sparse: boolean): PreviewCue[] {
  const cue = scene === "rest" ? restCue : repCue;
  return Array.from({ length: seconds[scene] }, (_, time) => cue(time, sparse));
}

// 同一份内置波形供两版共用。只离线渲染，播放、暂停和切换由试听页管理。
let bank: VoiceBank | undefined;
export async function renderPreview(scene: Scene, sparse: boolean): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, seconds[scene] * SAMPLE_RATE, SAMPLE_RATE);
  const master = createMasterChain(ctx);
  bank ??= new VoiceBank("female", 60);
  for (const cue of previewCues(scene, sparse)) {
    scheduleCueSound(ctx, master, cue.time, cue.cueType, "woodblock", false, false);
    if (cue.breathPluck) {
      scheduleBreathRhythmPluck(ctx, master, cue.time + 0.015, cue.breathPluck.direction, breathGain, cue.breathPluck.isRestPhase);
    }
    if (cue.voice) {
      const wave = bank.phrase(cue.voice);
      if (!wave?.length) throw new Error("缺少试听口令");
      scheduleVoiceWaveform(ctx, master, Math.max(0.005, cue.time + cue.voiceOffset), wave, 0.92 * cue.voiceVolScale);
    }
  }
  return ctx.startRendering();
}
