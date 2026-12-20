// 脱离真实麦克风与档案的测试音。每段为频率不同的合成短音，不能用于判断讲解内容或发布。
export function t022Wav(options: { silentPart?: number; tag?: string; badTail?: boolean } = {}): Buffer {
  const rate = 44_100;
  const file = Buffer.alloc(62 + 50 * rate * 2);
  file.write("RIFF");
  file.writeUInt32LE(file.length - 8, 4);
  file.write("WAVEfmt ", 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(rate, 24);
  file.writeUInt32LE(rate * 2, 28);
  file.writeUInt16LE(2, 32);
  file.writeUInt16LE(16, 34);
  file.write("yxsg", 36);
  file.writeUInt32LE(10, 40);
  file.write(options.tag ?? "T022-r1/00", 44);
  file.write("data", 54);
  file.writeUInt32LE(file.length - 62, 58);
  for (const [i, t] of [0, 6, 18, 30, 35, 40, 43].entries()) {
    if (i + 1 === options.silentPart) continue;
    for (let n = 0; n < rate / 2; n++) {
      const signal = Math.sin(2 * Math.PI * (220 + i * 55) * n / rate);
      file.writeInt16LE(Math.round(5000 * signal), 62 + 2 * (t * rate + n));
    }
  }
  if (options.badTail) file.writeInt16LE(10, file.length - 2);
  return file;
}
