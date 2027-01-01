// 使用仓库已安装的 Vite + Playwright 无头 Chromium，在真实 Web Audio OfflineAudioContext 中
// 原封不动执行 apps/sequencer 的 sounds.ts + voice-bank.ts（含 4 级 EQ 与限幅器，固定随机种子），
// 输出 22.05kHz 16-bit mono 离线音效（16 个打点与换气提示音）与全部 27 个可达词元语音包（及可选整词库）：
//   apps/android/app/src/main/assets/audio/audio_manifest.json
//   apps/android/app/src/main/assets/audio/audio_pcm.gz
//
// 可选参数：
//   --voice-manifest <cues_manifest.json>  使用预录短口令 WAV 替换 27 个词元并附加整词（phrase:*）
//   --preserve-cues                        复用仓库基线 audio_manifest.json / audio_pcm.gz 中经校验的 16 个提示音（逐字节不变）
//   --voice-pack <id>                      写入清单的语音包标识（如 female-voxcpm2-v1）
//   --timbre <id>                         明确音色标识，含短横线时须完整填写
//   --out-dir <dir>                        外置包必须单独指定输出目录，不得覆盖应用内置音源
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { parseVoiceRenderArgs, verifyAndroidOfflinePack } from "./android-voice-pack.ts";
import { TOKEN_SYLLABLES } from "../packages/course-core/src/voice.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const BASELINE_DIR = join(REPO_ROOT, "apps/android/app/src/main/assets/audio");
const TARGET_SR = 22050;
const CUE_IDS = [
  "cue_intro", "cue_count_321", "cue_count_go",
  "cue_up_bell", "cue_up_marimba", "cue_up_perc",
  "cue_hold", "cue_sub",
  "cue_rep", "cue_rep_last3", "cue_rep_final", "cue_rest_tick",
  "breath_action_inhale", "breath_action_exhale", "breath_rest_inhale", "breath_rest_exhale",
];
const REACHABLE_TOKENS = Object.keys(TOKEN_SYLLABLES).filter((k) => k !== "第");

function readWavPcm16Mono(buf) {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("需要标准 RIFF/WAVE 文件");
  }
  let sr = 0, ch = 0, bits = 0, off = 0, bytes = 0;
  for (let p = 12; p + 8 <= buf.length; ) {
    const tag = buf.toString("ascii", p, p + 4);
    const len = buf.readUInt32LE(p + 4);
    p += 8;
    if (p + len > buf.length) throw new Error("WAV 区块不完整");
    if (tag === "fmt ") {
      if (len < 16 || buf.readUInt16LE(p) !== 1) throw new Error("WAV 编码须为线性 PCM");
      ch = buf.readUInt16LE(p + 2);
      sr = buf.readUInt32LE(p + 4);
      bits = buf.readUInt16LE(p + 14);
    } else if (tag === "data") {
      off = p;
      bytes = len;
    }
    p += len + (len % 2);
  }
  if (ch !== 1 || bits !== 16 || !sr || !bytes || bytes % 2 !== 0 || off + bytes > buf.length) {
    throw new Error(`需要完整的 16 位单声道 PCM WAV（实际 sr=${sr}, ch=${ch}, bits=${bits}, bytes=${bytes}）`);
  }
  return { sampleRate: sr, pcm: buf.subarray(off, off + bytes) };
}

function resampleWavTo22kPcm(wavPath, scratchDir) {
  const src = readWavPcm16Mono(readFileSync(wavPath));
  if (src.sampleRate === TARGET_SR) {
    return { pcm: Buffer.from(src.pcm), samples: src.pcm.length / 2 };
  }
  if (process.platform === "darwin") {
    const tmpOut = join(scratchDir, `rs-${Math.random().toString(16).slice(2)}.wav`);
    try {
      execFileSync("afconvert", ["-f", "WAVE", "-d", `LEI16@${TARGET_SR}`, "-c", "1", "--src-quality", "127", wavPath, tmpOut]);
      const out = readWavPcm16Mono(readFileSync(tmpOut));
      if (out.sampleRate !== TARGET_SR) throw new Error(`重采样后采样率异常：${out.sampleRate}`);
      return { pcm: Buffer.from(out.pcm), samples: out.pcm.length / 2 };
    } finally {
      rmSync(tmpOut, { force: true });
    }
  }
  // 非 macOS 回退：线性抗混叠重采样
  const srcN = src.pcm.length / 2;
  const ratio = src.sampleRate / TARGET_SR;
  const dstN = Math.max(1, Math.round(srcN / ratio));
  const out = Buffer.alloc(dstN * 2);
  for (let i = 0; i < dstN; i++) {
    const pos = i * ratio;
    const k = Math.min(srcN - 1, Math.floor(pos));
    const next = Math.min(srcN - 1, k + 1);
    const frac = pos - k;
    const a = src.pcm.readInt16LE(k * 2);
    const b = src.pcm.readInt16LE(next * 2);
    const v = Math.round(a + (b - a) * frac);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i * 2);
  }
  return { pcm: out, samples: dstN };
}

