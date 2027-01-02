import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runVoicePrepare } from "../voice-prepare.ts";
import { inspectVoiceCandidate, packVoiceCandidate, readVoiceReview } from "../voice-candidate.ts";
import { assertReviewLayout, voiceManifestPayload, type VoiceCandidate, type VoiceKind } from "../voice-candidate-schema.ts";
import { pretty, readJson, sha } from "../voice-io.ts";
import { prepareResult } from "../voice-delivery.ts";
import { previewWav } from "../voice-pcm.ts";
import { readVoiceRequest, validateVoiceRequest, type RequestItem } from "../voice-request.ts";
import { inspectVoiceWavScriptId } from "../../apps/server/src/domain/voice-format.ts";
import { verifyAndroidOfflinePack } from "../android-voice-pack.ts";
import { voiceTokens } from "../../packages/course-core/src/voice.ts";
import { T022_R1_SPEC } from "../../apps/server/src/domain/voice-scripts.ts";

let root: string;
let req: string;
let out: string;
const run = (...args: string[]) => runVoicePrepare(args, () => {});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yx-voice-test-"));
  req = join(root, "task/request.json");
  out = join(root, "out");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function task(kind: VoiceKind, ...args: string[]) {
  expect(run("request", "--kind", kind, "--timbre", "male", "--anchor-revision", "male-voxcpm2-v1",
    "--out", join(root, "task"), ...args)).toBe(0);
  return readVoiceRequest(req);
}
function wave(seed: number, n = 4800, amplitude = 4000) {
  const samples = Int16Array.from({ length: n }, (_, i) => Math.round(amplitude * Math.sin((i + 1) * (seed + 1) * .03)));
  return previewWav(samples, 48000);
}
function deliver(n: number, create: (t: RequestItem, i: number) => Buffer | undefined = (_, i) => wave(i), revision = "v2") {
  const src = readVoiceRequest(req), dir = join(root, "session-" + n);
  mkdirSync(dir);
  src.request.items.forEach((item, i) => {
    const bytes = create(item, i);
    if (bytes) writeFileSync(join(dir, item.file), bytes);
  });
  prepareResult(src, dir, n, revision);
  return join(dir, "result.json");
}
const pack = (...results: string[]) => packVoiceCandidate({ request: req, out, results });
function alter(file: string, change: (v: any) => void) {
  const json = JSON.parse(readFileSync(file, "utf8"));
  change(json);
  writeFileSync(file, pretty(json));
}
function tamper(change: (v: VoiceCandidate) => void) {
  alter(join(out, "candidate.json"), c => {
    change(c);
    c.manifestDigest = sha(voiceManifestPayload(c));
  });
}

