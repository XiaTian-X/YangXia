// 只读校验旧式完整讲解与安卓调试包。新候选的逐词、逐段检测由 voice:prepare inspect 执行。
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { VoiceKind } from "./voice-candidate-schema.ts";
import { analyzeVoice } from "./voice-quality.ts";
import { readPackTimbre, verifyAndroidOfflinePack } from "./android-voice-pack.ts";
import { inspectVoiceWavScriptId, validateVoiceWav } from "../apps/server/src/domain/voice-format.ts";
import { DEFAULT_TIMBRE, VOICE_SAMPLE_RATE, getVoiceScript, isValidTimbreId, type VoiceScriptSpec } from "../apps/server/src/domain/voice-scripts.ts";

export interface DiscoveredScriptAudio {
  scriptId: string;
  spec: VoiceScriptSpec;
  sourceDirs: Set<string>;
  filePath: string;
  relPath: string;
  bytes: Buffer;
  sha256: string;
}

export interface VoiceTarget {
  packDir?: string;
  wavFile?: string;
  timbre?: string;
  onlyScripts?: string[];
  kind?: VoiceKind;
}

export interface PackCheckReport {
  timbre: string;
  scripts: DiscoveredScriptAudio[];
  androidPack?: ReturnType<typeof verifyAndroidOfflinePack>;
  sourceWarning?: string;
  failures: string[];
}

const info = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function shortDirectory(root: string): string | undefined {
  const nested = join(root, "android");
  const hasPart = (dir: string) => info(join(dir, "audio_manifest.json")) || info(join(dir, "audio_pcm.gz"));
  const android = info(nested);
  if (android && !android.isDirectory()) throw new Error("android/ 必须是普通目录，不能使用链接。");
  if (hasPart(root)) {
    if (android && hasPart(nested)) throw new Error("当前目录和 android/ 均有短口令文件，请单独指定一套。");
    return root;
  }
  return android ? nested : undefined;
}

function chooseTimbre(root: string, explicit?: string, declared?: string) {
  if (explicit !== undefined && !isValidTimbreId(explicit)) throw new Error(`非法音色标识「${explicit}」。`);
  if (explicit && declared && declared !== explicit) {
    throw new Error(`讲解音色 ${explicit} 与安卓短口令音色 ${declared} 不同，请核对音色包。`);
  }
  const name = basename(root).trim().toLowerCase();
  return declared ?? explicit ?? (isValidTimbreId(name) ? name : DEFAULT_TIMBRE);
}

export function inferPackTimbre(packDir: string, explicitTimbre?: string): string {
  const root = resolve(packDir);
  const dir = shortDirectory(root);
  if (!dir) return chooseTimbre(root, explicitTimbre);

  // 单独核讲解可跳过短口令 PCM，但不能把同一包改成另一个音色槽位。
  let declared: string | undefined;
  try {
    declared = readPackTimbre(join(dir, "audio_manifest.json"));
  } catch {
    // 缺件、损坏或没有有效标识时均要求本人指明音色。清单冲突另行核对。
  }
  if (!declared && !explicitTimbre) {
    throw new Error("无法从同包短口令清单核对音色。请修复 audio_manifest.json，或用 --timbre <音色> 明确指定讲解音色。");
  }
  return chooseTimbre(root, explicitTimbre, declared);
}

// 仅检查包内的来源标记。直接选中旧版 t022/official_yxsg/ 里的单稿时也认同一包的清单。
// 不按文件名、音色名猜测来源，来源不明的旧录音仍须本人复听和声明。
function sourceDirectories(root: string, relPath?: string): Set<string> {
  const dirs = new Set([root]);
  let dir = root;
  if (relPath) {
    for (const folder of dirname(relPath).split(sep)) {
      dir = join(dir, folder);
      dirs.add(dir);
    }
  }
  const base = basename(root) === "official_yxsg" ? dirname(root) : root;
  if (/^t\d+$/i.test(basename(base))) {
    dirs.add(base);
    dirs.add(dirname(base));
  }
  return dirs;
}

const assemblyHelp = "复用的短口令仅供本机复听，不能按本人录音发布。请回到原复听文件夹，打开「听辨.html」。";

// 不依赖选用记录中的许可字段。即使清单破损或在复听后才出现，也不能改走本人录音声明。
function hasAssemblyFiles(dir: string) {
  return ["assembly.json", "inventory.json", "selection.lock.json", "听辨.html"].some(name => info(join(dir, name)));
}

