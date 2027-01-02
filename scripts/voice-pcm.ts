// 本机干声 → 候选 PCM。改变滤波、相位或取整规则时须换版并重新听辨。
export const PCM_VERSION = "blackman-sinc96-v1";

function* chunks(bytes: Buffer, offset: number) {
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) throw Error("WAV 区块头不完整");
    // latin1 一一保留字节；ascii 会把高位置 1 的伪标识也读成合法标识。
    const tag = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8, end = start + size;
    if (end > bytes.length || (size % 2 && bytes[end] !== 0)) throw Error("WAV 区块长度或填充错误");
    yield { tag, body: bytes.subarray(start, end) };
    offset = end + size % 2;
  }
}

function checkInfo(body: Buffer) {
  if (body.toString("latin1", 0, 4) !== "INFO") throw Error("WAV 只允许 LIST/INFO 说明");
  const seen = new Set<string>();
  for (const { tag } of chunks(body, 4)) {
    if (!["ISFT", "ICRD", "ICMT", "INAM", "IART", "ICOP", "IPRD", "IGNR", "ITRK"].includes(tag) || seen.has(tag))
      throw Error("WAV 的 INFO 说明未知或重复");
    seen.add(tag);
  }
}

/** 仅接收一段无养夏发布标记的干声。常用工具的填充和说明块不会带入试听件。 */
export function decodeDryWav(bytes: Uint8Array): { rate: number; pcm: Int16Array } {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < 44 || b.toString("latin1", 0, 4) !== "RIFF" || b.readUInt32LE(4) !== b.length - 8 ||
      b.toString("latin1", 8, 12) !== "WAVE") throw Error("需要完整的 RIFF/WAVE 文件");
  let rate = 0, data: Buffer | undefined, frames: number | undefined, info = false;
  for (const { tag, body } of chunks(b, 12)) {
    if (tag === "fmt ") {
      if (rate || !(body.length === 16 || (body.length === 18 && body.readUInt16LE(16) === 0)))
        throw Error("WAV 格式块重复或扩展格式不支持");
      rate = body.readUInt32LE(4);
      if ((rate !== 44100 && rate !== 48000) || body.readUInt16LE(0) !== 1 || body.readUInt16LE(2) !== 1 ||
          body.readUInt32LE(8) !== 2 * rate || body.readUInt16LE(12) !== 2 || body.readUInt16LE(14) !== 16)
        throw Error("干声需要 44.1 或 48 kHz 单声道 16 位线性 PCM WAV，请核对编码、字节率与帧长");
    } else if (tag === "data") {
      if (!rate || data || !body.length || body.length % 2) throw Error("WAV 格式块后须有唯一完整的音频段");
      data = body;
    } else if (tag === "fact") {
      if (frames !== undefined || body.length !== 4) throw Error("WAV 帧数块重复或损坏");
      frames = body.readUInt32LE(0);
    } else if (tag === "LIST" && !info) {
      checkInfo(body);
      info = true;
    } else if (tag !== "JUNK" && tag !== "FLLR" && tag !== "PAD ") {
      throw Error("WAV 含未知、重复或分段标记，请交单条无标记干声");
    }
  }
  if (!data || (frames !== undefined && frames * 2 !== data.length)) throw Error("WAV 缺少音频段或帧数不一致");
  const pcm = new Int16Array(data.length / 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = data.readInt16LE(i * 2);
  return { rate, pcm };
}

/** 普通试听 WAV（44 字节头），不写本人录音的稿本标记。 */
export function previewWav(pcm: Int16Array, rate: number): Buffer {
  if (![22050, 44100, 48000].includes(rate) || !pcm.length || pcm.byteLength > 0xffffffff - 36)
    throw Error("试听 WAV 的采样率或帧数不支持");
  const b = Buffer.alloc(44 + pcm.byteLength);
  b.write("RIFF");
  b.writeUInt32LE(b.length - 8, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(2 * rate, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(pcm.byteLength, 40);
  for (let i = 0; i < pcm.length; i++) b.writeInt16LE(pcm[i], 44 + 2 * i);
  return b;
}

const radius = 48;

// 以目标奈奎斯特频率的 88% 为截止点，留出过渡带。每个相位的直流增益为 1。
function kernel(fraction: number, cutoff: number): Float64Array {
  const taps = new Float64Array(2 * radius);
  let total = 0;
  for (let i = 0; i < taps.length; i++) {
    const x = Math.PI * (i - radius + 1 - fraction);
    const window = 0.42 + 0.5 * Math.cos(x / radius) + 0.08 * Math.cos(2 * x / radius);
    taps[i] = window * (x === 0 ? cutoff : Math.sin(cutoff * x) / x);
    total += taps[i];
  }
  for (let i = 0; i < taps.length; i++) taps[i] /= total;
  return taps;
}

export function resampleVoice(pcm: Int16Array, from: number, to: number): Int16Array {
  if (![44100, 48000].includes(from) || ![22050, 44100].includes(to))
    throw Error("不支持的干声重采样率");
  const count = Math.round(pcm.length * to / from);
  if (!count) throw Error("干声不足一个目标采样帧");
  if (from === to) return pcm.slice();
  const out = new Int16Array(count);
  // 用整数帧寻址，避免积累时差。48 kHz 转两种目标均只有 147 种相位。
  const phases = new Map<number, Float64Array>();
  for (let i = 0; i < count; i++) {
    const phase = (i * from) % to;
    let taps = phases.get(phase);
    if (!taps) {
      taps = kernel(phase / to, 0.88 * to / from);
      phases.set(phase, taps);
    }
    const start = Math.floor(i * from / to) - radius + 1;
    let sum = 0;
    // 两端按端点延拓，不丢首尾帧，不按音量自动修剪或调增益。
    for (let j = 0; j < taps.length; j++) sum += taps[j] * pcm[Math.max(0, Math.min(start + j, pcm.length - 1))];
    out[i] = Math.max(-32768, Math.min(32767, Math.round(sum)));
  }
  return out;
}