function loadExistingCues() {
  const prevManifest = JSON.parse(readFileSync(join(BASELINE_DIR, "audio_manifest.json"), "utf8"));
  const prevPcm = gunzipSync(readFileSync(join(BASELINE_DIR, "audio_pcm.gz")));
  if (
    prevManifest.sampleRate !== TARGET_SR ||
    prevManifest.channels !== 1 ||
    prevManifest.bitDepth !== 16 ||
    createHash("sha256").update(prevPcm).digest("hex") !== prevManifest.pcmSha256
  ) {
    throw new Error("现有 audio_manifest.json / audio_pcm.gz 校验失败，无法复用原提示音");
  }
  const result = {};
  for (const id of CUE_IDS) {
    const e = prevManifest.entries?.[id];
    if (!e || e.category !== "cue" || !Number.isInteger(e.lengthSamples) || e.lengthSamples <= 0) {
      throw new Error(`现有音频包缺少提示音 ${id}`);
    }
    const start = e.offsetSamples * 2;
    const end = start + e.lengthSamples * 2;
    result[id] = { pcm: Buffer.from(prevPcm.subarray(start, end)), samples: e.lengthSamples, category: "cue" };
  }
  return result;
}

function resolveManifestWavPath(manifestPath, rawWavPath) {
  const local = resolve(dirname(resolve(manifestPath)), rawWavPath);
  if (existsSync(local)) return local;
  const relCandidate = join(dirname(resolve(manifestPath)), "wav_44k", basename(rawWavPath));
  if (existsSync(relCandidate)) return relCandidate;
  throw new Error(`找不到词元/整词 WAV 文件：${rawWavPath}（亦未找到同目录回退路径 ${relCandidate}）`);
}

function loadVoiceManifestClips(manifestPath, scratchDir) {
  const data = JSON.parse(readFileSync(manifestPath, "utf8"));
  const byToken = new Map();
  for (const item of data.items ?? []) {
    if (!item?.token || !item?.wav44Path) throw new Error("短口令清单缺少 token 或 wav44Path");
    if (byToken.has(item.token)) throw new Error("短口令条目重复：" + item.token);
    byToken.set(item.token, item);
  }
  const result = {};
  for (const token of REACHABLE_TOKENS) {
    const item = byToken.get(token);
    if (!item) throw new Error(`语音清单缺少可达词元：${token}`);
    const wavPath = resolveManifestWavPath(manifestPath, item.wav44Path);
    const { pcm, samples } = resampleWavTo22kPcm(wavPath, scratchDir);
    if (samples <= 0) throw new Error(`词元音频为空：${token}`);
    result["tok:" + token] = { pcm, samples, category: "voice" };
  }
  const reachableSet = new Set(REACHABLE_TOKENS);
  for (const item of data.items ?? []) {
    if (!item?.token || !item?.wav44Path || reachableSet.has(item.token)) continue;
    const wavPath = resolveManifestWavPath(manifestPath, item.wav44Path);
    const { pcm, samples } = resampleWavTo22kPcm(wavPath, scratchDir);
    if (samples <= 0) throw new Error(`整词音频为空：${item.token}`);
    result["phrase:" + item.token] = { pcm, samples, category: "phrase" };
  }
  return result;
}

