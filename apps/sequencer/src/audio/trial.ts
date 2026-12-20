// 独立试读稿，不参与课程编排。改动分段或台词时一起更新稿本标识。
import { audioBufferToWav, decodeAndResampleTo44100 } from "./sounds.ts";
import { SAMPLE_RATE } from "./voice-synth.ts";

export const SCRIPT = "T022-r1";
export const WINDOWS = [
  { start: 0, end: 6, label: "呼吸 · 标准版", text: "吸气，下蹲约 2 秒。呼气，站起约 1 秒。" },
  { start: 6, end: 18, label: "呼吸 · 其他级别", text: "“下放 3 秒”那级，吸气数满 3 秒。“底部停 2 秒”那级，停住时自然呼吸。别憋气。" },
  { start: 18, end: 30, label: "做法", text: "双脚比肩略宽，脚尖向外。臀部向后下坐，膝盖顺着脚尖方向。大腿与地面平行时站起。" },
  { start: 30, end: 35, label: "要点", text: "全脚踩实，胸口朝前，背挺直。" },
  { start: 35, end: 40, label: "动作提醒", text: "膝盖别内扣，脚跟别抬，别蹲太浅。" },
  { start: 40, end: 43, label: "发力", text: "脚跟发力站起。" },
  { start: 43, end: 49, label: "结束提醒", text: "觉得头晕、手麻，就停下来正常呼吸。" },
] as const;
export const TRIAL_SECONDS = 50;
export const secondsFor = (i: number) => WINDOWS[i].end - WINDOWS[i].start;
export const fits = (i: number, audio: AudioBuffer) => audio.length <= secondsFor(i) * SAMPLE_RATE;
export const partNumber = (i: number) => String(i + 1).padStart(2, "0");
export type TrialPart = {
  saved?: AudioBuffer;
  take?: AudioBuffer;
  pending?: { cancel: () => void };
  failure?: string;
};
export const newTrial = (): TrialPart[] => WINDOWS.map(() => ({}));

export function assemble(parts: TrialPart[]): AudioBuffer {
  const out = new AudioBuffer({ length: SAMPLE_RATE * TRIAL_SECONDS, sampleRate: SAMPLE_RATE, numberOfChannels: 1 });
  WINDOWS.forEach(({ start }, i) => {
    const audio = parts[i]?.saved;
    if (!audio || audio.sampleRate !== SAMPLE_RATE || !fits(i, audio)) throw Error("请先核对七段录音。");
    out.getChannelData(0).set(audio.getChannelData(0), start * SAMPLE_RATE);
  });
  return out;
}

// 保留轻声的首尾和原始间隔。立体声取能量较高的声道，避免单边录音丢声或反相抵消。
export async function decodeTrial(bytes: ArrayBuffer): Promise<AudioBuffer> {
  const decoded = await decodeAndResampleTo44100(bytes);
  if (decoded.duration > 30 || decoded.duration < 0.1) throw Error("请选 0.1 到 30 秒的分段录音。");
  let energy = 0, channel = 0;
  for (let c = 0; c < decoded.numberOfChannels; c++) {
    let sum = 0;
    for (const s of decoded.getChannelData(c)) sum += s * s;
    if (Number.isFinite(sum) && sum > energy) { energy = sum; channel = c; }
  }
  if (energy / decoded.length < 1e-7) throw Error("没有听到清楚的声音，请检查麦克风或换一个文件。");
  const audio = new AudioBuffer({ length: decoded.length, sampleRate: SAMPLE_RATE, numberOfChannels: 1 });
  audio.getChannelData(0).set(decoded.getChannelData(channel));
  return audio;
}

// 在标准 WAV 里加一个可跳过的片段标识，重命名后仍能定位。标识只用来配对，不替使用者确认稿件。
export function trialWav(audio: AudioBuffer, index: number | "mix"): Blob {
  const wav = audioBufferToWav(audio);
  const tag = new TextEncoder().encode(SCRIPT + "/" + (index === "mix" ? "00" : partNumber(index)));
  const size = new DataView(new ArrayBuffer(4));
  size.setUint32(0, wav.size + tag.length, true); // RIFF 长度 = 原文件 + 新块头与内容 - 8
  const len = new DataView(new ArrayBuffer(4));
  len.setUint32(0, tag.length, true);
  return new Blob([wav.slice(0, 4), size, wav.slice(8, 36), "yxsg", len, tag, wav.slice(36)], { type: "audio/wav" });
}

export function wavPart(bytes: ArrayBuffer): number | undefined {
  const view = new DataView(bytes);
  const ascii = (pos: number, len: number) => new TextDecoder().decode(new Uint8Array(bytes, pos, len));
  const u32 = (pos: number) => view.getUint32(pos, true);
  const invalid = Error("请使用完整的单声道或双声道 16 位 PCM WAV 文件。");
  if (bytes.byteLength < 44 || ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE" || u32(4) !== bytes.byteLength - 8) throw invalid;
  let index: number | undefined, stride = 0, rate = 0, sound = false;
  for (let p = 12; p < bytes.byteLength;) {
    if (p + 8 > bytes.byteLength) throw invalid;
    const type = ascii(p, 4), length = u32(p + 4);
    p += 8;
    if (p + length > bytes.byteLength) throw invalid;
    if (type === "fmt ") {
      if (stride || length < 16 || view.getUint16(p, true) !== 1 || view.getUint16(p + 14, true) !== 16) throw invalid;
      stride = view.getUint16(p + 2, true) * 2;
      rate = u32(p + 4);
      if (![2, 4].includes(stride) || rate < 8000 || rate > 96000 || view.getUint16(p + 12, true) !== stride) throw invalid;
    } else if (type === "yxsg") {
      if (index != null || length !== 10) throw invalid;
      const tag = ascii(p, length);
      if (tag === SCRIPT + "/00") throw Error("在这里，完整试听稿只能复听。请导入分段 WAV 恢复录音。管理员可到网页「系统管理 → 跟练声音」核对完整试听稿。");
      index = WINDOWS.findIndex((_, i) => tag === SCRIPT + "/" + partNumber(i));
      if (index === -1) throw Error("稿本或段号不匹配，请选择当前讲解的分段文件。");
    } else if (type === "data") {
      if (sound || !stride || !length || length % stride) throw invalid;
      if (length > rate * stride * 30) throw Error("请导入 30 秒以内的分段 WAV。");
      sound = true;
    }
    p += length + length % 2;
  }
  if (!sound) throw invalid;
  return index;
}

// 一批文件全部通过再交给界面。外录文件只有逐段指定位置才能导入。
export async function importParts(files: File[], selected: number) {
  if (!files.length || files.length > WINDOWS.length) throw Error("一次最多导入七个分段文件。");
  const batch = new Map<number, AudioBuffer>();
  for (const file of files) {
    if (file.size > 12 * 1024 * 1024) throw Error("文件太大。请选 12 MB 以内的分段 WAV。");
    const bytes = await file.arrayBuffer();
    const id = wavPart(bytes);
    if (id == null && files.length > 1) throw Error("外录文件没有段号，请选好对应段后逐个导入。");
    const i = id ?? selected;
    if (batch.has(i)) throw Error("第 " + (i + 1) + " 段有多个文件，请每段只选一份。");
    batch.set(i, await decodeTrial(bytes));
  }
  return batch;
}
