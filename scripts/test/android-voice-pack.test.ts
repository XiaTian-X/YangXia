import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkOutputDirectory, parseVoiceRenderArgs, readPackTimbre, stageAndroidVoicePack, verifyAndroidOfflinePack } from "../android-voice-pack.ts";
import { mobileSpeechSeconds } from "../../packages/course-core/src/mobile-speech.ts";
import { separateGroupEndings } from "../../packages/course-core/src/speech.ts";
import type { TimelineEvent } from "../../packages/course-core/src/timeline.ts";

const base = resolve("apps/android/app/src/main/assets/audio");
const raw = gunzipSync(readFileSync(join(base, "audio_pcm.gz")));
const source = readFileSync(join(base, "audio_manifest.json"), "utf8");
type Segment = { offsetSamples: number; lengthSamples: number; category: string };
let tmp: string, manifest: string, pcm: string;
const check = (timbre?: string) => verifyAndroidOfflinePack(manifest, pcm, timbre);
const segments = () => JSON.parse(source).entries as Record<string, Segment>;
function clip(key: string): Buffer {
  const e = segments()[key];
  return raw.subarray(2 * e.offsetSamples, 2 * (e.offsetSamples + e.lengthSamples));
}
function pack(replace: Record<string, Buffer> = {}, fields: Record<string, unknown> = {}) {
  const parts = { ...Object.fromEntries(Object.keys(segments()).map(k => [k, clip(k)])), ...replace };
  const entries: Record<string, Segment> = {};
  let offsetSamples = 0;
  for (const [key, bytes] of Object.entries(parts)) {
    const lengthSamples = bytes.length / 2;
    entries[key] = { category: segments()[key]?.category ?? "phrase", offsetSamples, lengthSamples };
    offsetSamples += lengthSamples;
  }
  const data = Buffer.concat(Object.values(parts));
  const m = { ...JSON.parse(source), voicePack: "warm-female-v1", timbre: "warm-female", entries,
    totalSamples: offsetSamples, pcmSha256: createHash("sha256").update(data).digest("hex"),
    phraseCount: Object.keys(entries).length - 43, ...fields };
  writeFileSync(manifest, JSON.stringify(m));
  writeFileSync(pcm, gzipSync(data));
  return m;
}
// 负例也只指向隔离副本，避免未来保护意外失效时碰到源码资产。
function sandbox() {
  for (const file of ["scripts/android-voice-pack.ts", "scripts/render-android-audio.mjs", "packages/course-core/src/voice.ts",
    "apps/android/app/src/main/assets/audio/audio_manifest.json", "apps/android/app/src/main/assets/audio/audio_pcm.gz"]) {
    const to = join(tmp, file);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(resolve(file), to);
  }
  return join(tmp, "apps/android/app/src/main/assets/audio");
}
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "yx-android-pack-"));
  manifest = join(tmp, "audio_manifest.json");
  pcm = join(tmp, "audio_pcm.gz");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("Android 外置课中口令与 Gradle、发布预检共用边界", () => {
  it("从基线核 27 词元、16 原提示音和可选整词，尊重显式含短横线的音色", () => {
    pack({ "phrase:15": clip("tok:5") });
    expect(readPackTimbre(manifest)).toBe("warm-female");
    expect(check("warm-female")).toMatchObject({ voiceCount: 27, cueCount: 16, phraseCount: 1 });
    expect(() => check("warm")).toThrow(/不一致/);
    pack({}, { timbre: undefined });
    expect(check().timbre).toBe("warm");
    pack({}, { timbre: undefined, voicePack: undefined });
    expect(() => check()).toThrow(/指明 timbre/);
    for (const t of [null, "null", "Bad", "a/b", 2]) {
      pack({}, { timbre: t });
      expect(() => check()).toThrow(/音色/);
    }
  });
  it("十的合成超窗导致两声一起被拒，装包前就拦住；同一组原声仍过", () => {
    const e = { time: 0, voice: "10，本组完成", isSetFinalRep: true, cueType: "rep" } as TimelineEvent;
    separateGroupEndings([e, { time: 1.95 } as TimelineEvent], t => mobileSpeechSeconds(t, 60));
    expect(Math.round(e.voice2!.delay * 22050)).toBe(11074);
    expect(clip("tok:10").length / 2).toBe(6664);
    pack({ "tok:10": Buffer.alloc(12000 * 2, 24) });
    expect(() => check()).toThrow(/tok:10.*预算/);
    pack();
    expect(check().voiceCount).toBe(27);
  });
  it("末五秒数字、吸呼、完成词和整句均按原长或拼接窗口验，不截字、不提速", () => {
    for (const id of ["tok:3", "tok:呼", "tok:吸", "tok:本组完成"]) {
      pack({ [id]: Buffer.concat([clip(id), Buffer.alloc(2)]) });
      expect(() => check()).toThrow(/时长预算/);
    }
    pack({ "phrase:15": Buffer.concat([clip("tok:10_short"), clip("tok:5")]) });
    expect(() => check()).toThrow(/拼接时长/);
    pack({ "phrase:随意": clip("tok:2") });
    expect(() => check()).toThrow(/整句/);
  });
  it("起声迟到、单个非零采样点、静音和擅改提示音均拒绝", () => {
    const delayed = Buffer.from(clip("tok:3"));
    delayed.fill(0, 0, 2 * 3000);
    pack({ "tok:3": delayed });
    expect(() => check()).toThrow(/起声/);
    const silent = Buffer.alloc(8000);
    for (const value of [0, 2000]) {
      silent.writeInt16LE(value, 300);
      pack({ "tok:3": silent });
      expect(() => check()).toThrow(/有效发声/);
    }
    pack({ cue_intro: Buffer.alloc(clip("cue_intro").length) });
    expect(() => check()).toThrow(/提示音/);
  });
  it("错误键名、字段套错层、仅旧位深、非整数、空隙和校验错配均拒绝", () => {
    const entries = segments();
    entries["tok:wrong"] = entries["tok:3"];
    delete entries["tok:3"];
    for (const extra of [{ entries }, { entries: undefined, nested: { entries: segments() } },
      { bitDepth: undefined, bitsPerSample: 16 }, { pcmSha256: "0".repeat(64) },
      { totalSamples: 2 }, { phraseCount: 0.1 }]) {
      pack({}, extra);
      expect(() => check()).toThrow();
    }
    const bad = segments();
    bad["tok:3"].offsetSamples++;
    pack({}, { entries: bad });
    expect(() => check()).toThrow(/空隙/);
  });
  it("Gradle 调用只交两件已核资产，不复制其他本地字段，误传入口失败", () => {
    pack({}, { privateNote: "仅为合成标记" });
    const dest = join(tmp, "stage");
    sandbox();
    const result = spawnSync(process.execPath, ["scripts/android-voice-pack.ts", "--stage", tmp, dest],
      { cwd: tmp, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const output = join(dest, "audio_manifest.json");
    expect(JSON.parse(readFileSync(output, "utf8"))).not.toHaveProperty("privateNote");
    expect(verifyAndroidOfflinePack(output, join(dest, "audio_pcm.gz")).timbre).toBe("warm-female");
    expect(() => stageAndroidVoicePack(tmp, tmp)).toThrow(/覆盖输入/);
    expect(() => stageAndroidVoicePack(tmp, base)).toThrow(/内置 assets/);
    pack({}, { timbre: undefined, voicePack: undefined });
    expect(() => stageAndroidVoicePack(tmp, dest)).toThrow(/指明 timbre/);
    pack({}, { bitsPerSample: 16, bitDepth: undefined });
    expect(() => stageAndroidVoicePack(tmp, dest)).toThrow(/bitDepth/);
  });
  it("从内置 27 条原声的临时 WAV 副本打包，原时长原音色可用，16 个提示音逐字节不变", () => {
    sandbox();
    const items = Object.keys(segments()).filter(k => k.startsWith("tok:")).map((key, i) => {
      const pcm = clip(key);
      const h = Buffer.alloc(44);
      h.write("RIFF", 0);
      h.writeUInt32LE(36 + pcm.length, 4);
      h.write("WAVEfmt ", 8);
      h.writeUInt32LE(16, 16);
      h.writeUInt16LE(1, 20);
      h.writeUInt16LE(1, 22);
      h.writeUInt32LE(22050, 24);
      h.writeUInt32LE(44100, 28);
      h.writeUInt16LE(2, 32);
      h.writeUInt16LE(16, 34);
      h.write("data", 36);
      h.writeUInt32LE(pcm.length, 40);
      const wav44Path = i + ".wav";
      writeFileSync(join(tmp, wav44Path), Buffer.concat([h, pcm]));
      return { token: key.slice(4), wav44Path };
    });
    const target = join(tmp, "packed");
    const run = () => spawnSync(process.execPath, ["scripts/render-android-audio.mjs", "--voice-manifest", "words.json",
      "--timbre", "warm-female", "--voice-pack", "warm-female-v1", "--out-dir", target], { cwd: tmp, encoding: "utf8" });
    writeFileSync(join(tmp, "words.json"), JSON.stringify({ items }));
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    const m = join(target, "audio_manifest.json"), bytes = join(target, "audio_pcm.gz");
    expect(verifyAndroidOfflinePack(m, bytes, "warm-female").timbre).toBe("warm-female");
    const next = JSON.parse(readFileSync(m, "utf8"));
    const packed = gunzipSync(readFileSync(bytes));
    for (const key of Object.keys(segments())) {
      const part = next.entries[key];
      expect(packed.subarray(part.offsetSamples * 2, (part.offsetSamples + part.lengthSamples) * 2).equals(clip(key))).toBe(true);
    }
    writeFileSync(join(tmp, "words.json"), JSON.stringify({ items: items.concat(items[0]) }));
    expect(run().stderr).toContain("条目重复");
  });
  it("外置渲染不得隐式覆盖基线，缺参和目录链接同样拒绝", () => {
    const render = ["--voice-manifest", join(tmp, "fake.json"), "--timbre", "test"];
    for (const more of [[], ["--out-dir"], ["--out-dir", base]]) {
      expect(() => parseVoiceRenderArgs([...render, ...more])).toThrow(/--out-dir|内置 assets/);
    }
    for (const args of [["--voice-pack", "female-v1"], ["--timbre", "coach"], ["--voice-manifest"], ["--voice-pack"]]) {
      expect(() => parseVoiceRenderArgs(args)).toThrow(/需配合|缺少参数值/);
    }
    symlinkSync(base, join(tmp, "point-to-base"), "dir");
    expect(() => checkOutputDirectory(join(tmp, "point-to-base", "new"))).toThrow(/内置 assets/);
    mkdirSync(join(tmp, "linked-file"));
    symlinkSync(manifest, join(tmp, "linked-file", "audio_manifest.json"));
    expect(() => checkOutputDirectory(join(tmp, "linked-file"))).toThrow(/链接/);
  });
});
