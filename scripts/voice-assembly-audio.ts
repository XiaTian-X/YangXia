// 只处理已选定的训练短口令。来源、权限、撤回、任务白名单和人工核听由调用方核验。
// 这里不解析 result.json，不制造 take 或版本；复听路径不调用成品打包器。
import { gunzipSync } from "node:zlib";
import { crossCheck } from "./voice-candidate.ts";
import { candidatePhraseTokens, type VoiceIssue, type VoiceReviewUnit } from "./voice-candidate-schema.ts";
import { checkClosingWindows, joinVoicePcm, shortContexts } from "./voice-context.ts";
import { pretty, readJson, requireVoice, sha } from "./voice-io.ts";
import { decodeDryWav, PCM_VERSION, previewWav, resampleVoice } from "./voice-pcm.ts";
import { analyzeVoice, type VoiceMetrics } from "./voice-quality.ts";
import { baseline, phraseLimit, shortKeys, validateVoiceRequest, type VoiceRequest } from "./voice-request.ts";
import { baseClips, concatenate, shortPack } from "./voice-review.ts";

const rate = 22050;
const gap = rate / 2;
type Clips = ReadonlyMap<string, Int16Array>;
export type AssemblyUnit = Omit<VoiceReviewUnit, "kind"> & { kind: "item" | "splice" | "sequence" | "context" };
type Measured = { id: string; frames: number; maxFrames: number; pcmSha256: string; metrics: VoiceMetrics };
type Window = { id: string; unitId: string; startFrame: number; endFrame: number };

function task(input: VoiceRequest, selected: ReadonlyMap<string, unknown>) {
  const r = validateVoiceRequest(input);
  requireVoice(r.kind === "short" && r.mode === "full" && r.outputRate === rate &&
    ["male", "female"].includes(r.timbre) && r.anchorRevision === r.timbre + "-voxcpm2-v1" &&
    shortKeys.length === 27 && r.items.length === 76, "请使用本批 27 个词元、49 条整句的完整短口令任务。");
  const ids = new Set(r.items.map(i => i.id));
  for (const id of selected.keys()) requireVoice(ids.has(id), "存在本任务以外的条目，不能替换内置提示音。");
  for (const id of shortKeys) requireVoice(selected.has(id), "缺少必需词元 " + id + "，整句不能代替。");
  return r;
}

function orderedBank(clips: Clips) {
  const bank = new Map<string, Int16Array>();
  for (const [id, pcm] of baseClips()) {
    if (baseline.entries[id].category === "cue") bank.set(id, pcm);
  }
  requireVoice(bank.size === 16, "内置提示音数量不符。");
  for (const [id, pcm] of clips) bank.set(id, pcm);
  return bank;
}

function measure(id: string, pcm: Int16Array, maxFrames: number, issues: VoiceIssue[], splice = false): Measured {
  requireVoice(pcm instanceof Int16Array && pcm.length > 0 && pcm.length <= maxFrames,
    id + " 需要有效声音，实长 " + (pcm?.length ?? 0) + " 帧，上限 " + maxFrames + " 帧。");
  const { metrics, issues: findings } = analyzeVoice(pcm, rate, "short", maxFrames);
  for (const finding of findings) {
    const message = (splice ? "拼读：" : "") + finding.message;
    requireVoice(finding.severity !== "error", id + " " + message);
    issues.push({ id, ...finding, message, code: (splice ? "SPLICE_" : "") + finding.code });
  }
  return { id, frames: pcm.length, maxFrames, pcmSha256: sha(previewWav(pcm, rate).subarray(44)), metrics };
}

// 遍历次序只取原请求，不取来件顺序。无论是否保留整句，均核齐其实际拼读与接缝。
function checkSelection(r: VoiceRequest, source: Clips) {
  const clips = new Map<string, Int16Array>();
  const issues: VoiceIssue[] = [];
  const measured: Measured[] = [];
  const splices = new Map<string, { pcm: Int16Array; ids: string[]; check: Measured }>();
  for (const { id, text, maxFrames } of r.items) {
    let limit = maxFrames;
    if (id.startsWith("phrase:")) {
      const words = candidatePhraseTokens(text);
      requireVoice(words, id + " 不是可用的拼读。");
      const ids = words.map(t => "tok:" + t);
      const pcm = ids.map(k => clips.get(k)!).reduce(joinVoicePcm);
      limit = phraseLimit(words, t => clips.get("tok:" + t)!.length);
      requireVoice(limit === pcm.length && limit <= maxFrames, id + " 拼读时窗与词元不一致。");
      splices.set(id, { pcm, ids, check: measure(id, pcm, limit, issues, true) });
      if (!source.has(id)) continue;
    }
    const pcm = source.get(id)!;
    measured.push(measure(id, pcm, limit, issues));
    clips.set(id, pcm);
  }
  const medianActiveRmsDbfs = crossCheck(measured, issues);
  return { clips, measured, issues, splices, medianActiveRmsDbfs };
}

