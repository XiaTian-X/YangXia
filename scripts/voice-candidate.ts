export type { VoiceCandidate, VoiceIssue, VoiceKind, VoiceReviewUnit } from "./voice-candidate-schema.ts";
export { canonicalVoiceJson, voiceManifestPayload } from "./voice-candidate-schema.ts";

import { join, resolve } from "node:path";
import { T022_R1_SPEC } from "../apps/server/src/domain/voice-scripts.ts";
import { voiceTokens } from "../packages/course-core/src/voice.ts";
import { verifyAndroidOfflinePack } from "./android-voice-pack.ts";
import { chosenTakes, readDryVoice } from "./voice-delivery.ts";
import { pretty, readJson, readLocal, readdirSafe, requireVoice, safePath, saveNewDirectory, sha } from "./voice-io.ts";
import { decodeDryWav, PCM_VERSION, previewWav, resampleVoice } from "./voice-pcm.ts";
import { analyzeVoice, checkTranscript, type VoiceMetrics } from "./voice-quality.ts";
import { isCode, phraseLimit, readVoiceRequest, shortKeys, validateVoiceRequest } from "./voice-request.ts";
import { makeReview } from "./voice-review.ts";
import { assertReviewLayout, canonicalVoiceJson, voiceManifestPayload, type VoiceCandidate, type VoiceIssue } from "./voice-candidate-schema.ts";

export type PackOptions = {
  request: string; results: string[]; out: string; select?: string[]; transcripts?: string;
};
const rulesVersion = "voice-quality/1";
const contentHash = (files: VoiceCandidate["files"]) =>
  sha(canonicalVoiceJson(files.filter(f => f.file !== "quality.json")));
type Observation = {
  id: string; take: number; sourceSha256: string; inputRate: number; inputFrames: number;
  pcmSha256: string; frames: number; maxFrames: number; metrics: VoiceMetrics;
};
type Transcript = { id: string; take: number; sha256: string; text: string };

function transcriptsFor(path: string | undefined, chosen: ReturnType<typeof chosenTakes>) {
  const byId = new Map<string, Transcript>();
  if (!path) return byId;
  const rows = readJson(readLocal(path));
  requireVoice(Array.isArray(rows), "本地识别结果应按条目列出。");
  for (const row of rows) {
    const take = chosen.get(row?.id)?.item;
    requireVoice(take?.status === "ready" && take.take === row.take && take.sha256 === row.sha256 &&
      !byId.has(row.id) && typeof row.text === "string" && row.text.length <= 512,
    "识别结果与本次选定的音频不一致，请按实际文件重新识别。");
    byId.set(row.id, row);
  }
  return byId;
}

export function crossCheck(
  rows: (Pick<Observation, "id" | "metrics" | "pcmSha256"> & { take?: number })[],
  issues: VoiceIssue[],
) {
  const volume = rows.map(r => r.metrics.activeRmsDbfs).filter((v): v is number => v != null).sort((a, b) => a - b);
  const m = volume.length >> 1;
  const median = volume.length ? (volume[m] + volume[(volume.length - 1) >> 1]) / 2 : null;
  for (const { id, take, metrics, pcmSha256 } of rows) {
    const ref = take === undefined ? { id } : { id, take };
    const level = metrics.activeRmsDbfs;
    if (volume.length > 1 && median != null && level != null && Math.abs(level - median) >= 6) {
      issues.push({ ...ref, severity: "review", code: "VOLUME_JUMP",
        message: "有效帧音量偏离同类中位数 " + Math.abs(level - median).toFixed(1) + " dB，请对照听。" });
    }
    const other = rows.find(r => r.id !== id && r.pcmSha256 === pcmSha256);
    if (other) issues.push({ ...ref, severity: "review", code: "IDENTICAL_PCM",
      message: "与 " + other.id + " 的波形完全相同，请确认没有用错词。" });
  }
  return median;
}

