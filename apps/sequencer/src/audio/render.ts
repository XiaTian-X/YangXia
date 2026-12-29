// 离线渲染整套课程的音频（WAV 和 WebM 视频共用同一份），以及背景音乐和压低。
// 照原版 renderCourseOfflineBuffer / scheduleOfflineFullBgm 移植；不读页面，只吃时间轴和设置。
import { duckWindows, type PlaybackSettings, type Timeline, type TimelineEvent } from "@yangxia/course-core";
import {
  createMasterChain, scheduleBreathRhythmPluck, scheduleCueSound, scheduleSingleBeatGroove, scheduleVoiceWaveform,
} from "./sounds.ts";
import { eventWaveform, type Speech } from "./utterances.ts";
export { eventWaveform } from "./utterances.ts";
import type { VoiceBank } from "./voice-bank.ts";
import { SAMPLE_RATE } from "./voice-synth.ts";

interface BreathInput {
  settings: PlaybackSettings;
  timedPluckOnly: boolean;
}

export interface RenderInput extends BreathInput {
  timeline: Timeline;
  bank: VoiceBank;
  speech?: Speech;
  /** 导入的背景音乐（已重采样到 44.1kHz）；没有时"导入音乐"模式退回鼓点。 */
  music?: AudioBuffer | null;
}

export function effectiveMusic(settings: PlaybackSettings, music?: AudioBuffer | null): PlaybackSettings["music"] {
  return settings.music === "file" && !music ? "groove" : settings.music;
}

/** 背景鼓点或导入音乐，带开头淡入、结尾淡出和打点 / 说话时的压低。 */
export function scheduleMusic(ctx: BaseAudioContext, dest: AudioNode, start: number, input: RenderInput): void {
  const { timeline, settings, bank, music } = input;
  const mode = effectiveMusic(settings, music);
  if (mode === "none") return;
  const { events, totalDuration } = timeline;
  const kickBus = ctx.createGain();
  const kickDuck = ctx.createGain();
  const duckable = ctx.createGain();
  const duck = ctx.createGain();
  const fade = ctx.createGain();
  const trim = ctx.createGain();
  kickBus.connect(kickDuck);
  kickDuck.connect(fade);
  duckable.connect(duck);
  duck.connect(fade);
  fade.connect(trim);
  trim.connect(dest);
  trim.gain.setValueAtTime(settings.musicVolume / 100, start);
  fade.gain.setValueAtTime(0.0001, start);
  fade.gain.linearRampToValueAtTime(1.0, start + 0.1);
  const fadeOutStart = start + Math.max(0.3, totalDuration - 0.55);
  fade.gain.setValueAtTime(1.0, fadeOutStart);
  fade.gain.linearRampToValueAtTime(0.0001, start + totalDuration);
  duck.gain.setValueAtTime(1.0, start);
  kickDuck.gain.setValueAtTime(1.0, start);

  // 仅供伴奏压低，组末完成词没有自己的打点、计数或动作。使用实际将播出的片段长度。
  const durations = new Map<string, number>();
  const duckEvents = input.speech ? events.flatMap((ev, i) => {
    if (ev.state !== "action" || !ev.voice || i === events.length - 1) return [ev];
    const part = (second: boolean): TimelineEvent => {
      const id = `@${i}.${Number(second)}`;
      durations.set(id, (eventWaveform(input, ev, second)?.length ?? 0) / SAMPLE_RATE);
      return { ...ev, time: ev.time + (second ? ev.voice2!.delay : 0), voice: id };
    };
    return ev.voice2 ? [part(false), part(true)] : [part(false)];
  }) : events;
  for (const w of duckWindows(duckEvents, { depth: settings.duckDepth / 100, includeSub: settings.duckSubBeats, voice: settings.voiceBake,
    voiceDuration: text => durations.get(text) ?? bank.seconds(text) })) {
    const t = start + w.start;
    const pre = Math.max(start + 0.01, t - 0.005);
    const ducked = Math.max(0.02, 1.0 - w.depth);
    const kickDucked = Math.max(0.76, 1.0 - w.depth * 0.2);
    for (const [node, ratio] of [[duck, ducked], [kickDuck, kickDucked]] as const) {
      node.gain.setValueAtTime(1.0, pre);
      node.gain.linearRampToValueAtTime(ratio, t + 0.012);
      node.gain.setValueAtTime(ratio, start + w.holdEnd);
      node.gain.linearRampToValueAtTime(1.0, start + w.releaseEnd);
    }
  }

  if (mode === "file" && music) {
    const src = ctx.createBufferSource();
    src.buffer = cloneBuffer(ctx, music);
    src.loop = true;
    src.connect(duckable);
    src.start(start);
    src.stop(start + totalDuration);
  } else {
    let actionIdx = 0;
    for (const ev of events) {
      scheduleSingleBeatGroove(ctx, kickBus, duckable, start + ev.time, ev, ev.beatDur || 60 / settings.bpm, mode, actionIdx);
      if (ev.state === "action") actionIdx++;
    }
  }
}

