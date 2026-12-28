// 只用同一份晨间配乐和两套提示做听辨。整稿含旁白和方向音，不能直接用作底音。
import { addBreathMarks, type decode, directionCues, pcmWav, rate } from "./audio.ts";
import { breathSeconds, breathStart } from "./score.ts";

type Cues = ReturnType<typeof directionCues>;

// 参照 AOSP ToneGenerator 的 40 ms + 200 ms 间隔 + 40 ms。详见制作说明。
// 只模拟提示声。不能由此推断手机限时调用时的第二声可听见。
function beep(twice: boolean) {
  const length = rate * 0.04, delay = rate * 0.24;
  const cue = new Int16Array(length + (twice ? delay : 0));
  for (let i = 0; i < length; i++) {
    const phase = 2 * Math.PI * 400 * i / rate;
    const envelope = Math.min(1, i / 88, (length - i - 1) / 88);
    cue[i] = Math.round(8192 * (Math.sin(phase) + Math.sin(3 * phase)) * envelope);
    if (twice) cue[i + delay] = cue[i];
  }
  return cue;
}

// 每次提示单独在等长窗里比较能量，双声合起来算一次。响度仍需本人听辨。
export function cueLevel(samples: Int16Array) {
  const window = 0.4 * rate;
  let energy = 0;
  for (const x of samples) energy += x * x;
  if (!energy || samples.length > window) throw Error("方向提示静音或超出校准窗");
  return 10 * Math.log10(energy / window / (32768 ** 2));
}

export function comparisonCues() {
  const original = directionCues();
  function match(key: keyof Cues) {
    const input = beep(key === "exhale");
    const gain = 10 ** ((cueLevel(original[key]) - cueLevel(input)) / 20);
    return input.map(x => Math.round(x * gain));
  }
  return [original, { inhale: match("inhale"), exhale: match("exhale") }] as const;
}

export function blindTrack(music: ReturnType<typeof decode>, cues: Cues) {
  const first = breathStart * rate * 2;
  const wav = pcmWav(breathSeconds, 2);
  const out = new Int16Array(wav.buffer, wav.byteOffset + 44);
  if (first + out.length > music.samples.length) throw Error("晨间配乐未覆盖听辨片段");
  for (let i = 0; i < out.length; i++) {
    // 只淡化配乐切口，首个提示仍在 00:00。
    const edge = Math.min(1, Math.floor(i / 2) / 441, Math.floor((out.length - i - 1) / 2) / 441);
    out[i] = Math.round(music.samples[first + i] * music.gain * edge);
  }
  addBreathMarks(out, cues, breathStart);
  return wav;
}