export function packVoiceCandidate(opts: PackOptions): VoiceCandidate {
  const src = readVoiceRequest(opts.request), { request: req, requestSha256 } = src;
  const chosen = chosenTakes(src, opts.results, opts.select ?? []);
  const transcripts = transcriptsFor(opts.transcripts, chosen);
  const issues: VoiceIssue[] = [], rows: Observation[] = [];
  const clips = new Map<string, Int16Array>();
  const long = req.kind === "explanation";
  const proofOnly = req.mode === "proof";
  let totalBytes = 0;
  for (const item of req.items) {
    const { id } = item, choice = chosen.get(id);
    if (!choice) {
      issues.push({ id, severity: "review", code: "MISSING", message: "缺少此条，请按任务补交。" });
      continue;
    }
    const { take } = choice.item;
    if (choice.item.status === "retry") {
      issues.push({ id, take, severity: "review", code: "RETRY", message: "待重做：" + choice.item.reason });
      continue;
    }
    if (totalBytes >= 128 * 1024 * 1024) throw Error("本批文件过大，请核对原件。");
    try {
      const bytes = readDryVoice(choice);
      totalBytes += bytes.length;
      const dry = decodeDryWav(bytes);
      const pcm = resampleVoice(dry.pcm, dry.rate, req.outputRate);
      const budget = id.startsWith("phrase:") ?
        phraseLimit(voiceTokens(item.text)!, key => clips.get("tok:" + key)?.length ?? 0) : item.maxFrames;
      const { metrics, issues: measured } = analyzeVoice(pcm, req.outputRate, req.kind, budget);
      const words = checkTranscript(item.text, transcripts.get(id)?.text);
      for (const issue of [...measured, ...words]) issues.push({ id, take, ...issue });
      rows.push({ id, take, sourceSha256: choice.item.sha256, inputRate: dry.rate, inputFrames: dry.pcm.length,
        pcmSha256: sha(previewWav(pcm, req.outputRate).subarray(44)), frames: pcm.length, maxFrames: budget, metrics });
      if (!measured.some(i => i.severity === "error")) clips.set(id, pcm);
    } catch (e) {
      const message = e instanceof Error && !("code" in e) ? e.message : "文件不可用，请核对目录、文件名和完整性。";
      issues.push({ id, take, severity: "error", code: "BAD_SOURCE", message });
    }
  }
  const median = crossCheck(rows.filter(r => clips.has(r.id)), issues);
  if (long && !clips.has("T022-r1/01") && clips.delete("T022-r1/02")) {
    issues.push({ id: "T022-r1/02", severity: "review", code: "NEED_PREVIOUS", message: "补齐第 1 段后才能连听第 2 段。" });
  }
  const complete = !proofOnly && clips.size === req.items.length;
  const status = issues.some(i => i.severity === "error") ? "blocked" : !complete ? "incomplete" :
    issues.length ? "needs-review" : "ready-to-listen";
  const files = new Map<string, Buffer>();
  const reviewUnits = makeReview(req, clips, complete, files);
  const selections = req.items.flatMap(({ id }) => {
    const choice = chosen.get(id);
    if (!choice) return [];
    const { take, status } = choice.item;
    return [{ id, take, status, rendererRevision: choice.revision,
      transcriptSha256: transcripts.has(id) ? sha(transcripts.get(id)!.text) : null }];
  });
  files.set("quality.json", pretty({ schema: "yangxia.voice-quality/1", rulesVersion, converter: PCM_VERSION,
    request: req, requestSha256, outputRate: req.outputRate, measured: rows, medianActiveRmsDbfs: median, selections, issues }));
  const artifacts = [...files].map(([file, bytes]) => ({ file, sha256: sha(bytes), bytes: bytes.length }));
  const candidate: VoiceCandidate = {
    schema: "yangxia.voice-candidate/1", jobId: req.jobId, requestSha256, kind: req.kind, timbre: req.timbre,
    anchorRevision: req.anchorRevision, sourceKind: req.source, sourceRef: req.anchorRevision,
    permittedUse: "local-review", allowPublish: false,
    ...("scriptId" in req ? { scriptId: req.scriptId } : { tokenSetVersion: req.tokenSetVersion }),
    rulesVersion, contentDigest: contentHash(artifacts), manifestDigest: "", status, complete, proofOnly,
    requiredCount: long ? T022_R1_SPEC.sections.length : shortKeys.length,
    requestedCount: req.items.length, readyCount: clips.size, issues, reviewUnits, files: artifacts,
  };
  candidate.manifestDigest = sha(voiceManifestPayload(candidate));
  files.set("candidate.json", pretty(candidate));
  saveNewDirectory(opts.out, files, dir => inspectVoiceCandidate(dir));
  return inspectVoiceCandidate(opts.out);
}

