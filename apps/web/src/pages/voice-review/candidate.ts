// 本地校对只接打包器生成的清单和试听件。没有上传、授权或从文件路径发起请求的入口。
import {
  assertReviewLayout, canonicalVoiceJson, voiceManifestPayload, type VoiceCandidate, type VoiceReviewUnit,
} from "../../../../../scripts/voice-candidate-schema.ts";
import { SCRIPT } from "./t022.ts";

export type LocalVoice = {
  candidate: VoiceCandidate;
  clips: { unit: VoiceReviewUnit; samples: Float32Array; rate: number }[];
};
export type LocalResult = { voice: LocalVoice } | { problem: string };
const digestPattern = /^[0-9a-f]{64}$/;
const text = (s: unknown) => typeof s === "string" && s.length > 0 && s.length <= 4096;
const invalid = "候选清单不完整或版本不匹配，请用本机工具重新打包。";
const changed = "文件缺失或已变化，请重新选择同一次打包的完整目录。";
const assemblyHelp = "复用的短口令仅供本机复听，不能按本人录音发布。请回到原复听文件夹，打开「听辨.html」。";

async function digest(data: ArrayBuffer) {
  if (!globalThis.crypto?.subtle) throw Error("此页面无法校验文件。请使用 HTTPS 或本机地址打开网页，也可在终端检查。");
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(bytes, x => x.toString(16).padStart(2, "0")).join("");
}

async function readManifest(file: File): Promise<VoiceCandidate> {
  if (file.size > 4 * 1024 * 1024) throw Error(invalid);
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  const c = JSON.parse(raw) as VoiceCandidate;
  // 只接收工具直接写出的 JSON。重复键经解析会消失，不允许它覆盖来源、标识或审核状态。
  if (!c || ![JSON.stringify(c), JSON.stringify(c, null, 2)].includes(raw.trim()) ||
      c.schema !== "yangxia.voice-candidate/1" || c.allowPublish !== false ||
      c.rulesVersion !== "voice-quality/1" || c.sourceKind !== "synthetic" || c.permittedUse !== "local-review" ||
      ![c.jobId, c.timbre, c.sourceRef, c.anchorRevision, c.rulesVersion].every(text) ||
      ![c.requestSha256, c.manifestDigest, c.contentDigest].every(s => digestPattern.test(s)) ||
      !(c.kind === "short" ? c.tokenSetVersion === "android-audio/1" : c.kind === "explanation" && c.scriptId === SCRIPT) ||
      !Array.isArray(c.files) || c.files.length > 256 || !Array.isArray(c.reviewUnits) || c.reviewUnits.length > 200 ||
      !Array.isArray(c.issues) || c.issues.length > 2048 ||
      !c.issues.every(i => i && text(i.id) && text(i.code) && text(i.message) && ["review", "error"].includes(i.severity)
        && (i.atMs === undefined || Number.isFinite(i.atMs)) && (i.take === undefined || Number.isInteger(i.take)))) {
    throw Error(invalid);
  }
  if (await digest(new TextEncoder().encode(voiceManifestPayload(c)).buffer) !== c.manifestDigest) throw Error(changed);
  const artifacts = canonicalVoiceJson(c.files.filter(f => f.file !== "quality.json"));
  if (await digest(new TextEncoder().encode(artifacts).buffer) !== c.contentDigest) throw Error(changed);
  assertReviewLayout(c);
  return c;
}