export function cloneBuffer(ctx: BaseAudioContext, buf: AudioBuffer): AudioBuffer {
  const out = ctx.createBuffer(buf.numberOfChannels, buf.length, buf.sampleRate);
  for (let ch = 0; ch < buf.numberOfChannels; ch++) out.getChannelData(ch).set(buf.getChannelData(ch));
  return out;
}

/** 全局下限和培训呼吸已由核心库处理。仅计时下限的领呼拍可能只有人声，关报数后按原方向补响。 */
export function effectivePluck(ev: TimelineEvent, input: BreathInput): TimelineEvent["breathPluck"] {
  if (ev.breathPluck) return ev.breathPluck;
  // 不能用 opts.voice 判断开关，实时系统朗读时内置人声也会关闭。
  if (!input.timedPluckOnly || input.settings.voiceBake !== false ||
      ev.state !== "action" || !ev.isTimedMode || ev.view.done || !ev.view.lead) return null;
  const direction = ev.view.breath;
  return direction === "inhale" || direction === "exhale" ? { direction, isRestPhase: false } : null;
}

/** 提醒按实际调度核对，普通打点不算换气提示。方向缺失时保留提醒，不从显示文字猜。 */
export function missingBreathCue(ev: TimelineEvent, input: BreathInput, floor: boolean): boolean {
  const practice = ev.state === "breathing" && !!ev.view.practice && ev.isCountJumpBeat;
  if (!practice && !floor && !(ev.isTimedMode && input.timedPluckOnly)) return false;
  if (!(practice || ev.view.lead || ev.breathPluck)) return false;
  const { settings } = input;
  if (effectivePluck(ev, input) && settings.breathVolume > 0) return false;
  return !settings.voiceBake || !settings.voiceVolume || !ev.voice || !ev.voiceVolScale;
}

/** 一个事件的打点、换气提示音、语音（离线渲染和实时播放共用）。 */
export function scheduleEventSounds(ctx: BaseAudioContext, dest: AudioNode, at: number, ev: TimelineEvent, input: RenderInput,
  opts: { voice: boolean; breathDest?: AudioNode; voiceDest?: AudioNode; breathGain?: number; voiceGain?: number; voiceBus?: (end: number, secondary: boolean) => AudioNode }): void {
  const { settings } = input;
  scheduleCueSound(ctx, dest, at, ev.cueType, settings.sound, ev.isLastThree, ev.isSetFinalRep);
  const pluck = effectivePluck(ev, input);
  if (pluck) {
    scheduleBreathRhythmPluck(ctx, opts.breathDest ?? dest, at + 0.015, pluck.direction,
      opts.breathGain ?? settings.breathVolume / 100, pluck.isRestPhase);
  }
  if (opts.voice && ev.voice) {
    const first = eventWaveform(input, ev);
    const second = ev.voice2 && eventWaveform(input, ev, true);
    if (!first || (ev.voice2 && !second)) return;
    const start = Math.max(0.005, at + ev.voiceOffset);
    const volume = opts.voiceGain ?? settings.voiceVolume / 100;
    const send = (wave: Float32Array, t: number, gain: number, secondary: boolean) =>
      scheduleVoiceWaveform(ctx, opts.voiceBus?.(t + wave.length / SAMPLE_RATE, secondary) ?? opts.voiceDest ?? dest, t, wave, gain);
    send(first, start, volume * ev.voiceVolScale, false);
    if (ev.voice2 && second) send(second, start + ev.voice2.delay, volume, true);
  }
}

/** 离线渲染整套课程（双声道）。WAV 用 44.1kHz，WebM 的 Opus 用 48kHz。 */
export async function renderOffline(input: RenderInput, sampleRate = SAMPLE_RATE): Promise<AudioBuffer> {
  const frames = Math.max(1, Math.ceil(sampleRate * input.timeline.totalDuration));
  const ctx = new OfflineAudioContext(2, frames, sampleRate);
  const master = createMasterChain(ctx);
  scheduleMusic(ctx, master, 0, input);
  for (const ev of input.timeline.events) scheduleEventSounds(ctx, master, ev.time, ev, input, { voice: input.settings.voiceBake });
  return ctx.startRendering();
}