function openCandidate(dir: string, unitId?: string) {
  const root = resolve(dir);
  const c = readJson(readLocal(safePath(root, "candidate.json"), 4 * 1024 * 1024)) as VoiceCandidate;
  requireVoice(c?.schema === "yangxia.voice-candidate/1" && c.allowPublish === false &&
    c.sourceKind === "synthetic" && c.permittedUse === "local-review" && c.rulesVersion === rulesVersion &&
    sha(voiceManifestPayload(c)) === c.manifestDigest && contentHash(c.files) === c.contentDigest,
  "候选清单或来源已变更，请重新打包。");
  assertReviewLayout(c);
  const names = new Set(readdirSafe(root));
  names.delete("candidate.json");
  const long = c.kind === "explanation";
  const fullAndroid = c.complete && !long;
  requireVoice((long ? c.scriptId === T022_R1_SPEC.scriptId : c.kind === "short" && c.tokenSetVersion === "android-audio/1") &&
    c.requiredCount === (long ? 7 : 27) && c.readyCount >= 0 && c.readyCount <= c.requestedCount &&
    c.complete === (!c.proofOnly && c.readyCount === c.requestedCount && c.readyCount >= c.requiredCount) &&
    c.reviewUnits.filter(u => u.kind === "full").length === Number(c.complete) &&
    names.size === c.files.length && c.files.length === c.reviewUnits.length + 1 + (fullAndroid ? 2 : 0),
  "候选完整性或试听项目不符。");
  const itemWavs = new Map<string, Buffer>();
  let report: { schema: string; request: unknown; measured: Observation[]; converter: string; issues: VoiceIssue[];
    selections: { id: string; take: number; status: string; rendererRevision: string; transcriptSha256: string | null }[];
    requestSha256: string; rulesVersion: string; outputRate: number } | undefined;
  let selected: Buffer | undefined;
  const seen = new Set<string>();
  for (const file of c.files) {
    requireVoice(names.delete(file.file) && (file.file === "quality.json" || /^review\/u\d{3}\.wav$/.test(file.file) ||
      fullAndroid && ["android/audio_manifest.json", "android/audio_pcm.gz"].includes(file.file)), "候选目录文件不符。");
    const buf = readLocal(safePath(root, file.file), 64 * 1024 * 1024);
    requireVoice(buf.length === file.bytes && sha(buf) === file.sha256, "候选文件已变化：" + file.file);
    if (file.file === "quality.json") {
      const q = readJson(buf) as NonNullable<typeof report>;
      report = q;
      requireVoice(q.schema === "yangxia.voice-quality/1" && Array.isArray(q.selections) && Array.isArray(q.measured) &&
        q.requestSha256 === c.requestSha256 && q.rulesVersion === rulesVersion &&
        canonicalVoiceJson(q.issues) === canonicalVoiceJson(c.issues), "检测结果已变化。");
    } else if (file.file.startsWith("review/")) {
      const unit = c.reviewUnits.find(u => u.file === file.file);
      const rate = long ? 44100 : 22050;
      requireVoice(unit && unit.sha256 === file.sha256 && !seen.has(unit.id) && unit.itemIds.length &&
        (!unit.itemIds.includes("T022-r1/02") || unit.itemIds[0] === "T022-r1/01"), "试听编号或连听顺序不符。");
      seen.add(unit.id);
      requireVoice(buf.length > 44 && buf.length % 2 === 0 &&
        previewWav(new Int16Array((buf.length - 44) / 2), rate).subarray(0, 44).equals(buf.subarray(0, 44)) &&
        Math.round((buf.length - 44) * 500 / rate) === unit.durationMs, "试听必须是同版无标记单声道 WAV。");
      if (unit.kind === "item") itemWavs.set(unit.id, buf);
      if (unit.id === unitId) selected = buf;
    }
  }
  requireVoice(seen.size === c.reviewUnits.length && names.size === 0, "缺少试听文件。");
  requireVoice(report && report.converter === PCM_VERSION, "缺少有效检测结果。");
  const req = validateVoiceRequest(report.request);
  requireVoice(sha(pretty(req)) === c.requestSha256 && req.jobId === c.jobId && req.anchorRevision === c.anchorRevision &&
    req.anchorRevision === c.sourceRef && req.timbre === c.timbre && req.kind === c.kind &&
    req.items.length === c.requestedCount && (req.mode === "proof") === c.proofOnly && report.outputRate === req.outputRate,
    "候选与制作单不匹配。");
  const takes = new Map(report.selections.map(t => [t.id, t]));
  requireVoice(takes.size === report.selections.length &&
    report.selections.every(t => req.items.some(i => i.id === t.id) && Number.isSafeInteger(t.take) && t.take > 0 &&
      (t.status === "ready" || t.status === "retry") && isCode(t.rendererRevision) &&
      (t.transcriptSha256 === null || /^[a-f0-9]{64}$/.test(t.transcriptSha256))) &&
    new Set(report.selections.map(t => t.rendererRevision)).size === 1 &&
    new Set(report.measured.map(m => m.id)).size === report.measured.length &&
    report.measured.every(m => takes.get(m.id)?.status === "ready" && takes.get(m.id)?.take === m.take &&
      /^[a-f0-9]{64}$/.test(m.sourceSha256)), "检测报告与所选的制作版本不符。");
  // 只从逐条试听件恢复原始目标 PCM，复算帧预算、音量与所有拼接。不能靠改标签把样音标成整稿。
  const clips = new Map<string, Int16Array>();
  for (const u of c.reviewUnits.filter(u => u.kind === "item")) {
    const wave = itemWavs.get(u.id)!;
    let pos = 44;
    for (const id of u.itemIds) {
      const item = req.items.find(i => i.id === id);
      const matches = report.measured.filter(r => r.id === id);
      const row = matches[0];
      requireVoice(item && matches.length === 1 && Number.isSafeInteger(row.frames) && row.frames > 0 &&
        Number.isSafeInteger(row.inputFrames) && row.inputFrames > 0 &&
        [44100, 48000].includes(row.inputRate) && Math.round(row.inputFrames * req.outputRate / row.inputRate) === row.frames,
        "缺少对应的实际采样数据：" + id);
      const budget = id.startsWith("phrase:") ?
        phraseLimit(voiceTokens(item.text)!, key => clips.get("tok:" + key)?.length ?? 0) : item.maxFrames;
      requireVoice(row.frames <= budget && budget === row.maxFrames && pos + row.frames * 2 <= wave.length &&
        sha(wave.subarray(pos, pos + row.frames * 2)) === row.pcmSha256, id + " 时长或采样内容与报告不符。");
      const pcm = new Int16Array(row.frames);
      for (let n = 0; n < pcm.length; n++) pcm[n] = wave.readInt16LE(pos + n * 2);
      const analysis = analyzeVoice(pcm, req.outputRate, req.kind, budget);
      requireVoice(!analysis.issues.some(i => i.severity === "error") &&
        canonicalVoiceJson(analysis.metrics) === canonicalVoiceJson(row.metrics), id + " 实测与报告不符。");
      const alerts = analysis.issues.map(issue => ({ id, take: row.take, ...issue }));
      if (takes.get(id)!.transcriptSha256 === null) {
        alerts.push(...checkTranscript(item.text).map(issue => ({ id, take: row.take, ...issue })));
      }
      requireVoice(alerts.every(alert => c.issues.some(existing => existing.id === id &&
        canonicalVoiceJson(existing) === canonicalVoiceJson(alert))), id + " 缺少对应的检测提示。");
      clips.set(id, pcm);
      pos += 2 * (long ? item.maxFrames : pcm.length);
    }
    requireVoice(pos === wave.length, "试听分段与窗口不符。");
  }
  const generated = new Map<string, Buffer>();
  const units = makeReview(req, clips, c.complete, generated);
  requireVoice(canonicalVoiceJson(units) === canonicalVoiceJson(c.reviewUnits) &&
    c.files.every(f => f.file === "quality.json" || sha(generated.get(f.file) ?? "") === f.sha256),
    "连听内容与本次选中的单条音频不符。");
  if (fullAndroid) verifyAndroidOfflinePack(join(root, "android/audio_manifest.json"), join(root, "android/audio_pcm.gz"), c.timbre);
  return { candidate: c, selected };
}

export function inspectVoiceCandidate(dir: string) {
  return openCandidate(dir).candidate;
}

export function readVoiceReview(dir: string, unitId: string, manifestDigest: string) {
  const { candidate, selected } = openCandidate(dir, unitId);
  requireVoice(candidate.manifestDigest === manifestDigest && selected, "候选已更换或试听单元不存在。");
  return selected;
}