function sourceWarning(dirs: Set<string>): string | undefined {
  for (const dir of dirs) {
    if (hasAssemblyFiles(dir) || (/^(review|android)$/i.test(basename(dir)) && hasAssemblyFiles(dirname(dir)))) {
      return assemblyHelp;
    }
    for (const name of ["candidate.json", "MASTER_MANIFEST.json"]) {
      const path = join(dir, name);
      const st = info(path);
      if (!st) continue;
      try {
        if (!st.isFile() || st.size > 2 * 1024 * 1024) throw new Error();
        const m = JSON.parse(readFileSync(path, "utf8"));
        if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error();
        if (m.schema === "yangxia.voice-assembly/1") return assemblyHelp;
        if (name === "candidate.json" && (m.kind === "short" || m.kind === "explanation" ||
            /^yangxia\.voice-candidate/.test(m.schema) || m.allowPublish === false || m.proofOnly === true)) {
          return "这是本机候选，请用 voice:prepare inspect 核对。候选不能按本人录音发布。";
        }
        if ([m.source, m.sourceKind, m.pack, m.engine, m.renderer?.engine].some(value =>
          typeof value === "string" && /voxcpm|合成|^(synthetic|mixed|ai)$/i.test(value))) {
          return "清单标有合成音或混合来源，仅供本机校对，不能按本人录音发布。";
        }
      } catch {
        return `无法核对来源清单 ${name}，请检查原件后再试。当前仅可在本机校对。`;
      }
    }
  }
}

// 已有 /00 仍按原规范验收。只分析已核字节，不生成分段副本，也不把新候选的门槛套给旧录音。
const listenFor: Record<string, string> = {
  NO_SPEECH: "连续发声过短", LATE_START: "起声偏晚", INNER_PAUSE: "句中停顿较长",
  CLIPPING: "可能削波", ABRUPT_START: "起点突变", ABRUPT_END: "末点突变",
  WINDOW_TAIL: "尾音接近下一句", REPEATED_PCM: "可能重复朗读",
};

export function recordingHints({ spec, bytes }: DiscoveredScriptAudio): string[] {
  const byIssue = new Map<string, Set<number>>();
  const context: string[] = [];
  try {
    let first = 0;
    for (const [i, section] of spec.sections.entries()) {
      if (section.independent) first = i;
      const offset = spec.pcmOffset + section.start * VOICE_SAMPLE_RATE * 2;
      const pcm = new Int16Array((section.end - section.start) * VOICE_SAMPLE_RATE);
      for (let k = 0; k < pcm.length; k++) pcm[k] = bytes.readInt16LE(offset + k * 2);
      const { issues } = analyzeVoice(pcm, VOICE_SAMPLE_RATE, "explanation");
      if (issues.length && first < i) context.push(`第 ${i + 1} 段请从第 ${first + 1} 段起连听。`);
      for (const { code } of issues) {
        const hint = listenFor[code] ?? "建议核听原声";
        if (!byIssue.has(hint)) byIssue.set(hint, new Set());
        byIssue.get(hint)!.add(i + 1);
      }
    }
    return [...byIssue].map(([hint, sections]) => `第 ${[...sections].join("、")} 段${hint}。`).concat(context);
  } catch {
    return ["音质检查未完成，请对照原文完整复听。"];
  }
}

const MAX_WAV = 30 * 1024 * 1024;

export function assertOriginal(item: DiscoveredScriptAudio) {
  const warning = sourceWarning(item.sourceDirs);
  if (warning) throw new Error(warning);
  try {
    const file = info(item.filePath);
    if (file?.isFile() && file.size === item.bytes.length && readFileSync(item.filePath).equals(item.bytes)) return;
  } catch {
    // 读不到原件也不沿用上次的确认。
  }
  throw new Error(`${item.scriptId} 的本地文件已变化或无法读取，请重新预检和复听后再发布。`);
}

function walkWavFiles(rootDir: string): string[] {
  const results: string[] = [];
  const skipDirs = new Set(["raw_48k", "anchors", "previews", "mix", "cues", "relaxation", "android"]);
  function walk(dir: string, depth: number) {
    if (depth > 4) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory() && !skipDirs.has(entry.name)) walk(join(dir, entry.name), depth + 1);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".wav")) results.push(join(dir, entry.name));
    }
  }
  walk(rootDir, 0);
  return results;
}

function peekWavHeader(wavPath: string): Buffer {
  const fd = openSync(wavPath, "r");
  try {
    const buf = Buffer.alloc(128);
    return buf.subarray(0, readSync(fd, buf));
  } finally {
    closeSync(fd);
  }
}

