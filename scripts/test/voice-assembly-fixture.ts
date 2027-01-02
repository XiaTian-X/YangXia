// 仅合成波形。两份测试任务使用不同整句顺序，不能用序号判断口令。
import { createVoiceRequest, type VoiceRequest } from "../voice-request.ts";
import { previewWav } from "../voice-pcm.ts";

export function syntheticRequest(timbre: "male" | "female" = "male"): VoiceRequest {
  const teens = Array.from({ length: 10 }, (_, i) => String(i + 11));
  const twenties = Array.from({ length: 9 }, (_, i) => String(i + 21));
  const tens = ["35", "40", "50", "55", "70", "80", "100", "120", "150", "180"];
  const prepare = ["准备下一组", "准备下一项"];
  const seconds = [5, 10, 15, 20, 30, 45, 60, 90].map(n => n + "秒");
  const rests = [15, 30, 45, 60, 90, 120].map(n => "休息 " + n + " 秒");
  const phrases = timbre === "male" ?
    [...teens, ...twenties, "30", "35", "40", "45", "50", "55", "60", "70", "80", "90", ...tens.slice(6),
      ...prepare, ...seconds, ...rests] :
    [...teens, "30", "45", "60", "90", ...prepare, ...rests.slice(1, 5), ...twenties, ...tens, ...seconds, rests[0], rests[5]];
  return createVoiceRequest({ jobId: "fixture-" + timbre, kind: "short", full: true, timbre,
    anchorRevision: timbre + "-voxcpm2-v1", phrases });
}

export function signal(frames: number, seed = 0, amplitude = 4500) {
  const pcm = Int16Array.from({ length: frames }, (_, i) => Math.round(amplitude * Math.sin((i + 1) * (.026 + seed * .00075))));
  pcm.fill(0, 0, 60);
  pcm.fill(0, -60);
  return previewWav(pcm, 44100);
}

export function syntheticWavs(request: VoiceRequest) {
  return new Map(request.items.map(({ id }, i) => [id, signal(4000 + i * 14, i + (request.timbre === "male" ? 0 : 80))]));
}
