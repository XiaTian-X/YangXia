// 只排新版自动动作内部的口令。旧动作时钟、换向点、字幕、计数和打点都由 timeline 先定。
import type { Course } from "./types.ts";
import type { TimelineEvent, TimelineOptions } from "./timeline.ts";
import { voiceTokens } from "./voice.ts";

export type SpeechMode = "digits" | "separate";

export function speechMode(course: Course, options: TimelineOptions): SpeechMode | undefined {
  const coaching = course.coaching;
  if (options.legacy || !coaching || !("speech" in coaching)) return;
  if (coaching.speech !== "digits" && coaching.speech !== "separate") return;
  return coaching.training ? "separate" : options.speech ?? coaching.speech;
}

/** 领呼期间没有数字子句。只为非领呼的组间收尾分开末次数字和“本组完成”。 */
export function separateGroupEndings(events: TimelineEvent[], seconds: (text: string) => number) {
  for (const [i, e] of events.entries()) {
    if (!e.isSetFinalRep || e.cueType !== "rep" || !e.voice) continue;
    const match = /^(\d+)，本组完成$/.exec(e.voice);
    if (!match) continue;
    const number = match[1], text = "本组完成";
    const first = seconds(number), last = seconds(text);
    // 使用原组间留白，长数字与完成词平分剩余间隔。无独立窗口时保留原整句和数字。
    const room = (events[i + 1]?.time ?? e.time + e.beatDur) - e.time - first - last;
    if (!(first > 0 && first < 1 && last > 0 && room > 0)) continue;
    e.voice = number;
    e.voice2 = { text, tokens: voiceTokens(text)!, delay: Math.min(1, first + Math.min(.2, room / 2)) };
  }
}
