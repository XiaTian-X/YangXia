// 只打包合成试听供本机 Debug 核对。目录内不带干声、稿本、盲听答案或其他私有文件。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decode, rate } from "./audio.ts";
import { breathSeconds, scores } from "./score.ts";

export const blindNames = ["试听甲", "试听乙"] as const;
export const mediaFiles = [
  ...scores.flatMap(s => [s.title + ".mp3", s.title + ".srt"]),
  ...blindNames.map(name => name + ".mp3"),
];

export function checksums(dir: string) {
  const items = readdirSync(dir, { withFileTypes: true });
  if (items.length !== mediaFiles.length || items.some(f => !f.isFile() || !mediaFiles.includes(f.name))) {
    throw Error("试听包应只含五份 MP3 和三份配套字幕");
  }
  return mediaFiles.map(name => {
    const data = readFileSync(join(dir, name));
    if (!data.length) throw Error(name + " 为空");
    return createHash("sha256").update(data).digest("hex") + "  " + name + "\n";
  }).join("");
}

export function pack(dir: string) {
  const output = join(dir, "android");
  mkdirSync(output);
  const check = join(dir, "decode.wav");
  for (const { title, seconds } of [...scores, ...blindNames.map(title => ({ title, seconds: breathSeconds }))]) {
    const mp3 = join(output, title + ".mp3");
    execFileSync("lame", ["--silent", "-V", "2", join(dir, title + ".wav"), mp3]);
    execFileSync("lame", ["--silent", "--decode", mp3, check]);
    const { samples } = decode(readFileSync(check), 2, seconds);
    if (samples.length !== seconds * rate * 2) throw Error(title + " MP3 解码时长与原稿不符");
    rmSync(check);
  }
  for (const { title } of scores) {
    const name = title + ".srt";
    copyFileSync(join(dir, name), join(output, name));
  }
  writeFileSync(join(output, "SHA256SUMS"), checksums(output), { flag: "wx" });
}
