import { voiceTokens } from "./voice.ts";

// 来自 Android audio_manifest.json，按单声道采样点计。与原始资产、数字拼接和播放速率一起回归。
// 仅用于安排分开说的两声，旧版时间轴、动作节拍和课长继续使用原算法。
const samples: Readonly<Record<string, number>> = {
  "0": 5785, "1": 6434, "2": 7001, "3": 7107, "4": 6747, "5": 6893, "6": 7010,
  "7": 6876, "8": 6662, "9": 7130, "10": 6664, "10_short": 4079, 百: 5816,
  呼: 6653, 吸: 6667, 本组完成: 20354,
};

export function mobileSpeechSeconds(text: string, bpm: number): number {
  const tokens = voiceTokens(text);
  if (!tokens?.length) return Infinity;
  const rate = 22050;
  const overlap = Math.round(0.012 * rate);
  let n = 0;
  for (const token of tokens) {
    const len = samples[token];
    if (!len) return Infinity;
    n += len - (n ? overlap : 0);
  }
  return n / Math.round(rate / Math.max(0.78, Math.min(1, 76 / bpm)));
}
