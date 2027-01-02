import { describe, expect, it } from "vitest";
import { decodeDryWav, PCM_VERSION, previewWav, resampleVoice } from "../voice-pcm.ts";

function chunk(tag: string, data: Buffer) {
  const b = Buffer.alloc(8 + data.length + data.length % 2);
  b.write(tag);
  b.writeUInt32LE(data.length, 4);
  data.copy(b, 8);
  return b;
}
function wav(...chunks: Buffer[]) {
  return chunk("RIFF", Buffer.concat([Buffer.from("WAVE"), ...chunks]));
}
const format = Buffer.from("0100010044ac00008858010002001000", "hex");
const fmt = chunk("fmt ", format);
const data = chunk("data", Buffer.from("0080ffff0000ff7f", "hex"));
const samples = Int16Array.of(-32768, -1, 0, 32767);

describe("干声 WAV 与本机试听", () => {
  it("普通试听头固定 44 字节，不带稿本标记，短包的 22.05 kHz 不冒充干声", () => {
    expect(previewWav(samples, 44100)).toEqual(wav(fmt, data));
    for (const rate of [44100, 48000]) {
      const bytes = Buffer.concat([Buffer.alloc(1), previewWav(samples, rate), Buffer.alloc(1)]).subarray(1, -1);
      const decoded = decodeDryWav(Uint8Array.from(bytes));
      expect(decoded).toEqual({ rate, pcm: samples });
      const unaligned = decodeDryWav(bytes);
      bytes.fill(0);
      expect(unaligned).toEqual(decoded);
    }
    const short = previewWav(samples, 22050);
    expect(short.readUInt32LE(24)).toBe(22050);
    expect(short.readUInt32LE(28)).toBe(44100);
    expect(short.subarray(36)).toEqual(data);
    expect(() => decodeDryWav(short)).toThrow(/干声/);
    expect(() => previewWav(samples, 16000)).toThrow();
    expect(() => previewWav(new Int16Array(), 44100)).toThrow();
  });

  it("允许 PCM 零扩展、工具填充、匹配的 fact 与说明，不把元数据带入候选", () => {
    const dry = wav(chunk("JUNK", Buffer.alloc(3)), chunk("fmt ", Buffer.concat([format, Buffer.alloc(2)])),
      chunk("fact", Buffer.from([4, 0, 0, 0])), chunk("FLLR", Buffer.alloc(12)),
      chunk("LIST", Buffer.concat([Buffer.from("INFO"), chunk("ISFT", Buffer.from("Tool\0"))])),
      data, chunk("PAD ", Buffer.alloc(4)));
    const { rate, pcm } = decodeDryWav(dry);
    expect(previewWav(pcm, rate)).toEqual(wav(fmt, data));
  });

  it("编码、声道、采样率、字节率、对齐、位深、块边界及高位伪标识逐项拒绝", () => {
    for (const offset of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
      const b = wav(fmt, data);
      b[offset] ^= 0x80;
      expect(() => decodeDryWav(b), String(offset)).toThrow();
    }
    const stereo = wav(fmt, data);
    stereo.writeUInt16LE(2, 22);
    stereo.writeUInt32LE(4 * 44100, 28);
    stereo.writeUInt16LE(4, 32);
    expect(() => decodeDryWav(stereo)).toThrow();
    const extended = chunk("fmt ", Buffer.concat([format, Buffer.from([1, 0])]));
    expect(() => decodeDryWav(wav(extended, data))).toThrow();
  });

  it("拒绝分段、重复、空段、错误帧数、尾随数据和不完整块", () => {
    const fact = chunk("fact", Buffer.from([4, 0, 0, 0]));
    const badPad = chunk("JUNK", Buffer.alloc(1));
    badPad[9] = 1;
    for (const b of [
      wav(fmt, data).subarray(0, -1), Buffer.concat([wav(fmt, data), data]),
      wav(fmt, data, data), wav(data, fmt), wav(fmt, fmt, data), wav(fmt, Buffer.alloc(8)),
      wav(fmt, chunk("data", Buffer.alloc(0))), wav(fmt, chunk("data", Buffer.alloc(3))),
      wav(fmt, chunk("yxsg", Buffer.from("T022-r1/00")), data), wav(fmt, chunk("cue ", Buffer.alloc(4)), data),
      wav(fmt, data, chunk("LIST", Buffer.concat([Buffer.from("wavl"), data]))),
      wav(fmt, data, chunk("LIST", Buffer.concat([Buffer.from("INFO"), data]))),
      wav(fmt, data, chunk("fact", Buffer.alloc(4))), wav(fmt, fact, fact, data),
      wav(fmt, badPad, data), wav(fmt, data, Buffer.alloc(2)),
    ]) expect(() => decodeDryWav(b)).toThrow();
  });
});

describe("本机干声抗混叠转换", () => {
  it("同版不同环境可逐样本比对三条转换路径", () => {
    const transient = Int16Array.of(0, 240, 1200, 3100, -3000, -1500, -10, 2, 14, 0);
    expect(PCM_VERSION).toBe("blackman-sinc96-v1");
    expect([...resampleVoice(transient, 48000, 44100)]).toEqual([325, -240, 2377, 1300, -3089, -629, 214, -210, 223]);
    expect([...resampleVoice(transient, 48000, 22050)]).toEqual([189, 1272, -992, -561, 362]);
    expect([...resampleVoice(transient, 44100, 22050)]).toEqual([-24, 1529, -773, -974, 460]);
  });

  it.each([[48000, 44100], [48000, 22050], [44100, 22050]])("%i → %i 不改拍、不丢头尾，并滤掉目标频带以上的信号", (from, to) => {
    const signal = (hz: number, i: number, rate: number) => 16000 * Math.sin(2 * Math.PI * hz * i / rate);
    const tone = (hz: number) => Int16Array.from({ length: from / 10 + 1 }, (_, i) => Math.round(signal(hz, i, from)));
    const input = tone(1500);
    const out = resampleVoice(input, from, to);
    expect(out.length).toBe(Math.round(input.length * to / from));
    expect(resampleVoice(input, from, to)).toEqual(out);
    expect(input).toEqual(tone(1500));
    // 去掉有端点延拓的边缘，只核稳态通带的幅度与相位、阻带混叠泄漏。
    const high = resampleVoice(tone(0.501 * to), from, to);
    let error = 0, leakage = 0;
    for (let i = 50; i < out.length - 50; i++) {
      error = Math.max(error, Math.abs(out[i] - signal(1500, i, to)));
      leakage = Math.max(leakage, Math.abs(high[i]));
    }
    expect(error).toBeLessThan(2);
    expect(leakage).toBeLessThan(8);
    const edges = new Int16Array(1000);
    edges.fill(2000, 0, 64);
    edges.fill(-1100, -64);
    const result = resampleVoice(edges, from, to);
    expect([result[0], result[200], result.at(-1)]).toEqual([2000, 0, -1100]);
  });

  it("同率逐样本复制，规格外采样率及空输入拒绝，半帧向上取整", () => {
    const out = resampleVoice(samples, 44100, 44100);
    expect(out).toEqual(samples);
    expect(out).not.toBe(samples);
    expect(resampleVoice(new Int16Array(8159), 44100, 22050)).toHaveLength(4080);
    expect(() => resampleVoice(samples, 16000, 22050)).toThrow();
    expect(() => resampleVoice(samples, 44100, 48000)).toThrow();
    expect(() => resampleVoice(new Int16Array(), 48000, 44100)).toThrow();
  });
});
