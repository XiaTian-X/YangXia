// 仅制作本机试听，不生成跟练课程、个人计划或完成记录。
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decode, mix, rate } from "./audio.ts";
import { blindTrack, comparisonCues, cueLevel } from "./blind.ts";
import { blindNames, pack } from "./pack.ts";
import { breathMarks, chapter, notice, parts, product, scores, type Score } from "./score.ts";

const local = join(import.meta.dirname, "local");
type Part = ReturnType<typeof parts>[number];
const stamp = (seconds: number) => new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23).replace(".", ",");

function requireDirectory(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw Error("请使用本机目录，不接受链接");
}

function tts(root: string, score: Score, part: Part) {
  const dir = join(root, "tts", String(score.rate));
  requireDirectory(join(root, "tts"));
  requireDirectory(dir);
  const path = join(dir, part.file);
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    if (process.platform !== "darwin") throw Error("缺少对应录音或 TTS 文件。自动合成需要 macOS 中文语音 Tingting");
    mkdirSync(dir, { recursive: true });
    const tmp = mkdtempSync(join(dir, "say-"));
    try {
      const wav = join(tmp, part.file);
      execFileSync("say", ["-v", "Tingting", "-r", String(score.rate), "-o", wav, "--data-format=LEI16@44100", part.text]);
      decode(readFileSync(wav), 1, part.limit);
      renameSync(wav, path);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return path;
}

export function prepare(root: string, score: Score, ttsOnly = false) {
  const lines = parts(score);
  const dir = join(root, "recordings", score.id);
  requireDirectory(join(root, "recordings"));
  requireDirectory(dir);
  const files = existsSync(dir) ? readdirSync(dir).filter(name => !name.startsWith(".")) : [];
  if (ttsOnly && files.length) throw Error("Debug 试听包只用 TTS，请在不含真人录音的独立副本中制作");
  const wrong = files.find(name => !lines.some(line => line.file === name));
  if (wrong) throw Error(`${score.id} 录音与当前稿件不匹配，请检查文件名、稿件和段号：${wrong}`);
  return lines.map((line, i) => {
    if (line.start < 0 || line.limit <= 0 || line.start + line.limit > (lines[i + 1]?.start ?? score.seconds)) {
      throw Error(`${line.file} 口播窗口重叠或越界`);
    }
    const recorded = files.includes(line.file);
    try {
      const path = recorded ? join(dir, line.file) : tts(root, score, line);
      const info = lstatSync(path);
      if (!info.isFile() || info.size > 2_000_000) throw Error("需要本机分段 WAV 文件");
      const voice = decode(readFileSync(path), 1, line.limit);
      // 只把两份晚间样稿的 TTS 稍放慢，外录保持原速。时窗按处理后的声音核对。
      if (!recorded && score.id !== "morning") {
        const speed = score.id === "scan" ? 0.90 : 0.94;
        const input = voice.samples;
        voice.samples = Int16Array.from({ length: Math.ceil(input.length / speed) }, (_, i) => {
          const at = i * speed, k = Math.floor(at);
          return input[k] + ((input[k + 1] ?? 0) - input[k]) * (at - k);
        });
      }
      if (voice.samples.length > line.limit * rate) throw Error("放慢后的 TTS 超出口播窗口");
      // 排除用很短的响声和大片静音占位。是否念对仍须逐句听审。
      const audible = (x: number) => Math.abs(x * voice.gain) > 300;
      const span = voice.samples.findLastIndex(audible) - voice.samples.findIndex(audible);
      if (span < line.text.replace(/\P{Script=Han}/gu, "").length * rate / 10) throw Error("有效口播过短，请核对整句");
      return { ...line, ...voice, source: recorded ? "录音" : "TTS", end: line.start + voice.samples.length / rate };
    } catch (error) {
      throw Error(`${line.file} · ${error instanceof Error ? error.message : error}`);
    }
  });
}

function sheet(score: Score, source: string, voices?: ReturnType<typeof prepare>) {
  const excerpt = score.id === "journal" ? source.split("\n").find(x => x.startsWith("- **睡前三行日记")) :
    source.split(score.id === "morning" ? "### 练习 1 · " : "### 练习 4 · ")[1].split("\n### ")[0].split("\n").slice(1).join("\n").trim();
  const week = score.id === "morning" ? source.split("\n").find(x => x.startsWith("| 第 2 周 |")) : undefined;
  const lines = parts(score).map(({ start, limit, file, text }, i) => {
    const v = voices?.[i];
    return `| ${stamp(start).slice(3, 8)} | ${limit} | ${text} | \`${file}\` | ${v ? v.source + " " + (v.end - start).toFixed(2) + " 秒" : "待录"} |`;
  });
  return [
    "## " + score.title, "", score.setting, "", score.music, "",
    `录音放在 \`scripts/relaxation/local/recordings/${score.id}/\`。只读「口播」列，最长时间含录音头尾的空白。`, "",
    "| 起点 | 最长（秒） | 口播 | 分段文件 | 本次使用 |", "|---|---:|---|---|---|", ...lines,
    "", "### 成品原文", "", ...(week ? ["第 2 周　" + week.split("|")[2].trim(), ""] : []), excerpt, "",
  ].join("\n");
}

function main() {
  const args = process.argv.slice(2);
  const sheetOnly = args[0] === "--sheet";
  const android = args[0] === "--android";
  if (sheetOnly || android) args.shift();
  const selected = scores.filter(x => !args.length || x.id === args[0]);
  if ((android && args.length) || args.length > 1 || !selected.length) {
    throw Error("用法：node scripts/relaxation/render.ts [--sheet] [morning|journal|scan] 或 --android");
  }
  const source = chapter();
  const pages = [notice, "# 养夏 · 冥想与放松录音单", `编辑试听，依据《${product.replace(".md", "")}》第三章。先读成品《安全须知》。`,
    "疼痛、头晕、胸闷或其他不适立即停下，按成品《安全须知》处理。呼吸或身体扫描若每次做完更紧张、更难入睡就停用，可换成三行日记。",
    "每句一份 44.1 kHz、单声道、16 位 PCM WAV，不带音乐。请逐句听审，核对用词、停顿和句尾。"];
  if (sheetOnly) {
    console.log([...pages, ...selected.map(score => sheet(score, source))].join("\n\n"));
    return;
  }
  process.umask(0o077);
  requireDirectory(local);
  requireDirectory(join(local, "music"));
  mkdirSync(local, { recursive: true });
  const dir = mkdtempSync(join(local, "mix-"));
  try {
    render(dir, selected, pages, source, android);
    if (android) pack(dir);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  console.log(android ? join(dir, "android") : dir);
}

function render(dir: string, selected: Score[], pages: string[], source: string, android: boolean) {
  for (const score of selected) {
    const bed = join(local, "music", score.id + ".wav");
    if (!existsSync(bed)) throw Error(`缺少本机配乐 ${bed}，可先用 --sheet 核对分段`);
    const info = lstatSync(bed);
    if (!info.isFile() || info.size > (score.seconds + 1) * rate * 4) throw Error("请检查本机配乐文件");
    const music = decode(readFileSync(bed), 2, score.seconds);
    const voices = prepare(local, score, android);
    const subtitles = voices.map(({ start, end, text }) => ({ start, end, text }));
    if (score.id === "morning") {
      for (const { start, direction } of breathMarks) {
        const inhale = direction === "inhale";
        subtitles.push({ start, end: start + (inhale ? 4 : 6), text: inhale ? "［上行音］鼻吸气" : "［下行音］呼气" });
      }
    }
    const srt = subtitles.sort((a, b) => a.start - b.start).map(({ start, end, text }, i) =>
      `${i + 1}\n${stamp(start)} --> ${stamp(end)}\n${text}\n`).join("\n");
    writeFileSync(join(dir, score.title + ".wav"), mix(score, voices, music));
    writeFileSync(join(dir, score.title + ".srt"), srt);
    pages.push(sheet(score, source, voices));
    if (android && score.id === "morning") {
      const calibration = comparisonCues().map((cues, index) => {
        writeFileSync(join(dir, blindNames[index] + ".wav"), blindTrack(music, cues));
        return [blindNames[index], index === 0 ? "上行／下行" : "单声／双声",
          cueLevel(cues.inhale).toFixed(4), cueLevel(cues.exhale).toFixed(4)].join("　");
      });
      writeFileSync(join(dir, "校准.md"), [
        notice, "# 晨间提示音校准", "同一 400 毫秒窗，依次为吸气、呼气提示的均方根电平（dBFS）。未做本人等响判断。",
        ...calibration,
      ].join("\n\n") + "\n");
    }
  }
  writeFileSync(join(dir, "录音单.md"), pages.join("\n\n"));
}

if (import.meta.main) {
  try { main(); }
  catch (error) {
    console.error((error as NodeJS.ErrnoException)?.code === "ENOENT" && (error as NodeJS.ErrnoException).path === "lame"
      ? "打包 MP3 需要本机的 lame 命令。普通试听仍可输出 WAV 和字幕。"
      : error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