async function renderViaChromium(tmpDir, includeVoices) {
  const { chromium } = await import("@playwright/test");
  const { build } = await import("vite");
  const entryPath = join(tmpDir, "entry.ts");
  writeFileSync(
    entryPath,
    `
import { TOKEN_SYLLABLES } from "${join(REPO_ROOT, "packages/course-core/src/voice.ts")}";
import { createMasterChain, scheduleBreathRhythmPluck, scheduleCueSound, scheduleVoiceWaveform } from "${join(REPO_ROOT, "apps/sequencer/src/audio/sounds.ts")}";
import { VoiceBank } from "${join(REPO_ROOT, "apps/sequencer/src/audio/voice-bank.ts")}";
import { SAMPLE_RATE } from "${join(REPO_ROOT, "apps/sequencer/src/audio/voice-synth.ts")}";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function floatToInt16Base64(f32: Float32Array): { b64: string; samples: number } {
  const threshold = 0.0005;
  let end = f32.length - 1;
  while (end > 220 && Math.abs(f32[end]) < threshold) end--;
  const trimmedLen = Math.min(f32.length, end + Math.floor(0.008 * ${TARGET_SR}));
  const bytes = new Uint8Array(trimmedLen * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < trimmedLen; i++) {
    let s = f32[i];
    if (!Number.isFinite(s)) s = 0;
    if (s > 0.95) s = 0.95 + 0.05 * Math.tanh((s - 0.95) / 0.05);
    else if (s < -0.95) s = -0.95 + 0.05 * Math.tanh((s + 0.95) / 0.05);
    const clamped = Math.max(-1, Math.min(1, s));
    view.setInt16(i * 2, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return { b64: btoa(bin), samples: trimmedLen };
}

async function renderClip(durationSec: number, scheduleFn: (ctx: OfflineAudioContext, master: GainNode) => void) {
  const sr44 = SAMPLE_RATE;
  const ctx44 = new OfflineAudioContext(1, Math.ceil(durationSec * sr44), sr44);
  const master = createMasterChain(ctx44);
  scheduleFn(ctx44, master);
  const rendered44 = await ctx44.startRendering();

  const len22 = Math.max(1, Math.ceil(rendered44.duration * ${TARGET_SR}));
  const ctx22 = new OfflineAudioContext(1, len22, ${TARGET_SR});
  const src = ctx22.createBufferSource();
  src.buffer = rendered44;
  src.connect(ctx22.destination);
  src.start(0);
  const rendered22 = await ctx22.startRendering();
  return floatToInt16Base64(rendered22.getChannelData(0));
}

(globalThis as any).__renderYangXiaAndroidAudio = async () => {
  const results: Record<string, { b64: string; samples: number; category: "cue" | "voice" }> = {};

  const cueDefs: { id: string; dur: number; fn: (ctx: OfflineAudioContext, dest: GainNode) => void }[] = [
    { id: "cue_intro", dur: 0.45, fn: (c, d) => scheduleCueSound(c, d, 0.01, "intro-cue", "bell", false, false) },
    { id: "cue_count_321", dur: 0.20, fn: (c, d) => scheduleCueSound(c, d, 0.01, "count-321", "bell", false, false) },
    { id: "cue_count_go", dur: 0.42, fn: (c, d) => scheduleCueSound(c, d, 0.01, "count-go", "bell", false, false) },
    { id: "cue_up_bell", dur: 0.16, fn: (c, d) => scheduleCueSound(c, d, 0.01, "up", "bell", false, false) },
    { id: "cue_up_marimba", dur: 0.16, fn: (c, d) => scheduleCueSound(c, d, 0.01, "up", "marimba", false, false) },
    { id: "cue_up_perc", dur: 0.16, fn: (c, d) => scheduleCueSound(c, d, 0.01, "up", "perc", false, false) },
    { id: "cue_hold", dur: 0.12, fn: (c, d) => scheduleCueSound(c, d, 0.01, "hold", "bell", false, false) },
    { id: "cue_sub", dur: 0.12, fn: (c, d) => scheduleCueSound(c, d, 0.01, "sub", "bell", false, false) },
    { id: "cue_rep", dur: 0.36, fn: (c, d) => scheduleCueSound(c, d, 0.01, "rep", "bell", false, false) },
    { id: "cue_rep_last3", dur: 0.36, fn: (c, d) => scheduleCueSound(c, d, 0.01, "rep", "bell", true, false) },
    { id: "cue_rep_final", dur: 0.85, fn: (c, d) => scheduleCueSound(c, d, 0.01, "rep", "bell", false, true) },
    { id: "cue_rest_tick", dur: 0.10, fn: (c, d) => scheduleCueSound(c, d, 0.01, "rest-tick", "bell", false, false) },
    { id: "breath_action_inhale", dur: 0.22, fn: (c, d) => scheduleBreathRhythmPluck(c, d, 0.01, "inhale", 1.0, false) },
    { id: "breath_action_exhale", dur: 0.18, fn: (c, d) => scheduleBreathRhythmPluck(c, d, 0.01, "exhale", 1.0, false) },
    { id: "breath_rest_inhale", dur: 0.36, fn: (c, d) => scheduleBreathRhythmPluck(c, d, 0.01, "inhale", 1.0, true) },
    { id: "breath_rest_exhale", dur: 0.36, fn: (c, d) => scheduleBreathRhythmPluck(c, d, 0.01, "exhale", 1.0, true) },
  ];

  for (const def of cueDefs) {
    const r = await renderClip(def.dur, def.fn);
    results[def.id] = { ...r, category: "cue" };
  }

  if (${includeVoices}) {
    const rng = mulberry32(20261124);
    const bank = new VoiceBank("warm", 60, rng);
    for (const tokenKey of Object.keys(TOKEN_SYLLABLES)) {
      if (tokenKey === "第") continue;
      const wave = bank.token(tokenKey);
      const dur = wave.length / SAMPLE_RATE + 0.08;
      const r = await renderClip(dur, (ctx, master) => {
        scheduleVoiceWaveform(ctx, master, 0.008, wave, 0.92);
      });
      results["tok:" + tokenKey] = { ...r, category: "voice" };
    }
  }
  return results;
};
`,
    "utf8",
  );

  const outBundleDir = join(tmpDir, "dist");
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: outBundleDir,
      lib: {
        entry: entryPath,
        name: "YangXiaAudioRenderer",
        formats: ["iife"],
        fileName: () => "bundle.js",
      },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<!doctype html><html><body></body></html>");
    await page.addScriptTag({ path: join(outBundleDir, "bundle.js") });
    const raw = await page.evaluate(() => globalThis.__renderYangXiaAndroidAudio());
    const out = {};
    for (const [id, item] of Object.entries(raw)) {
      out[id] = { pcm: Buffer.from(item.b64, "base64"), samples: item.samples, category: item.category };
    }
    return out;
  } finally {
    await browser.close();
  }
}

