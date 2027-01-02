import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { verifyAndroidOfflinePack } from "../android-voice-pack.ts";
import { analyzeAssembly, buildAssemblyAudio } from "../voice-assembly-audio.ts";
import { canonicalVoiceJson } from "../voice-candidate-schema.ts";
import { pretty, sha } from "../voice-io.ts";
import { previewWav } from "../voice-pcm.ts";
import { baseline, createVoiceRequest } from "../voice-request.ts";
import { signal, syntheticRequest, syntheticWavs } from "./voice-assembly-fixture.ts";

describe("本机短口令核听与定稿分开", () => {
  it.each(["male", "female"] as const)("%s 核听仅输出 WAV，逐项保留原始摘要、真实帧位置与播放依赖", timbre => {
    const request = syntheticRequest(timbre);
    const wavs = syntheticWavs(request);
    wavs.set("tok:1", previewWav(Int16Array.from({ length: 4800 }, (_, i) => Math.round(2500 * Math.sin(i * .06))), 48000));
    const { clips, files, units, report } = analyzeAssembly(request, wavs);
    expect(report.requestSha256).toBe(sha(pretty(request)));
    expect(report.recognition).toBe("not-run");
    expect(report.measured).toHaveLength(76);
    expect(report.splices).toHaveLength(49);
    expect(report.splices.reduce((n, s) => n + s.itemIds.length - 1, 0)).toBe(91);
    expect(report.closing.checks).toBe(497);
    expect(report.closing.minTailMs).toBeGreaterThan(0);
    expect(report.closing.minGapMs).toBeGreaterThan(0);
    expect(files.size).toBe(76 + 49 + 21 + 1);
    expect(files.size).toBe(units.length);
    expect(() => canonicalVoiceJson(report)).not.toThrow();
    expect(report.measured.find(x => x.id === "tok:1")).toMatchObject({ inputRate: 48000, inputFrames: 4800, frames: 2205 });
    for (const m of report.measured) {
      expect(m.sourceSha256).toBe(sha(wavs.get(m.id)!));
      expect(m.pcmSha256).toBe(sha(previewWav(clips.get(m.id)!, 22050).subarray(44)));
    }
    for (const u of units) {
      const bytes = files.get(u.file)!;
      expect(u.file).toBe("review/" + u.id + ".wav");
      expect(u.sha256).toBe(sha(bytes));
      expect(bytes.readUInt32LE(24)).toBe(22050);
      expect(bytes.toString("ascii", 36, 40)).toBe("data");
      expect(bytes.readUInt32LE(40)).toBe(bytes.length - 44);
      expect(u.durationMs).toBe(Math.round((bytes.length - 44) * 500 / 22050));
    }
    const seq = files.get("review/sequence.wav")!;
    let cursor = 0;
    for (const [i, span] of report.sequence.entries()) {
      expect(span.id).toBe(request.items[i].id);
      expect(span.startFrame).toBe(cursor + (i ? 11025 : 0));
      const part = seq.subarray(44 + 2 * span.startFrame, 44 + 2 * span.endFrame);
      expect(part.equals(files.get("review/" + span.unitId + ".wav")!.subarray(44))).toBe(true);
      cursor = span.endFrame;
    }
    expect(44 + cursor * 2).toBe(seq.length);
    expect(report.sequence).toHaveLength(76);
  });

  it("明示不收全部整句，连听按 76 个位置呈现；缺少必要词时拒绝借整句补词", () => {
    const request = syntheticRequest(), wavs = syntheticWavs(request);
    const short = new Map([...wavs].filter(([k]) => k.startsWith("tok:")));
    const { clips, report, units } = analyzeAssembly(request, short);
    expect(clips.size).toBe(27);
    expect(report.splices.every(x => x.selected)).toBe(true);
    expect(report.sequence[27]).toMatchObject({ id: "phrase:11", unitId: "splice-28" });
    expect(report.closing.checks).toBe(4 * 71);
    expect(units.find(u => u.id === "context-teens-pack")?.itemIds).toEqual(
      ["tok:10", "tok:10_short", "tok:1", "tok:2", "tok:3"]);
    wavs.delete("tok:10_short");
    expect(() => analyzeAssembly(request, wavs)).toThrow(/必需词元 tok:10_short/);
  });

  it("核听不伪造选版及识别记录，重复 PCM、音量跳变、首尾和满幅告警须随本次数据返回", () => {
    const request = syntheticRequest(), wavs = syntheticWavs(request);
    wavs.set("tok:呼", wavs.get("tok:吸")!);
    wavs.set("tok:0", signal(4400, 0, 360));
    wavs.set("tok:4", previewWav(new Int16Array(4500).fill(32767), 44100));
    const { report } = analyzeAssembly(request, wavs);
    expect(report.issues.filter(i => i.code === "IDENTICAL_PCM").map(i => i.id)).toEqual(["tok:呼", "tok:吸"]);
    expect(report.issues.some(i => i.id === "tok:0" && i.code === "VOLUME_JUMP")).toBe(true);
    expect(report.issues.filter(i => i.id === "tok:4").map(i => i.code)).toEqual(
      expect.arrayContaining(["CLIPPING", "ABRUPT_START", "ABRUPT_END"]));
    expect(report.issues.some(i => i.id === "phrase:14" && i.code === "SPLICE_CLIPPING")).toBe(true);
    expect(report.issues.every(i => !("take" in i))).toBe(true);
    expect(() => canonicalVoiceJson(report)).not.toThrow();
  });

  it("短十缩短十六帧，25 条拼读必须重算，两句从余 15 帧变为超 1 帧", () => {
    const request = syntheticRequest(), wavs = syntheticWavs(request);
    // 只有长度取边界值，声音均为合成波形。
    for (const [id, n] of Object.entries({ "tok:10_short": 4006, "tok:1": 4874, "tok:4": 6219,
      "phrase:11": 8600, "phrase:14": 9945 })) wavs.set(id, signal(n * 2));
    const a = analyzeAssembly(request, wavs);
    expect(a.report.splices.filter(s => s.itemIds.includes("tok:10_short"))).toHaveLength(25);
    for (const r of a.report.measured.filter(x => x.id === "phrase:11" || x.id === "phrase:14")) {
      expect(r.maxFrames - r.frames).toBe(15);
    }
    wavs.set("tok:10_short", signal(3991 * 2));
    const b = analyzeAssembly(request, wavs);
    expect(b.report.splices.filter((s,i) => a.report.splices[i].pcmSha256 !== s.pcmSha256)).toHaveLength(25);
    expect(b.report.measured.find(x => x.id === "phrase:11")!.maxFrames).toBe(8600);
    wavs.set("tok:10_short", signal(3990 * 2));
    expect(() => analyzeAssembly(request, wavs)).toThrow(/phrase:11.*8600.*8599/);
    wavs.delete("phrase:11");
    expect(() => analyzeAssembly(request, wavs)).toThrow(/phrase:14.*9945.*9944/);
    wavs.delete("phrase:14");
    const c = analyzeAssembly(request, wavs);
    expect(c.report.splices.filter(s => s.selected).map(s => s.id)).toEqual(["phrase:11", "phrase:14"]);
    expect(c.report.sequence[27].unitId).toBe("splice-28");
  });

  it("拒绝首批、旧合读、错基准、不属于任务的条目及伪装成整句的坏件", () => {
    const r = syntheticRequest(), wavs = syntheticWavs(r);
    const proof = createVoiceRequest({ kind: "short", timbre: "male", anchorRevision: r.anchorRevision });
    expect(() => analyzeAssembly(proof, wavs)).toThrow(/完整短口令/);
    expect(() => analyzeAssembly({ ...r, baselinePcmSha256: "a".repeat(64) }, wavs)).toThrow();
    expect(() => analyzeAssembly({ ...r, timbre: "female" }, wavs)).toThrow();
    const bad = structuredClone(r);
    bad.items.at(-1)!.text = "2，呼";
    expect(() => analyzeAssembly(bad, wavs)).toThrow();
    for (const id of ["cue_rep", "tok:第", "phrase:1，吸", "phrase:99", "T022-r1/01"]) {
      expect(() => analyzeAssembly(r, new Map(wavs).set(id, signal(2400)))).toThrow(/任务以外/);
    }
    wavs.set("phrase:27", Buffer.from("fake"));
    expect(() => analyzeAssembly(r, wavs)).toThrow(/phrase:27/);
    wavs.set("phrase:27", signal(4000, 3, 0));
    expect(() => analyzeAssembly(r, wavs)).toThrow(/phrase:27.*有效样点 0 个/);
    wavs.set("tok:10_short", signal(4079 * 2 + 1));
    expect(() => analyzeAssembly(r, wavs)).toThrow(/tok:10_short.*4080.*4079/);
  });

  it.each(["male", "female"] as const)("%s 仅合成样品，两次独立重建逐字节相同，原提示音和各条位置均可回读", timbre => {
    const r = syntheticRequest(timbre);
    const dir = mkdtempSync(join(tmpdir(), "assembly-synthetic-"));
    try {
      function build(reverse: boolean) {
        const wavs = syntheticWavs(r);
        wavs.delete("phrase:27"); // 两次选择相同，输入次序不同。
        const a = analyzeAssembly(r, reverse ? new Map([...wavs].reverse()) : wavs);
        const files = buildAssemblyAudio(r, reverse ? new Map([...a.clips].reverse()) : a.clips);
        expect([...files.keys()]).toEqual(["android/audio_manifest.json", "android/audio_pcm.gz"]);
        return { ...a, output: files };
      }
      const a = build(false), b = build(true);
      expect(a.report).toEqual(b.report);
      expect(a.units).toEqual(b.units);
      const data = a.output.get("android/audio_pcm.gz")!, manifest = a.output.get("android/audio_manifest.json")!;
      expect(data.equals(b.output.get("android/audio_pcm.gz")!)).toBe(true);
      expect(manifest.equals(b.output.get("android/audio_manifest.json")!)).toBe(true);
      const parsed = JSON.parse(manifest.toString());
      expect(parsed).toMatchObject({ timbre, cueCount: 16, voiceCount: 27, phraseCount: 48 });
      expect(Object.keys(parsed.entries)).toHaveLength(91);
      expect(parsed.entries["phrase:27"]).toBeUndefined();
      const pcm = gunzipSync(data);
      expect(sha(pcm)).toBe(parsed.pcmSha256);
      let cursor = 0;
      for (const [id, entry] of Object.entries(parsed.entries) as [string, { lengthSamples: number; offsetSamples: number }][]) {
        expect(entry.offsetSamples).toBe(cursor);
        if (a.clips.has(id)) expect(sha(pcm.subarray(cursor*2, (cursor+entry.lengthSamples)*2)))
          .toBe(a.report.measured.find(m => m.id === id)!.pcmSha256);
        else expect(baseline.entries[id].category).toBe("cue");
        cursor += entry.lengthSamples;
      }
      expect(cursor * 2).toBe(pcm.length);
      const names = [join(dir, "audio_manifest.json"),join(dir, "audio_pcm.gz")];
      writeFileSync(names[0], manifest); writeFileSync(names[1], data);
      expect(verifyAndroidOfflinePack(names[0], names[1], timbre)).toMatchObject({ phraseCount: 48, voiceCount: 27, cueCount: 16 });
      const clips = new Map(a.clips);
      clips.set("tok:吸", new Int16Array(2400));
      expect(() => buildAssemblyAudio(r, clips)).toThrow(/tok:吸/);
      clips.delete("tok:吸");
      expect(() => buildAssemblyAudio(r, clips)).toThrow(/必需词元/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
