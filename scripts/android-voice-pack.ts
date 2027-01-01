// CLI、离线渲染和 Android 外置短口令包共用。这里不读取档案，不接触受控长讲解。
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { voiceTokens } from "../packages/course-core/src/voice.ts";

const BASE = new URL("../apps/android/app/src/main/assets/audio/", import.meta.url);
const RATE = 22050;
const MAX_BYTES = 64 * 1024 * 1024;
type Entry = { offsetSamples: number; lengthSamples: number; category: "cue" | "voice" | "phrase" };
type Manifest = {
  schema: string; sampleRate: number; channels: number; bitDepth: number;
  cueCount: number; voiceCount: number; phraseCount?: number; totalSamples: number;
  totalDurationSec?: number; voicePack?: string; timbre?: string; pcmSha256: string;
  entries: Record<string, Entry>;
};
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error("Android 外置语音包：" + message);
}

export function checkOutputDirectory(dir: string) {
  // 解析已存在的父目录，防止输出经目录链接返回内置资产或覆盖文件链接的目标。
  function canonical(path: string): string {
    if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync(path);
    return join(canonical(dirname(path)), basename(path));
  }
  const out = canonical(resolve(dir));
  const assets = realpathSync(fileURLToPath(new URL("../", BASE)));
  check(out !== assets && !out.startsWith(assets + sep), "外置声音不能写入内置 assets");
  for (const name of ["audio_manifest.json", "audio_pcm.gz"]) {
    const info = lstatSync(join(out, name), { throwIfNoEntry: false });
    check(!info || (info.isFile() && info.nlink === 1), "输出文件不得为链接或特殊文件");
  }
}

export function parseVoiceRenderArgs(argv: string[]) {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (values.has(a)) throw new Error("重复参数 " + a);
    if (a === "--preserve-cues") values.set(a, "true");
    else if (["--voice-manifest", "--voice-pack", "--timbre", "--out-dir"].includes(a)) {
      const value = argv[++i];
      if (!value?.trim() || value.startsWith("--")) throw new Error(a + " 缺少参数值");
      values.set(a, value);
    } else throw new Error("未知参数 " + a);
  }
  const voiceManifest = values.get("--voice-manifest");
  const voicePack = values.get("--voice-pack");
  const outDir = values.has("--out-dir") ? resolve(values.get("--out-dir")!) : fileURLToPath(BASE);
  const timbre = packTimbre({ voicePack, timbre: values.get("--timbre") });
  if (voiceManifest) {
    if (!values.has("--out-dir")) throw new Error("使用外置声音时必须明确指定 --out-dir");
    checkOutputDirectory(outDir);
    if (!timbre) throw new Error("请用 --timbre 指明音色");
  } else if (voicePack || timbre || values.has("--preserve-cues")) {
    throw new Error("外置包参数需配合 --voice-manifest 使用");
  }
  return { voiceManifest, voicePack, timbre, outDir };
}

function readFile(path: string, limit: number) {
  const info = lstatSync(path);
  check(info.isFile() && info.size > 0 && info.size <= limit, "缺少普通文件或大小异常：" + basename(path));
  return readFileSync(path);
}

function loadManifest(path: string): Manifest {
  const m = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFile(path, 2 * 1024 * 1024)));
  check(m && typeof m === "object" && !Array.isArray(m), "清单须是 JSON 对象");
  return m;
}

export function packTimbre(m: { voicePack?: string; timbre?: string }): string | undefined {
  if (m.voicePack !== undefined) {
    check(typeof m.voicePack === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(m.voicePack), "voicePack 标识无效");
  }
  // 旧包按约定只读前缀。新包的显式音色名允许短横线，损坏时不得悄悄改用前缀。
  const t = m.timbre === undefined ? m.voicePack?.split("-")[0].toLowerCase() : m.timbre;
  if (t === undefined) return;
  check(typeof t === "string" && t !== "null" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(t), "timbre 音色标识无效");
  return t;
}

export function readPackTimbre(manifestPath: string): string | undefined {
  return packTimbre(loadManifest(manifestPath));
}

// 只拦全静音、脉冲、极弱噪声及迟到起声。技术检查不证明发音或内容正确。
function checkSignal(pcm: Buffer, id: string) {
  const n = pcm.length / 2;
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i * 2)));
  const threshold = Math.max(100, peak * 0.01);
  let first = n, active = 0;
  for (let i = 0; i < n; i++) {
    if (Math.abs(pcm.readInt16LE(i * 2)) < threshold) continue;
    first = Math.min(first, i);
    active++;
  }
  check(active >= RATE * 0.02, id + " 全静音或有效发声不足");
  check(first <= RATE * 0.1, id + " 起声超过 100 毫秒");
}