// 不经过浏览器自动转码。固定格式，按原采样率和样本起止交给播放器。
function readClip(data: ArrayBuffer, unit: VoiceReviewUnit, rate: number) {
  const v = new DataView(data);
  const tag = (at: number, s: string) => [...s].every((x, i) => v.getUint8(at + i) === x.charCodeAt(0));
  const size = data.byteLength - 44;
  const u32 = (i: number) => v.getUint32(i, true);
  const u16 = (i: number) => v.getUint16(i, true);
  if (size <= 0 || size % 2 || !tag(0, "RIFF") || u32(4) !== size + 36 || !tag(8, "WAVEfmt ") ||
    u32(16) !== 16 || u16(20) !== 1 || u16(22) !== 1 || u32(24) !== rate || u32(28) !== 2 * rate ||
    u16(32) !== 2 || u16(34) !== 16 || !tag(36, "data") || u32(40) !== size ||
    Math.round(500 * size / rate) !== unit.durationMs) throw Error("试听文件的格式或长度不符，请重新打包。");
  const samples = new Float32Array(size / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = v.getInt16(44 + 2 * i, true) / 32768;
  return { unit, samples, rate };
}

function checkUnit(u: VoiceReviewUnit) {
  if (!u || !text(u.id) || !text(u.label) || typeof u.text !== "string" ||
      !["item", "context", "full"].includes(u.kind) || !Array.isArray(u.itemIds) ||
      !u.itemIds.length || !u.itemIds.every(text) || !/^review\/u\d+\.wav$/.test(u.file) ||
      !digestPattern.test(u.sha256) || !Number.isInteger(u.durationMs)) throw Error(invalid);
}

async function readFolder(files: Map<string, File>, root: string): Promise<LocalVoice> {
  const c = await readManifest(files.get(root + "candidate.json")!);
  const review = new Map<string, ArrayBuffer>();
  const paths = new Set<string>();
  let total = 0;
  const android = c.complete && c.kind === "short";
  for (const ref of c.files) {
    // 不读取目录里的母带、参考音或其他工程文件，即使清单声称它们是候选的一部分。
    if (!ref || !(/^(quality\.json|review\/u\d{3}\.wav)$/.test(ref.file)
          || android && ["android/audio_manifest.json", "android/audio_pcm.gz"].includes(ref.file))
        || paths.has(ref.file) || !digestPattern.test(ref.sha256)) throw Error(invalid);
    paths.add(ref.file);
    const file = files.get(root + ref.file);
    if (!file || file.size !== ref.bytes || file.size > 12 * 1024 * 1024 ||
        (total += file.size) > 32 * 1024 * 1024) throw Error(changed);
    const bytes = await file.arrayBuffer();
    if (await digest(bytes) !== ref.sha256) throw Error(changed);
    if (ref.file.startsWith("review/")) review.set(ref.file, bytes);
    if (ref.file === "quality.json") {
      const report = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (report?.schema !== "yangxia.voice-quality/1" || report.requestSha256 !== c.requestSha256 ||
          report.rulesVersion !== c.rulesVersion || canonicalVoiceJson(report.issues) !== canonicalVoiceJson(c.issues)) {
        throw Error("检测报告与候选不一致，请重新检测。");
      }
    }
  }
  if (!paths.has("quality.json") || new Set(c.reviewUnits.map(u => u.id)).size !== c.reviewUnits.length) throw Error(invalid);
  const clips = c.reviewUnits.map(u => {
    checkUnit(u);
    const bytes = review.get(u.file);
    if (!bytes || c.files.find(f => f.file === u.file)?.sha256 !== u.sha256) throw Error(changed);
    review.delete(u.file);
    return readClip(bytes, u, c.kind === "short" ? 22050 : 44100);
  });
  if (review.size || paths.size !== clips.length + (android ? 3 : 1)) throw Error(invalid);
  return { candidate: c, clips };
}

export async function checkLocalVoices(selected: File[]): Promise<LocalResult[]> {
  const files = new Map<string, File>();
  for (const file of selected) {
    const path = file.webkitRelativePath;
    if (!path || path.includes("\\") || path.split("/").some(p => !p || p === "." || p === "..") || files.has(path)) {
      return [{ problem: "无法核对目录结构，请重新选择打包器输出的文件夹。" }];
    }
    files.set(path, file);
  }
  // 复用目录须用独立的听辨页。只认选中路径，不读取或执行其中的清单、音频和网页。
  const assemblies = new Set<string>();
  for (const path of files.keys()) {
    const marker = /^([^/]+\/(?:[^/]+\/)?)(?:assembly\.json|inventory\.json|selection\.lock\.json|听辨\.html|review\/MASTER_MANIFEST\.json)$/i.exec(path);
    if (marker) assemblies.add(marker[1]);
    if (/^review\/MASTER_MANIFEST\.json$/i.test(path)) assemblies.add(path.split("/")[0] + "/");
  }
  const roots = [...files.keys()].filter(p => /^[^/]+\/(?:[^/]+\/)?candidate\.json$/.test(p))
    .map(p => p.slice(0, -"candidate.json".length))
    .filter(root => !assemblies.has(root) && !assemblies.has(root.split("/")[0] + "/"));
  if (!roots.length && assemblies.size) return [{ problem: assemblyHelp }];
  if (!roots.length) return [{ problem: "没找到 candidate.json。请选择本机打包后的目录，原始干声要先运行 pack。" }];
  if (roots.length > 2) return [{ problem: "请一次选择一份候选，或只含两份候选的上级目录。" }];
  const results: LocalResult[] = assemblies.size ? [{ problem: assemblyHelp }] : [];
  for (const root of roots) {
    try {
      results.push({ voice: await readFolder(files, root) });
    } catch (e) {
      results.push({ problem: e instanceof Error && e.name === "Error" ? e.message : invalid });
    }
  }
  return results;
}
