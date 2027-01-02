import { readFileSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { inspectShortPack } from "../voice-pack-media.ts";
import { inspectShortPcm, MAX_SHORT_MANIFEST, SHORT_COMPAT_ID } from "../voice-pack-fingerprint.ts";
import { pretty, sha } from "../voice-io.ts";
import { baseClips, shortPack } from "../voice-review.ts";
import { syntheticRequest, syntheticWavs } from "./voice-assembly-fixture.ts";
import { analyzeAssembly } from "../voice-assembly-audio.ts";
import { voiceTokens } from "../../packages/course-core/src/voice.ts";

function pack(clips: Map<string, Int16Array>, timbre = "male") {
  const out = new Map<string, Buffer>();
  shortPack(clips, timbre, out);
  const manifest = out.get("android/audio_manifest.json")!;
  const gzip = out.get("android/audio_pcm.gz")!;
  const pcm = gunzipSync(gzip);
  return { manifest, gzip, pcm, check: () => inspectShortPack(manifest, gzip, timbre) };
}

describe("在线短包 · 实物、内容和适配分开核对", () => {
  it("与安卓公开合成基线向量一致。重排、改压缩级别和 JSON 外观不构成新口令", async () => {
    const clips = baseClips(), original = pack(clips), a = original.check();
    expect(a).toMatchObject({ compatId: SHORT_COMPAT_ID, phraseCount: 0,
      contentId: "033f84fe912f70b165de11e6a78fa5b5001f0423aea5b7770b4b1caf5e3847e6" });
    const moved = pack(new Map([...clips].reverse()));
    const gz = gzipSync(moved.pcm, { level: 1 });
    const compact = Buffer.from(JSON.stringify(JSON.parse(moved.manifest.toString())));
    const b = inspectShortPack(compact, gz, "male");
    expect(b.contentId).toBe(a.contentId);
    expect(b.compatId).toBe(a.compatId);
    expect(b.pcmSha256).not.toBe(a.pcmSha256);
    expect(b.manifestSha256).not.toBe(a.manifestSha256);
    expect(b.gzipSha256).not.toBe(a.gzipSha256);
    expect(b).toMatchObject(await inspectShortPcm(compact, moved.pcm, "male"));
    expect(pack(clips, "female").check().contentId).toBe(a.contentId);
    expect(() => inspectShortPack(compact, gz, "female")).toThrow(/音色/);
  });

  it.each(["male", "female"] as const)("合成 %s 全 49 句，核实拼读和双声音窗。少一句可回拼，错映射不能判重", async timbre => {
    const request = syntheticRequest(timbre);
    const { clips, report } = analyzeAssembly(request, syntheticWavs(request));
    expect(report.closing.checks).toBe(497);
    const bank = new Map([...baseClips(), ...clips]);
    const all = pack(bank, timbre);
    const first = all.check();
    expect(first.phraseCount).toBe(49);
    expect(first).toMatchObject(await inspectShortPcm(all.manifest, all.pcm, timbre));
    const swapped = Buffer.from(all.manifest.toString().replace("phrase:27", "save")
      .replace("phrase:70", "phrase:27").replace("save", "phrase:70"));
    const mapped = inspectShortPack(swapped, all.gzip, timbre);
    expect(mapped.contentId).not.toBe(first.contentId);
    expect(mapped.pcmSha256).toBe(first.pcmSha256);
    bank.delete("phrase:27");
    const subset = pack(bank, timbre).check();
    expect(subset.phraseCount).toBe(48);
    expect(subset.contentId).not.toBe(first.contentId);
    bank.delete("tok:10_short");
    expect(pack(bank, timbre).check).toThrow();
  });

  it("与 Android 对照 49 条整句，人声 ID 顺序以 UTF-8 计", async () => {
    const clips = baseClips();
    for (const { id } of syntheticRequest().items.slice(27)) clips.set(id, new Int16Array(500).fill(500));
    const p = pack(clips);
    const fingerprint = await inspectShortPcm(p.manifest, p.pcm, "male");
    expect(fingerprint.contentId).toBe("bb7e8eecfacfce60ba92d01458cd9033fda7c5ba07e445cf42305136729caa28");
    expect(p.check()).toMatchObject(fingerprint);
  });

  it("词表核对使用现有语义，所有句逐帧卡住累计淡接上限", () => {
    const bank = baseClips();
    for (const { id, text } of syntheticRequest().items.slice(27)) {
      const frames = voiceTokens(text)!.reduce((sum, token) => {
        const n = bank.get("tok:" + token)!.length;
        return sum + n - Math.min(265, Math.floor(Math.min(sum, n) / 2));
      }, 0);
      bank.set(id, new Int16Array(frames).fill(400));
    }
    expect(pack(bank).check().phraseCount).toBe(49);
    const id = "phrase:准备下一组";
    bank.set(id, new Int16Array(bank.get(id)!.length + 1).fill(400));
    expect(pack(bank).check).toThrow(/拼读预算/);
    bank.delete(id);
    for (const bad of ["phrase:1，吸", "phrase:2，呼", "phrase:休息 01 秒", "phrase:休息60秒", "phrase:077"]) {
      const badBank = new Map(bank).set(bad, new Int16Array(600).fill(400));
      expect(pack(badBank).check).toThrow();
    }
  });

  it("拒绝起声迟一帧、短一帧、替换提示音、错分类、未收齐和解压超限", () => {
    const clips = baseClips();
    const test = (frames: number, start = 0) =>
      pack(new Map(clips).set("tok:3", new Int16Array(start + frames).fill(500, start))).check;
    expect(test(441, 2205)).not.toThrow();
    expect(test(441, 2206)).toThrow();
    expect(test(440)).toThrow();
    expect(test(7108)).toThrow();
    const cue = clips.get("cue_hold")!.slice();
    cue[2]++;
    expect(pack(new Map(clips).set("cue_hold", cue)).check).toThrow(/提示音/);
    const { manifest, gzip, pcm } = pack(clips);
    const m = JSON.parse(manifest.toString());
    const bad = { ...m, pcmSha256: sha(Buffer.alloc(1)) };
    for (const input of [bad, { ...m, channels: "1" }, { ...m, bitsPerSample: 16 }, { ...m, timbre: null },
      { ...m, entries: { ...m.entries, "tok:3": { ...m.entries["tok:3"], category: "phrase" } } },
      { ...m, entries: { ...m.entries, "tok:3": m.entries["tok:1"] } }, { ...m, extra: "other" }]) {
      expect(() => inspectShortPack(pretty(input), gzip, "male")).toThrow();
    }
    expect(() => inspectShortPack(manifest, gzipSync(Buffer.concat([pcm, Buffer.alloc(1)])), "male")).toThrow();
    expect(() => inspectShortPack(manifest, gzip.subarray(0, 25), "male")).toThrow();
    expect(() => inspectShortPack(manifest, gzipSync(Buffer.alloc(8_000_001)), "male")).toThrow();
    expect(() => inspectShortPack(Buffer.alloc(MAX_SHORT_MANIFEST + 1), gzip, "male")).toThrow();
  });

  it("拒绝转义后重名和缺少新版音色身份的根索引", async () => {
    const { manifest, gzip, pcm } = pack(baseClips());
    const dup = Buffer.from('{"tim\\u0062re":"male",' + manifest.toString().slice(1));
    await expect(inspectShortPcm(dup, pcm, "male")).rejects.toThrow(/重复/);
    expect(() => inspectShortPack(dup, gzip, "male")).toThrow(/重复/);
    const root = readFileSync(new URL("../../apps/android/app/src/main/assets/audio/audio_manifest.json", import.meta.url));
    expect(() => inspectShortPack(root, gzip, "male")).toThrow(/音色/);
  });
});