function verify(manifestPath: string, pcmPath: string, expectedTimbre?: string) {
  const m = loadManifest(manifestPath);
  const timbre = packTimbre(m);
  check(timbre !== undefined, "请指明 timbre 或可识别的旧版 voicePack 音色");
  if (expectedTimbre !== undefined) check(timbre === expectedTimbre, "音色与发布选择不一致，请明确 timbre");
  check(m.schema === "yangxia.android-audio/1" && m.sampleRate === RATE && m.channels === 1 &&
    m.bitDepth === 16 && !("bitsPerSample" in m), "须为第 1 版 22050Hz 单声道 bitDepth=16");
  const compressed = readFile(pcmPath, MAX_BYTES);
  const pcm = gunzipSync(compressed, { maxOutputLength: MAX_BYTES });
  check(hash(pcm) === m.pcmSha256, "pcmSha256 校验失败");
  check(Number.isSafeInteger(m.totalSamples) && m.totalSamples * 2 === pcm.length, "总采样点数不符");
  const base: Manifest = JSON.parse(readFileSync(new URL("audio_manifest.json", BASE), "utf8"));
  const original = gunzipSync(readFileSync(new URL("audio_pcm.gz", BASE)));
  check(hash(original) === base.pcmSha256, "内置基线损坏");
  const phraseCount = m.phraseCount === undefined ? 0 : m.phraseCount;
  check(m.cueCount === 16 && m.voiceCount === 27 && Number.isSafeInteger(phraseCount) && phraseCount >= 0 &&
    m.entries && !Array.isArray(m.entries) && typeof m.entries === "object" &&
    Object.keys(m.entries).length === 43 + phraseCount, "清单 entries 或分类数不符");
  for (const id of Object.keys(base.entries)) {
    check(Object.hasOwn(m.entries, id), "缺少必需条目 " + id);
  }
  const entries: Record<string, Entry> = {};
  const sorted = Object.entries(m.entries).sort(([, a], [, b]) => a?.offsetSamples - b?.offsetSamples);
  let cursor = 0;
  for (const [id, e] of sorted) {
    check(e && Number.isSafeInteger(e.offsetSamples) && e.offsetSamples === cursor &&
      Number.isSafeInteger(e.lengthSamples) && e.lengthSamples > 0 && cursor + e.lengthSamples <= m.totalSamples,
    id + " 条目越界、重叠或有空隙");
    const part = pcm.subarray(cursor * 2, (cursor + e.lengthSamples) * 2);
    const b = Object.hasOwn(base.entries, id) ? base.entries[id] : undefined;
    if (b) {
      check(e.category === b.category, id + " 类别不符");
      if (b.category === "cue") {
        check(part.equals(original.subarray(b.offsetSamples * 2, (b.offsetSamples + b.lengthSamples) * 2)),
          id + " 提示音必须与内置基线逐字节一致");
      } else {
        // 所有拍速下都不超过原词元，原双声延时、计时倒数及换气窗口才继续成立。
        check(e.lengthSamples <= b.lengthSamples, id + " 超出原拍时长预算 " + b.lengthSamples + " 个采样点");
        checkSignal(part, id);
      }
    } else {
      const tokens = id.startsWith("phrase:") ? voiceTokens(id.slice(7)) : null;
      check(e.category === "phrase" && tokens?.length, id + " 不是可播放的整句");
      const budget = tokens.reduce((n, t) => {
        const segment = m.entries["tok:" + t];
        check(segment && segment.category === "voice", id + " 缺少组成词元");
        return n + segment.lengthSamples - (n ? Math.min(Math.round(RATE * 0.012), Math.floor(Math.min(n, segment.lengthSamples) / 2)) : 0);
      }, 0);
      check(e.lengthSamples <= budget, id + " 超出拼接时长预算");
      checkSignal(part, id);
    }
    entries[id] = { offsetSamples: cursor, lengthSamples: e.lengthSamples, category: e.category };
    cursor += e.lengthSamples;
  }
  check(cursor === m.totalSamples, "存在未登记的采样点");
  const report = { manifestPath, voicePack: m.voicePack, timbre, cueCount: 16, voiceCount: 27,
    phraseCount, pcmBytes: pcm.length, pcmSha256: m.pcmSha256 };
  return { report, entries, compressed };
}

export function verifyAndroidOfflinePack(manifestPath: string, pcmPath: string, expectedTimbre?: string) {
  return verify(manifestPath, pcmPath, expectedTimbre).report;
}

// 由 Gradle 在独立的构建目录调用。仅写已核的字节及白名单字段，不再按原路径重新取件。
export function stageAndroidVoicePack(dir: string, dest: string) {
  checkOutputDirectory(dest);
  check(realpathSync(dir) !== (lstatSync(dest, { throwIfNoEntry: false }) && realpathSync(dest)), "不能覆盖输入目录");
  const { report, entries, compressed } = verify(join(dir, "audio_manifest.json"), join(dir, "audio_pcm.gz"));
  const { pcmBytes, pcmSha256, voicePack, timbre, cueCount, voiceCount, phraseCount } = report;
  const manifest = { schema: "yangxia.android-audio/1", sampleRate: RATE, channels: 1, bitDepth: 16,
    totalSamples: pcmBytes / 2, totalDurationSec: Number((pcmBytes / 2 / RATE).toFixed(2)),
    pcmSha256, voicePack, timbre, cueCount, voiceCount, phraseCount, entries };
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "audio_manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(join(dest, "audio_pcm.gz"), compressed);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, dir, dest, extra] = process.argv.slice(2);
  check(mode === "--stage" && dir && dest && extra === undefined, "仅支持 --stage <输入目录> <构建输出目录>");
  stageAndroidVoicePack(dir, dest);
}
