import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { breathMarks, type Score } from "./score.ts";

export const rate = 44100;
const frames = (seconds: number) => Math.round(seconds * rate);

// 固定输入规格，不转码、不裁掉录音尾部。macOS say 会额外写入 JUNK 和 FLLR。
export function decode(data: Buffer, channels: 1 | 2, limit: number) {
  const invalid = Error(`需要完整的 44.1 kHz、16 位 PCM WAV（${channels} 声道）`);
  if (data.length < 44 || data.toString("ascii", 0, 4) !== "RIFF" ||
      data.readUInt32LE(4) !== data.length - 8 || data.toString("ascii", 8, 12) !== "WAVE") throw invalid;
  let fmt = false, samples: Int16Array | undefined;
  for (let p = 12; p < data.length;) {
    if (p + 8 > data.length) throw invalid;
    const tag = data.toString("ascii", p, p + 4), bytes = data.readUInt32LE(p + 4);
    p += 8;
    if (p + bytes + bytes % 2 > data.length) throw invalid;
    if (tag === "fmt ") {
      if (fmt || bytes < 16 || data.readUInt16LE(p) !== 1 || data.readUInt16LE(p + 2) !== channels ||
          data.readUInt32LE(p + 4) !== rate || data.readUInt32LE(p + 8) !== rate * channels * 2 ||
          data.readUInt16LE(p + 12) !== channels * 2 || data.readUInt16LE(p + 14) !== 16) throw invalid;
      fmt = true;
    } else if (tag === "data") {
      if (!fmt || samples || !bytes || bytes % (2 * channels)) throw invalid;
      if (bytes > frames(limit) * channels * 2) throw Error(`超过 ${limit} 秒，请重录或检查配乐时长`);
      samples = new Int16Array(data.buffer, data.byteOffset + p, bytes / 2);
    }
    p += bytes + bytes % 2;
  }
  if (!samples || samples.length < rate * channels / 10) throw invalid;
  let sum = 0, squares = 0, peak = 0;
  for (const x of samples) {
    sum += x;
    squares += x * x;
    peak = Math.max(peak, Math.abs(x));
  }
  const rms = Math.sqrt(squares / samples.length - (sum / samples.length) ** 2);
  if (!(rms > 12)) throw Error("静音或信号过弱，请检查原件");
  // 以平均音量匹配新录的句子，再给提示音和背景留出峰值余量。
  const gain = channels === 1 ? Math.min(2700 / rms, 21000 / peak) : Math.min(750 / rms, 5900 / peak);
  return { samples, gain };
}

export function pcmWav(seconds: number, channels: 1 | 2) {
  const stride = channels * 2;
  const data = Buffer.alloc(44 + frames(seconds) * stride);
  data.write("RIFF");
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(channels, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * stride, 28);
  data.writeUInt16LE(stride, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(data.length - 44, 40);
  return data;
}

export type Voice = ReturnType<typeof decode> & { start: number };

// 复用养夏休息时的上下行提示音。每个原采样插值为三个，音长为原来的 1.5 倍。
export function directionCues() {
  const folder = new URL("../../apps/android/app/src/main/assets/audio/", import.meta.url);
  const bank = JSON.parse(readFileSync(new URL("audio_manifest.json", folder), "utf8"));
  const pcm = gunzipSync(readFileSync(new URL("audio_pcm.gz", folder)));
  if (bank.sampleRate !== 22050 || bank.channels !== 1 || bank.bitDepth !== 16 ||
      createHash("sha256").update(pcm).digest("hex") !== bank.pcmSha256) throw Error("需核对提示音格式和内容");
  function read(direction: string) {
    const { offsetSamples, lengthSamples } = bank.entries["breath_rest_" + direction];
    if (!Number.isInteger(lengthSamples) || lengthSamples <= 0 || lengthSamples > 22050) throw Error("提示音长度异常");
    const cue = new Int16Array(lengthSamples * 3);
    for (let i = 0; i < lengthSamples; i++) {
      const index = (offsetSamples + i) * 2;
      const a = pcm.readInt16LE(index), b = i + 1 < lengthSamples ? pcm.readInt16LE(index + 2) : 0;
      for (let k = 0; k < 3; k++) cue[3 * i + k] = Math.round((a + (b - a) * k / 3) * 0.85);
    }
    return cue;
  }
  return { inhale: read("inhale"), exhale: read("exhale") };
}

export function addBreathMarks(out: Int16Array, cues: ReturnType<typeof directionCues>, origin: number) {
  for (const { start, direction } of breathMarks) {
    const cue = cues[direction];
    const first = frames(start - origin) * 2;
    if (first < 0 || first + cue.length * 2 > out.length) throw Error("方向提示超出音轨");
    for (let i = 0; i < cue.length; i++) {
      const j = first + i * 2;
      for (let ch = j; ch <= j + 1; ch++) {
        const value = out[ch] + cue[i];
        if (Math.abs(value) >= 32767) throw Error("提示音叠加后削波");
        out[ch] = value;
      }
    }
  }
}

export function mix(score: Score, voices: Voice[], music: ReturnType<typeof decode>) {
  const count = frames(score.seconds);
  if (music.samples.length !== count * 2) throw Error(`配乐须为 ${score.seconds} 秒`);
  const wav = pcmWav(score.seconds, 2);
  const out = new Int16Array(wav.buffer, wav.byteOffset + 44);
  const duck = new Float32Array(count).fill(1);
  for (const { start, samples, gain } of voices) {
    const from = frames(start), end = from + samples.length;
    for (let i = 0; i < samples.length; i++) {
      const v = Math.round(samples[i] * gain);
      out[2 * (from + i)] = out[2 * (from + i) + 1] = v;
    }
    // 口播前半秒开始压低，结束后两秒回到原音量。相邻的渐变取较低的一个。
    for (let i = Math.max(0, from - rate / 2); i < Math.min(count, end + 2 * rate); i++) {
      const ramp = Math.max(0, (from - i) / (rate / 2), (i - end) / (rate * 2));
      duck[i] = Math.min(duck[i], 0.42 + 0.58 * ramp);
    }
  }
  if (score.id === "morning") addBreathMarks(out, directionCues(), 0);
  const fade = frames(score.id === "scan" ? 80 : 10);
  for (let i = 0; i < count; i++) {
    const g = music.gain * duck[i] * Math.min(1, i / (4 * rate), (count - i - 1) / fade);
    out[2 * i] += Math.round(g * music.samples[2 * i]);
    out[2 * i + 1] += Math.round(g * music.samples[2 * i + 1]);
  }
  return wav;
}
