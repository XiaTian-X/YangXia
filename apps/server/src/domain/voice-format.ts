// 受控讲解发布副本只接受编排器的规范完整稿。按稿本注册表核验块头、各段非静音与末秒留白。
import {
  DEFAULT_SCRIPT_ID,
  getVoiceScript,
  T022_R1_SPEC,
  VOICE_SAMPLE_RATE,
  type VoiceScriptSpec,
} from "./voice-scripts.ts";

export const VOICE_BYTES = T022_R1_SPEC.wavBytes;

/** 从规范 WAV 的 yxsg 块读取嵌入的完整稿本编号（如 "T022-r1/00" -> "T022-r1"）。 */
export function inspectVoiceWavScriptId(data: Uint8Array): string | null {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (b.length < 62) return null;
  if (
    !b.subarray(0, 4).equals(Buffer.from("RIFF")) ||
    !b.subarray(8, 16).equals(Buffer.from("WAVEfmt ")) ||
    !b.subarray(36, 40).equals(Buffer.from("yxsg"))
  ) {
    return null;
  }
  const tagLen = b.readUInt32LE(40);
  if (tagLen < 6 || tagLen > 68 || 44 + tagLen > b.length) return null;
  const rawTag = b.subarray(44, 44 + tagLen).toString("ascii");
  if (!rawTag.endsWith("/00")) return null;
  return rawTag.slice(0, -3);
}

export function validateVoiceWav(data: Uint8Array, expectedScriptId = DEFAULT_SCRIPT_ID): VoiceScriptSpec {
  const spec = getVoiceScript(expectedScriptId);
  if (!spec) {
    throw new Error(`未登记或尚未开放的讲解稿本：${expectedScriptId}`);
  }
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const tag = (offset: number, name: string) =>
    offset + name.length <= b.length && b.subarray(offset, offset + name.length).equals(Buffer.from(name));
  const tagLen = Buffer.byteLength(spec.yxsgTag, "ascii");
  const pad = tagLen % 2;
  const dataHeaderOffset = 44 + tagLen + pad;

  // 不接受额外的作者标签、重复块、分段标记或转码文件。
  if (
    b.length !== spec.wavBytes ||
    !tag(0, "RIFF") ||
    b.readUInt32LE(4) !== b.length - 8 ||
    !tag(8, "WAVEfmt ") ||
    b.readUInt32LE(16) !== 16 ||
    b.readUInt16LE(20) !== 1 ||
    b.readUInt16LE(22) !== 1 ||
    b.readUInt32LE(24) !== VOICE_SAMPLE_RATE ||
    b.readUInt32LE(28) !== VOICE_SAMPLE_RATE * 2 ||
    b.readUInt16LE(32) !== 2 ||
    b.readUInt16LE(34) !== 16 ||
    !tag(36, "yxsg") ||
    b.readUInt32LE(40) !== tagLen ||
    !tag(44, spec.yxsgTag) ||
    (pad === 1 && b[44 + tagLen] !== 0) ||
    !tag(dataHeaderOffset, "data") ||
    b.readUInt32LE(dataHeaderOffset + 4) !== spec.pcmBytes
  ) {
    throw new Error("请从「自己录讲解」重新下载当前稿本的完整试听稿。");
  }

  // 能量检查只能发现空窗。口播内容、级别条件和提醒需要录音者本人复听。
  const step = VOICE_SAMPLE_RATE / 10;
  for (let i = 0; i < spec.sections.length; i++) {
    const sec = spec.sections[i];
    let audible = false;
    for (let f = sec.start * VOICE_SAMPLE_RATE; f < sec.end * VOICE_SAMPLE_RATE && !audible; f += step) {
      let sum = 0;
      for (let k = f; k < f + step; k++) sum += b.readInt16LE(spec.pcmOffset + 2 * k) ** 2;
      audible = sum >= 1e-7 * step * 32768 ** 2;
    }
    if (!audible) {
      throw new Error(`第 ${i + 1} 段「${sec.shortLabel}」没有检测到声音，请回编排器补录后重新下载完整试听稿。`);
    }
  }
  const tailStart = spec.cuts[spec.cuts.length - 1];
  if (b.subarray(spec.pcmOffset + tailStart * VOICE_SAMPLE_RATE * 2).some((x) => x !== 0)) {
    throw new Error("讲解最后一秒应当留白，请核对结束提醒后重新下载完整试听稿。");
  }
  return spec;
}
