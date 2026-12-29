import type { PlaybackSettings, Timeline } from "@yangxia/course-core";
import type { Speech } from "../audio/utterances.ts";

/** 直接按本次排程描述。试听有时只截取了领呼的几次，不能把整组的报数说成已经听得到。 */
export function speechSummary(timeline: Timeline, settings: PlaybackSettings, speech: Speech): string {
  if (!settings.voiceBake) return "已关闭语音报数，次数和时间看画面。";
  const counts = timeline.events.filter(e => e.state === "action" && e.view.rep && e.isCountJumpBeat &&
    (e.screenCount !== undefined || /^\d+/.test(e.voice ?? "")));
  if (!counts.length && timeline.events.some(e => e.isTimedMode)) return "最后五秒完整倒数，换气时响方向提示音。";
  if (speech === "digits") return settings.breathAfter === "quiet" ?
    "按次只念数字，前两次有换气提示音。" : "按次只念数字，换气用方向提示音。";
  if (settings.breathLead === 0) return "按次只念数字，不领读换气。";
  const firstSpoken = counts.find(e => e.screenCount === undefined);
  if (settings.breathLead === "all") return "按次动作全程领呼吸，次数看屏幕。";
  if (!firstSpoken) return "这一段只领呼吸，次数看屏幕。";
  return `每组前 ${settings.breathLead} 次领呼吸，不报数。从第 ${firstSpoken.view.rep!.n} 次开始报数。`;
}

export function SpeechNotice({ timeline, settings, speech }: {
  timeline: Timeline; settings: PlaybackSettings; speech: Speech;
}) {
  return <div class="note" data-speech={speech}>{speechSummary(timeline, settings, speech)}</div>;
}