function explanations(root: string, files: string[], opts: VoiceTarget): DiscoveredScriptAudio[] {
  const filter = opts.onlyScripts;
  if (filter) {
    if (!filter.length) throw new Error("--script 不能留空。");
    for (const s of filter) if (!getVoiceScript(s)) throw new Error(`--script 指定的稿本未在受控稿本表开放：${s}`);
  }
  const byScript = new Map<string, DiscoveredScriptAudio>();
  for (const filePath of files) {
    const relPath = relative(root, filePath);
    const st = info(filePath);
    if (!st?.isFile()) throw new Error(`找不到 WAV 普通文件：${relPath}`);
    const scriptId = inspectVoiceWavScriptId(peekWavHeader(filePath));
    if (!scriptId) continue; // 跳过 /01..07 分段原件或普通无标签预览 WAV
    if (!getVoiceScript(scriptId)) throw new Error(`发现未在受控稿本表开放的完整讲解 ${scriptId}（${relPath}）。`);
    if (filter && !filter.includes(scriptId)) continue;
    if (st.size > MAX_WAV) throw new Error(`完整讲解文件过大：${relPath}`);
    const bytes = readFileSync(filePath);
    const spec = validateVoiceWav(bytes, scriptId);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const existing = byScript.get(scriptId);
    if (existing && existing.sha256 !== sha256) {
      throw new Error(`同一音色包内存在两份内容不同的 ${scriptId} 完整稿：${existing.relPath} 与 ${relPath}`);
    }
    // 同字节只听一次，仍按所有副本的来源核对，避免扫描顺序掩盖合成标记。
    const sourceDirs = sourceDirectories(root, relPath);
    if (existing) {
      for (const dir of sourceDirs) existing.sourceDirs.add(dir);
    } else {
      byScript.set(scriptId, { scriptId, spec, sourceDirs, filePath, relPath, bytes, sha256 });
    }
  }
  if (filter) {
    const missing = filter.filter(s => !byScript.has(s));
    if (missing.length) throw new Error(`未找到 --script 指定的完整讲解稿：${missing.join("、")}`);
  }
  if (!byScript.size) {
    if (sourceWarning(sourceDirectories(root)) === assemblyHelp) throw new Error("复听材料没有可发布的本人讲解。");
    throw new Error("未找到带 /00 标记的完整讲解。分段或试听小样请先用 voice:prepare 整理。");
  }
  return [...byScript.values()].sort((a, b) => a.scriptId.localeCompare(b.scriptId));
}

/** 两栏独立核对，保留已核部分用于说明。只有选中项全部通过才可继续。 */
export function inspectVoiceTarget(opts: VoiceTarget): PackCheckReport {
  if (Boolean(opts.packDir) === Boolean(opts.wavFile)) {
    throw new Error("请指定 --pack <音色包目录> 或单个 <完整试听稿.wav> 文件（二选一）。");
  }
  if (opts.kind === "short" && (!opts.packDir || opts.onlyScripts)) {
    throw new Error("--kind short 只检查 --pack 目录，不能同时选择讲解文件或 --script。");
  }
  const file = opts.wavFile && resolve(opts.wavFile);
  const root = file ? dirname(file) : resolve(opts.packDir!);
  if (!info(root)?.isDirectory()) throw new Error(`找不到音色包普通目录：${root}`);
  const report: PackCheckReport = {
    timbre: !file && opts.kind === "explanation"
      ? inferPackTimbre(root, opts.timbre)
      : chooseTimbre(file ? DEFAULT_TIMBRE : root, opts.timbre),
    scripts: [],
    failures: [],
  };
  let shortFound = false;
  if (!file && opts.kind !== "explanation") {
    try {
      const dir = shortDirectory(root);
      if (dir) {
        shortFound = true;
        const manifest = join(dir, "audio_manifest.json"), pcm = join(dir, "audio_pcm.gz");
        if (!info(manifest) || !info(pcm)) throw new Error("请在同一目录补齐 audio_manifest.json 和 audio_pcm.gz。");
        const pack = verifyAndroidOfflinePack(manifest, pcm);
        report.timbre = chooseTimbre(root, opts.timbre, pack.timbre);
        report.androidPack = pack;
      } else if (opts.kind === "short") throw new Error("未找到短口令，请选择含 audio_manifest.json 和 audio_pcm.gz 的目录。");
    } catch (error) {
      report.failures.push(`[安卓短口令] ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (opts.kind !== "short") {
    try {
      const files = file ? [file] : walkWavFiles(root);
      if (files.length || opts.kind === "explanation" || opts.onlyScripts || (!shortFound && !report.failures.length)) {
        report.scripts = explanations(root, files, opts);
      }
    } catch (error) {
      report.failures.push(`[讲解] ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const dirs = sourceDirectories(root);
  for (const item of report.scripts) for (const dir of item.sourceDirs) dirs.add(dir);
  report.sourceWarning = sourceWarning(dirs);
  return report;
}

export function checkVoiceTarget(opts: VoiceTarget): PackCheckReport {
  const report = inspectVoiceTarget(opts);
  if (report.failures.length) throw new Error(report.failures.join("\n"));
  return report;
}