const opts = parseVoiceRenderArgs(process.argv.slice(2));
const tmpDir = mkdtempSync(join(tmpdir(), "yangxia-audio-bundle-"));
try {
  const combined = {};
  if (opts.voiceManifest) {
    Object.assign(combined, loadExistingCues());
    Object.assign(combined, loadVoiceManifestClips(opts.voiceManifest, tmpDir));
  } else {
    Object.assign(combined, await renderViaChromium(tmpDir, true));
  }

  const chunks = [];
  const entries = {};
  let sampleOffset = 0;
  let cueCount = 0;
  let voiceCount = 0;
  let phraseCount = 0;

  for (const [id, item] of Object.entries(combined)) {
    chunks.push(item.pcm);
    entries[id] = {
      offsetSamples: sampleOffset,
      lengthSamples: item.samples,
      category: item.category,
    };
    sampleOffset += item.samples;
    if (item.category === "cue") cueCount++;
    else if (item.category === "voice") voiceCount++;
    else if (item.category === "phrase") phraseCount++;
  }

  const rawPcm = Buffer.concat(chunks);
  const gzPcm = gzipSync(rawPcm, { level: 9 });
  const sha256 = createHash("sha256").update(rawPcm).digest("hex");

  const manifest = {
    schema: "yangxia.android-audio/1",
    sampleRate: TARGET_SR,
    channels: 1,
    bitDepth: 16,
    totalSamples: sampleOffset,
    totalDurationSec: Number((sampleOffset / TARGET_SR).toFixed(2)),
    cueCount,
    voiceCount,
    ...(phraseCount > 0 ? { phraseCount } : {}),
    ...(opts.voicePack ? { voicePack: opts.voicePack } : {}),
    ...(opts.timbre ? { timbre: opts.timbre } : {}),
    pcmSha256: sha256,
    entries,
  };

  const json = JSON.stringify(manifest, null, 2) + "\n";
  if (opts.voiceManifest) {
    const stagedManifest = join(tmpDir, "audio_manifest.json");
    const stagedPcm = join(tmpDir, "audio_pcm.gz");
    writeFileSync(stagedManifest, json);
    writeFileSync(stagedPcm, gzPcm);
    verifyAndroidOfflinePack(stagedManifest, stagedPcm, opts.timbre);
  }
  mkdirSync(opts.outDir, { recursive: true });
  writeFileSync(join(opts.outDir, "audio_manifest.json"), json, "utf8");
  writeFileSync(join(opts.outDir, "audio_pcm.gz"), gzPcm);

  console.log(
    `Rendered ${cueCount} cues + ${voiceCount} voice tokens` +
      (phraseCount ? ` + ${phraseCount} whole phrases` : "") +
      ` (${manifest.totalDurationSec}s @ ${TARGET_SR}Hz) -> ${opts.outDir}: raw ${(rawPcm.length / 1024).toFixed(1)} KB, gzip ${(gzPcm.length / 1024).toFixed(1)} KB`,
  );
  const msTokens = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "10_short", "百", "呼", "吸", "本组完成"];
  console.log(
    "mobile-speech.ts samples:",
    JSON.stringify(Object.fromEntries(msTokens.map((t) => [t, entries["tok:" + t]?.lengthSamples]))),
  );
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
