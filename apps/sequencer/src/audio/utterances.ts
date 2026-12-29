// 组尾的末次数字与完成词可各自发声。动作事件数组、计数、动图和字幕均不展开。
import { buildTimeline, type Course, type PlaybackSettings, type Timeline, type TimelineEvent } from "@yangxia/course-core";
import { SAMPLE_RATE } from "./voice-synth.ts";
import type { VoiceBank } from "./voice-bank.ts";

export type Speech = "digits" | "separate";

export function courseSpeech(c: Course | null): Speech | undefined {
  const co = c?.coaching;
  if (!co || !("speech" in co) || (co.speech !== "digits" && co.speech !== "separate")) return;
  return co.training ? "separate" : co.speech;
}

export function audibleTimeline(course: Course, settings: PlaybackSettings, bank: VoiceBank, speech?: Speech) {
  // 用能保证存在的内置词核可用窗口，录音超长只回退该片段。不能因长录音重新划组或把人声变成提示音。
  return buildTimeline(course, { settings, speech, voiceDuration: courseSpeech(course) ? bank.builtinSeconds : bank.seconds,
    speechDuration: bank.builtinSeconds });
}

interface VoiceInput {
  timeline: Timeline;
  bank: VoiceBank;
  speech?: Speech;
}

/** 新课自动动作限窗，首声、第二声分别优先采用能完整放下的自录。旧课只保护末次数字。 */
export function eventWaveform(input: VoiceInput, ev: TimelineEvent, second = false): Float32Array | null {
  const text = second ? ev.voice2?.text : ev.voice;
  if (!text) return null;
  const { events, totalDuration } = input.timeline;
  const follow = ev.voice2;
  // isSetFinalRep 覆盖末次动作的每一拍，只有 rep 结束拍才有额外的收尾时间。
  const closing = ev.isSetFinalRep && ev.cueType === "rep";
  let limit = Infinity;
  if (follow) {
    const end = closing ? Math.max(ev.beatDur, 1.95) : ev.beatDur;
    limit = (second ? end - follow.delay : follow.delay) - .2;
  } else if (input.speech && ev.state === "action") {
    limit = (closing ? Math.max(ev.beatDur, 1.85) : ev.beatDur) - .2;
  }
  if (ev === events[events.length - 1] && closing && /^\d+$/.test(text)) {
    limit = Math.min(limit, totalDuration - ev.time - .9);
  }
  return input.bank.phrase(text, limit + 1e-6);
}

/** 供实时和视频使用。组尾完成词按它自己的时窗显示。 */
export function voiceCaption(input: VoiceInput, index: number, time: number): string {
  const { events } = input.timeline;
  const parent = events[index];
  if (!parent?.voice) return "";
  const elapsed = time - parent.time;
  const follow = parent.voice2;
  const second = !!follow && elapsed >= follow.delay - 1e-6;
  const wave = eventWaveform(input, parent, second);
  if (!wave || elapsed < 0 || elapsed >= (second ? follow.delay : 0) + wave.length / SAMPLE_RATE) return "";
  return second ? follow.text : parent.voice ?? "";
}
