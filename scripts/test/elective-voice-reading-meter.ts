// 复查用 node scripts/test/elective-voice-reading-meter.ts --local-meter
// 仅显式调用时在本机测单段音长。输出不含音频，绝不串联动作，不能用来跟练。
// 系统中文声音只代表本机该次合成。没有移动端、实际阅读速度、准备动作或支撑退出的测量。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { route, seatedReadingBudget } from "./elective-voice-reading-seated.ts";

export const rate = 22050;
const voice = "Tingting";
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

// 以 PCM 数据块的实际字节数计完整声长，保留开头、末尾静默。不能用整个 WAV 文件的字节数或命令运行时间。
export function countFrames(wave: Buffer) {
  const tag = (i: number) => wave.toString("ascii", i, i + 4);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE" || wave.readUInt32LE(4) + 8 !== wave.length)
    throw Error("无法核对 WAVE 原件");
  let pcm: Buffer | undefined, format = false;
  for (let i = 12; i < wave.length;) {
    if (i + 8 > wave.length) throw Error("残缺区块");
    const n = wave.readUInt32LE(i + 4), start = i + 8, end = start + n;
    if (end + n % 2 > wave.length) throw Error("区块越界");
    if (tag(i) === "fmt ") {
      if (format || n < 16 || wave.readUInt16LE(start) !== 1 || wave.readUInt16LE(start + 2) !== 1 ||
        wave.readUInt32LE(start + 4) !== rate || wave.readUInt32LE(start + 8) !== rate * 2 ||
        wave.readUInt16LE(start + 12) !== 2 || wave.readUInt16LE(start + 14) !== 16)
        throw Error("需要单声道、22050 Hz、16 位 PCM");
      format = true;
    }
    if (tag(i) === "data") {
      if (!format || pcm || n === 0 || n % 2) throw Error("数据区块无效");
      pcm = wave.subarray(start, end);
    }
    i = end + n % 2;
  }
  if (!pcm) throw Error("缺少 PCM 数据");
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
  if (!peak) throw Error("静音不能充当讲解样本");
  return { frames: pcm.length / 2, peak, pcmSha256: sha(pcm) };
}

export function readingSegments() {
  const { rows } = seatedReadingBudget();
  return [
    ...rows.map(r => ({ kind: "预读" as const, name: r.name, text: r.text, estimated: r.previewSeconds })),
    ...rows.flatMap(r => r.prompt ? [{ kind: "点读" as const, name: r.name, text: r.prompt, estimated: r.requestSeconds }] : []),
  ];
}

const seconds = (frames: number) => frames / rate;
export function meterReport(measure: (text: string) => ReturnType<typeof countFrames>) {
  const rows = readingSegments().map(({ kind, name, text, estimated }) => {
    const m = measure(text);
    if (!Number.isSafeInteger(m.frames) || m.frames <= 0 || !Number.isFinite(m.peak) || m.peak <= 0) throw Error("无效测量");
    return { kind, name, textSha256: sha(text), estimated, ...m, seconds: seconds(m.frames) };
  });
  const total = (kind: "预读" | "点读") => rows.reduce((s, row) => s + (row.kind === kind ? row.frames : 0), 0);
  const preview = total("预读"), byRequest = total("点读");
  return {
    route, rate, rows, previewFrames: preview, requestFrames: byRequest,
    previewAudio: seconds(preview), fiveRequestsAudio: seconds(byRequest), combinedAudio: seconds(preview + byRequest),
    humanReading: null, androidAudio: null, physicalExit: null, realSession: null, publishable: false,
  };
}

function localMeasurement() {
  if (process.platform !== "darwin") throw Error("只测 macOS 已安装的本机声音");
  const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", timeout: 30_000 });
  if (!run("say", ["-v", "?"]).split("\n").some(s => s.startsWith(voice + " ") && s.includes("zh_CN")))
    throw Error("未找到原中文离线声音，不能替换后沿用结果");
  const dir = mkdtempSync(join(tmpdir(), "elective-voice-meter."));
  const segment = join(dir, "piece.wav");
  try {
    const report = meterReport(text => {
      try {
        run("say", ["-v", voice, "-o", segment, "--file-format=WAVE", "--data-format=LEI16@22050", text]);
        return countFrames(readFileSync(segment));
      } finally {
        if (existsSync(segment)) unlinkSync(segment);
      }
    });
    return { macOS: run("sw_vers", ["-productVersion"]).trim(), voice, speed: "系统默认", ...report };
  } finally { rmdirSync(dir); }
}

if (import.meta.main) {
  if (process.argv.length !== 3 || process.argv[2] !== "--local-meter") throw Error("仅接受 --local-meter");
  console.log(JSON.stringify(localMeasurement(), null, 2));
}
