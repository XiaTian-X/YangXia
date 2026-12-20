// T022-r1 发布副本只接受编排器的规范完整稿。原件和外录的导入归制作端处理。
export const VOICE_BYTES = 4_410_062;
const RATE = 44_100;
const cuts = [0, 6, 18, 30, 35, 40, 43, 49];
const labels = ["标准版呼吸", "其他级别呼吸", "做法", "要点", "动作提醒", "发力", "结束提醒"];

export function validateVoiceWav(data: Uint8Array): void {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const tag = (offset: number, name: string) => b.subarray(offset, offset + name.length).equals(Buffer.from(name));
  // 不接受额外的作者标签、重复块、分段标记或转码文件。
  if (b.length !== VOICE_BYTES || !tag(0, "RIFF") || b.readUInt32LE(4) !== b.length - 8 ||
      !tag(8, "WAVEfmt ") || b.readUInt32LE(16) !== 16 ||
      b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 ||
      b.readUInt32LE(24) !== RATE || b.readUInt32LE(28) !== RATE * 2 ||
      b.readUInt16LE(32) !== 2 || b.readUInt16LE(34) !== 16 ||
      !tag(36, "yxsg") || b.readUInt32LE(40) !== 10 || !tag(44, "T022-r1/00") ||
      !tag(54, "data") || b.readUInt32LE(58) !== RATE * 2 * 50) {
    throw new Error("请从「自己录讲解」重新下载当前稿本的完整试听稿。");
  }
  // 能量检查只能发现空窗。口播内容、级别条件和提醒需要录音者本人复听。
  const step = RATE / 10;
  for (let i = 0; i < labels.length; i++) {
    let audible = false;
    for (let f = cuts[i] * RATE; f < cuts[i + 1] * RATE && !audible; f += step) {
      let sum = 0;
      for (let k = f; k < f + step; k++) sum += b.readInt16LE(62 + 2 * k) ** 2;
      audible = sum >= 1e-7 * step * 32768 ** 2;
    }
    if (!audible) throw new Error(`第 ${i + 1} 段「${labels[i]}」没有检测到声音，请回编排器补录后重新下载完整试听稿。`);
  }
  if (b.subarray(62 + 49 * RATE * 2).some(x => x !== 0))
    throw new Error("讲解最后一秒应当留白，请核对结束提醒后重新下载完整试听稿。");
}