describe("本机制作与交接", () => {
  it("首批男声只交 8 个训练口令，十与短十分开，保留原始字节和版本", () => {
    const src = task("short");
    expect(src.request.items.map(r => r.id)).toEqual(["1", "2", "3", "10", "10_short", "吸", "呼", "本组完成"].map(k => "tok:" + k));
    expect(src.request.items.map(r => r.maxFrames)).toEqual([6434, 7001, 7107, 6664, 4079, 6667, 6653, 20354]);
    expect(src.request.items[5].anchor).toBe("M_B_coach(cc_flow_split)");
    expect(readFileSync(join(root, "task/request.sha256"), "utf8")).toContain(src.requestSha256);
    const result = deliver(1);
    const c = pack(result);
    expect(c).toMatchObject({ complete: false, proofOnly: true, readyCount: 8, requiredCount: 27, status: "incomplete", allowPublish: false });
    expect(c.reviewUnits.some(u => u.id === "context-ten")).toBe(true);
    expect(c.reviewUnits.some(u => u.id === "base-context-lead-two")).toBe(true);
    expect(c.reviewUnits.some(u => u.kind === "full")).toBe(false);
    expect(readdirSync(out)).not.toContain("android");
    expect(run("inspect", out, "--offline")).toBe(2);
    expect(pack(result)).toEqual(c);
    expect(() => run("result", "--request", req, "--dir", join(root, "session-1"), "--take", "1", "--revision", "v2")).toThrow(/已存在/);
  });

  it("第 2 段不可单独听，片段按固定窗顺序连听，不生产可上传整稿", () => {
    const src = task("explanation"), c = pack(deliver(1));
    expect(src.request.items.map(r => r.id)).toEqual(["01", "02", "05", "07"].map(k => "T022-r1/" + k));
    expect(c.reviewUnits.map(u => u.durationMs)).toEqual([18000, 5000, 6000, 30000]);
    expect(c.reviewUnits[0].itemIds).toEqual(["T022-r1/01", "T022-r1/02"]);
    expect(c.issues.filter(i => i.code === "TRANSCRIPT_UNAVAILABLE")).toHaveLength(4);
    expect(inspectVoiceWavScriptId(readVoiceReview(out, "sequence", c.manifestDigest))).toBeNull();
    expect(() => readVoiceReview(out, "item-2", c.manifestDigest)).toThrow();
    expect(() => readVoiceReview(out, "item-1", "0".repeat(64))).toThrow();
    tamper(m => { m.reviewUnits[0].itemIds = ["T022-r1/02"]; });
    expect(() => inspectVoiceCandidate(out)).toThrow();
  });

  it("第 1 段缺件时，第 2 段不能偷偷加入试听", () => {
    task("explanation");
    const c = pack(deliver(1, (_, i) => i ? wave(i) : undefined));
    expect(c.issues.map(i => i.code)).toEqual(expect.arrayContaining(["NEED_PREVIOUS", "MISSING"]));
    expect(c.reviewUnits.some(u => u.itemIds.includes("T022-r1/02"))).toBe(false);
  });

  it("首批补全不重交旧件，50 秒整稿七窗、末秒静音，PCM 与所选版本一致", () => {
    const src = task("explanation");
    const prior = deliver(1);
    run("request", "--extend", req, "--out", join(root, "full"));
    req = join(root, "full/request.json");
    const rest = deliver(2, (v,i) => !src.request.items.some(x => x.id === v.id) ? wave(i + 10) : undefined);
    const c = pack(prior, rest);
    expect(c).toMatchObject({ complete: true, proofOnly: false, requiredCount: 7, readyCount: 7,
      status: "needs-review", allowPublish: false });
    expect(c.reviewUnits.filter(u => u.kind === "item")).toHaveLength(6);
    const bytes = readVoiceReview(out, "full", c.manifestDigest);
    expect(bytes.length).toBe(4410044);
    expect(inspectVoiceWavScriptId(bytes)).toBeNull();
    for (const w of T022_R1_SPEC.sections) {
      const start = 44 + w.start * 88200;
      expect(bytes.subarray(start, start + 8820).some(Boolean)).toBe(true);
      expect(bytes.subarray(start + 8820, 44 + w.end * 88200).some(Boolean)).toBe(false);
    }
    expect(bytes.subarray(44 + 49 * 88200).some(Boolean)).toBe(false);
    const broken = structuredClone(c);
    broken.reviewUnits.at(-1)!.itemIds.splice(3, 1);
    expect(() => assertReviewLayout(broken)).toThrow();
    tamper(m => { m.reviewUnits[0].durationMs = 6000; });
    expect(() => inspectVoiceCandidate(out)).toThrow();
  });

  it("完整短包 27+16，加一条整句，必须复过同一外置校验器", () => {
    const r = task("short", "--full", "--phrase", "15").request;
    expect(r.items.every(i => !i.anchor.includes("morning"))).toBe(true);
    const c = pack(deliver(1));
    expect(c.complete).toBe(true);
    expect(c.readyCount).toBe(28);
    expect(verifyAndroidOfflinePack(join(out, "android/audio_manifest.json"), join(out, "android/audio_pcm.gz"), "male"))
      .toMatchObject({ cueCount: 16, voiceCount: 27, phraseCount: 1 });
    expect(c.reviewUnits.find(u => u.kind === "full")!.itemIds).toHaveLength(28);
    const label = c.reviewUnits.find(u => u.id === "context-timed");
    expect(label?.itemIds).toContain("tok:5");
    const broken = structuredClone(c);
    broken.reviewUnits.find(u => u.kind === "full")!.itemIds.pop();
    expect(() => assertReviewLayout(broken)).toThrow();
    for (const text of ["1，吸", "休息 01 秒"]) {
      const changed = structuredClone(c);
      for (const u of changed.reviewUnits) {
        u.itemIds = u.itemIds.map(id => id === "phrase:15" ? "phrase:" + text : id);
      }
      expect(() => assertReviewLayout(changed)).toThrow();
    }
    writeFileSync(join(out, "android/audio_pcm.gz"), Buffer.alloc(16));
    expect(() => inspectVoiceCandidate(out)).toThrow(/变化/);
  });

  it("新整句不能夹带旧合读或前导零，原播放器保留历史语法", () => {
    const src = task("short");
    for (const text of ["1，吸", "2，呼", "11，吸", "01秒", "011", "休息 01 秒"]) {
      expect(voiceTokens(text)).not.toBeNull();
      expect(() => run("request", "--extend", req, "--phrase", text, "--out", out)).toThrow(/前导零|合读/);
      expect(() => run("request", "--full", "--kind", "short", "--timbre", "male", "--anchor-revision",
        src.request.anchorRevision, "--phrase", text, "--out", out)).toThrow(/前导零|合读/);
    }
    run("request", "--extend", req, "--phrase", "休息 10 秒", "--phrase", "105", "--out", join(root, "all"));
    const valid = readVoiceRequest(join(root, "all/request.json")).request;
    expect(valid.items.at(-2)?.text).toBe("休息 10 秒");
    for (const text of ["2，呼", "休息 01 秒"]) {
      const changed = structuredClone(valid);
      Object.assign(changed.items.at(-1)!, { id: "phrase:" + text, text });
      expect(() => validateVoiceRequest(changed)).toThrow(/前导零|合读/);
    }
  });

  it("完整任务缺一词只能局部核对；回读复查预算与实测数据", () => {
    task("short", "--full");
    const c = pack(deliver(1, (_, i) => i === 4 ? undefined : wave(i)));
    expect(c).toMatchObject({ readyCount: 26, proofOnly: false, complete: false, status: "incomplete" });
    expect(c.reviewUnits.some(u => u.kind === "full")).toBe(false);
    const report = join(out, "quality.json");
    alter(report, q => { q.measured[0].maxFrames++; });
    tamper(m => {
      const bytes = readFileSync(report);
      Object.assign(m.files.find(f => f.file === "quality.json")!, { bytes: bytes.length, sha256: sha(bytes) });
    });
    expect(() => inspectVoiceCandidate(out)).toThrow(/时长|报告/);
  });

  it("回件可报返工，不能把旧 take 或未识别的候选改成已核", () => {
    task("explanation");
    const src = deliver(1);
    alter(src, r => {
      const { id, take, textSha256 } = r.items[3];
      r.items[3] = { id, take, textSha256, status: "retry", reason: "over-budget" };
    });
    const c = pack(src);
    expect(c.readyCount).toBe(3);
    expect(c.issues.some(i => i.code === "RETRY")).toBe(true);
    const report = join(out, "quality.json"), original = readFileSync(report);
    function sign() {
      tamper(m => {
        const bytes = readFileSync(report);
        m.issues = JSON.parse(bytes.toString()).issues;
        Object.assign(m.files.find(f => f.file === "quality.json")!, { bytes: bytes.length, sha256: sha(bytes) });
      });
    }
    alter(report, q => { q.selections[0].take++; });
    sign();
    expect(() => inspectVoiceCandidate(out)).toThrow(/制作版本/);
    writeFileSync(report, original);
    alter(report, q => { q.issues = q.issues.filter((i: { code: string }) => i.code !== "TRANSCRIPT_UNAVAILABLE"); });
    sign();
    expect(() => inspectVoiceCandidate(out)).toThrow(/缺少对应的检测提示/);
  });

  it("超出十的时长、单脉冲和静音不成为可用片段，其他可单听", () => {
    task("short");
    const take = deliver(1, (v,i) => v.id === "tok:10" ? wave(i, 24000) : !i ? wave(i, 8000, 0) : wave(i));
    const c = pack(take);
    expect(c.status).toBe("blocked");
    expect(c.issues.map(i => i.code)).toEqual(expect.arrayContaining(["OVER_WINDOW", "SHORT_SIGNAL"]));
    expect(c.reviewUnits.some(u => u.id === "context-ten")).toBe(false);
    expect(run("inspect", out)).toBe(1);
  });

  it("多次回件按实际 take 选择，不按文件时间猜选；不混用制作版本", () => {
    task("short");
    const one = deliver(1), second = deliver(2, (_, i) => !i ? wave(18) : undefined);
    const wrong = deliver(3, (_, i) => wave(i), "v3");
    expect(() => pack(one, wrong)).toThrow(/混用/);
    expect(() => pack(one, second)).toThrow(/明确选择/);
    const c = packVoiceCandidate({ request: req, results: [one, second], select: ["tok:1=2"], out });
    expect(c.readyCount).toBe(8);
    expect(JSON.parse(readFileSync(join(out, "quality.json"), "utf8")).selections[0].take).toBe(2);
    expect(() => pack(one)).toThrow(/其他内容/);
    alter(second, r => { r.items[0].take = 1; });
    expect(() => pack(one, second)).toThrow(/同号/);
  });

  it("只绑定本次 WAV 的识别结果；相同波形、音量落差单列，疑点不能当通过", () => {
    const src = task("short");
    const file = deliver(1, (_, i) => i === 1 ? wave(0) : wave(i, 4800, i === 4 ? 400 : 4000));
    const t = join(root, "local.json");
    const results = JSON.parse(readFileSync(file,"utf8")).items;
    const transcript = src.request.items.map((item,i) =>
      ({id:item.id, text:i===2?"四":item.text, take:1,sha256:results[i].sha256}));
    writeFileSync(t, pretty(transcript));
    const c = packVoiceCandidate({ request:req, results:[file], out, transcripts:t });
    expect(c.issues.map(i=>i.code)).toEqual(expect.arrayContaining(["IDENTICAL_PCM","VOLUME_JUMP","TRANSCRIPT_SUBSTITUTION"]));
    transcript[2].take++;
    writeFileSync(t, pretty(transcript));
    expect(() => packVoiceCandidate({ request:req, results:[file],out,transcripts:t })).toThrow(/识别/);
  });

  it("拒绝越界、链接、冒签和错 ID，回件损坏不覆盖原件", () => {
    task("short");
    const file = deliver(1);
    const saved = readFileSync(file);
    for (const field of [{file:"../outside.wav"}, {file:"/raw.wav"}, {id:"T022-r1/01"}, {approved:true}]) {
      writeFileSync(file, saved);
      alter(file, r => Object.assign(r.items[0],field));
      expect(() => pack(file)).toThrow();
    }
    writeFileSync(file, saved);
    symlinkSync(file, join(root,"bad.wav"));
    alter(file, r => {r.items[0].file = "link.wav";});
    symlinkSync(join(root,"bad.wav"), join(root,"session-1","link.wav"));
    const c = pack(file);
    expect(c.status).toBe("blocked");
    expect(c.issues.some(i=>i.code==="BAD_SOURCE")).toBe(true);
    expect(() => readJson(Buffer.from('{"a":{"k":0,"\\u006b":1}}'))).toThrow(/重复键/);
  });

  it("首批重写标记或文件内容，即使重算摘要也不能当作完整交付", () => {
    task("short");
    const src = deliver(1);
    pack(src);
    tamper(c => {
      c.proofOnly = false; c.complete = true; c.status = "needs-review";
      c.requestedCount = 27; c.readyCount = 27;
    });
    expect(() => inspectVoiceCandidate(out)).toThrow();
    alter(req,r => {r.items[0].text="改写";});
    expect(() => readVoiceRequest(req)).toThrow(/不符/);
    expect(() => run("request","--kind","short","--out",out)).toThrow(/timbre/);
    expect(() => run("publish","--request",req)).toThrow();
  });
});