export function analyzeAssembly(request: VoiceRequest, wavs: ReadonlyMap<string, Buffer>) {
  const r = task(request, wavs);
  const decoded = new Map<string, Int16Array>();
  const inputs = new Map<string, { sourceSha256: string; inputRate: number; inputFrames: number }>();
  let totalBytes = 0;
  for (const { id } of r.items) {
    if (!wavs.has(id)) continue;
    const bytes = wavs.get(id)!;
    requireVoice(Buffer.isBuffer(bytes) && bytes.length <= 4 * 1024 * 1024 &&
      (totalBytes += bytes.length) <= 128 * 1024 * 1024, id + " 缺少干声或本批数据过大。");
    try {
      const dry = decodeDryWav(bytes);
      inputs.set(id, { sourceSha256: sha(bytes), inputRate: dry.rate, inputFrames: dry.pcm.length });
      decoded.set(id, resampleVoice(dry.pcm, dry.rate, rate));
    } catch (err) {
      throw Error(id + " " + (err instanceof Error ? err.message : "干声无法读取。"));
    }
  }
  const { clips, issues, measured, splices, medianActiveRmsDbfs } = checkSelection(r, decoded);
  const units: AssemblyUnit[] = [], files = new Map<string, Buffer>();
  function add(id: string, kind: AssemblyUnit["kind"], label: string, text: string, itemIds: string[], pcm: Int16Array) {
    const file = "review/" + id + ".wav";
    requireVoice(!files.has(file) && pcm.length > 0, "核听单元重复或无声：" + id);
    const wav = previewWav(pcm, rate);
    files.set(file, wav);
    units.push({ id, kind, label, text, itemIds, file, sha256: sha(wav), durationMs: Math.round(pcm.length * 1000 / rate) });
  }
  const sequence: Window[] = [];
  const order: Int16Array[] = [];
  const silence = new Int16Array(gap);
  let cursor = 0;
  for (const [i, { id, text }] of r.items.entries()) {
    const pcm = clips.get(id), splice = splices.get(id);
    const individual = "item-" + (i + 1), joined = "splice-" + (i + 1);
    if (pcm) {
      const label = id === "tok:10_short" ? "拼读用短十" : (splice ? "整句 " : "短词 ") + text;
      add(individual, "item", label, text, [id], pcm);
    }
    if (splice) add(joined, "splice", (pcm ? "拼读对照 " : "已选拼读 ") + text, text, splice.ids, splice.pcm);
    const current = pcm ?? splice!.pcm;
    if (i) { order.push(silence); cursor += gap; }
    order.push(current);
    sequence.push({ id, unitId: pcm ? individual : joined, startFrame: cursor, endFrame: cursor + current.length });
    cursor += current.length;
  }
  add("sequence", "sequence", "按本次选版顺序连听", r.items.map(i => i.text).join("、"), [...clips.keys()], concatenate(order));
  const contexts = shortContexts(orderedBank(clips));
  requireVoice(contexts.length === 21, "原拍核听场景不全，请核对词元与可用时窗。");
  for (const c of contexts) add(c.id, "context", c.label, c.text, c.itemIds, c.pcm);

  const report = {
    schema: "yangxia.voice-assembly-audio/1", requestSha256: sha(pretty(r)), timbre: r.timbre,
    outputRate: rate, converter: PCM_VERSION, rulesVersion: "voice-quality/1", spliceVersion: "cosine-12ms-v1",
    baselinePcmSha256: baseline.pcmSha256, recognition: "not-run", medianActiveRmsDbfs,
    measured: measured.map(m => ({ ...m, ...inputs.get(m.id)! })),
    splices: [...splices.values()].map(s => ({ ...s.check, itemIds: s.ids, selected: !clips.has(s.check.id) })),
    sequence, issues, closing: checkClosingWindows(clips),
  };
  return { clips, units, files, report };
}

// 成品只在调用方核定流程中按锁定原件独立重建。不能依赖上次分析留下的可变 Map 或既有条目偏移。
// 在内存中读回全部索引及 PCM；调用方仍应对最终落盘文件调用 verifyAndroidOfflinePack。
export function buildAssemblyAudio(request: VoiceRequest, clips: Clips) {
  const r = task(request, clips);
  const bank = orderedBank(checkSelection(r, clips).clips);
  const files = new Map<string, Buffer>();
  shortPack(bank, r.timbre, files);
  const m = readJson(files.get("android/audio_manifest.json")!) as {
    schema: string; sampleRate: number; channels: number; bitDepth: number; timbre: string;
    totalSamples: number; cueCount: number; voiceCount: number; phraseCount: number;
    entries: typeof baseline.entries; pcmSha256: string;
  };
  const pcm = gunzipSync(files.get("android/audio_pcm.gz")!, { maxOutputLength: 64 * 1024 * 1024 });
  requireVoice(files.size === 2 && m.schema === "yangxia.android-audio/1" && m.timbre === r.timbre &&
    m.channels === 1 && m.bitDepth === 16 && m.sampleRate === rate &&
    m.cueCount === 16 && m.voiceCount === 27 && m.phraseCount === clips.size - 27 &&
    Object.keys(m.entries).length === bank.size && m.totalSamples * 2 === pcm.length && sha(pcm) === m.pcmSha256,
    "重建后的安卓包格式、数量或内容不符。");
  let pos = 0;
  for (const [id, data] of bank) {
    const entry = m.entries[id];
    const category = baseline.entries[id]?.category ?? "phrase";
    requireVoice(entry?.category === category && entry.offsetSamples === pos && entry.lengthSamples === data.length,
      id + " 重建后索引不符。");
    for (let i = 0; i < data.length; i++) {
      if (pcm.readInt16LE((pos + i) * 2) !== data[i]) throw Error(id + " 重建后声音内容不符。");
    }
    pos += data.length;
  }
  requireVoice(pos === m.totalSamples, "安卓包存在额外采样。");
  return files;
}
