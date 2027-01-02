// 制作单只含已核文案和采样预算。制作方看不到档案、原始声纹、账号或本机路径。
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { T022_R1_SPEC, isValidTimbreId } from "../apps/server/src/domain/voice-scripts.ts";
import { candidatePhraseTokens, canonicalVoiceJson, proofTokens, proofParts, type VoiceKind } from "./voice-candidate-schema.ts";
import { pretty, readJson, readLocal, requireVoice, sha } from "./voice-io.ts";

export const assetDir = new URL("../apps/android/app/src/main/assets/audio/", import.meta.url);
export const baseline: {
  pcmSha256: string;
  entries: Record<string, { offsetSamples: number; lengthSamples: number; category: string }>;
} = JSON.parse(readFileSync(new URL("audio_manifest.json", assetDir), "utf8"));

export const shortKeys = Object.keys(baseline.entries).filter(id => id.startsWith("tok:"));
const digits = "零一二三四五六七八九十";
export const isCode = (x: unknown): x is string => typeof x === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(x);
export interface RequestOptions {
  kind: VoiceKind;
  anchorRevision: string;
  timbre: string;
  full?: boolean;
  jobId?: string;
  scriptId?: string;
  phrases?: string[];
}
export type RequestItem = {
  id: string; file: string; text: string; textSha256: string; anchor: string;
  maxFrames: number; maxMsFloor: number; listenFor: string;
  startFrame?: number; endFrame?: number; independent?: boolean;
};
function anchorFor(opts: RequestOptions, key: string) {
  if (opts.timbre !== "male" || opts.anchorRevision !== "male-voxcpm2-v1") return opts.anchorRevision;
  // 首批男声分角色沿用已核清单。两个方向分别交干声，不能挪用冥想或整句的时长。
  if (key === "吸" || key === "呼") return "M_B_coach(cc_flow_split)";
  // 深吸气、慢呼气另用训练讲解基准，不从晨间或冥想原件迁移。
  return /^(?:[0-9]+|10_short|百|组|秒|下)$/.test(key) ? "M_A_cue" : "M_B_coach";
}

export function createVoiceRequest(opts: RequestOptions) {
  const { kind, timbre, anchorRevision, full = false, jobId = randomUUID(), phrases = [] } = opts;
  requireVoice(kind === "short" || kind === "explanation", "类型请选择 short 或 explanation。");
  requireVoice(typeof timbre === "string" && isValidTimbreId(timbre), "请明确完整音色标识 --timbre。");
  requireVoice(isCode(anchorRevision) && isCode(jobId), "请核对 --anchor-revision 和任务号。");
  const long = kind === "explanation", spec = T022_R1_SPEC;
  requireVoice(!opts.scriptId || long && opts.scriptId === spec.scriptId, "仅讲解支持已登记稿本 T022-r1。");
  requireVoice(Array.isArray(phrases) && phrases.length <= 128 && new Set(phrases).size === phrases.length &&
    (!phrases.length || full && !long), "只有完整短包可附加不重复的整句。");
  const outputRate = long ? 44100 : 22050;
  const items: RequestItem[] = [];
  function add(id: string, file: string, text: string, maxFrames: number, listenFor: string) {
    const item: RequestItem = {
      id, file, text, textSha256: sha(text), anchor: anchorFor(opts, id.replace(/^tok:/, "")),
      maxFrames, maxMsFloor: Math.floor(maxFrames * 1000 / outputRate), listenFor,
    };
    items.push(item);
    return item;
  }
  if (long) {
    spec.sections.forEach((s, i) => {
      const num = String(i + 1).padStart(2, "0");
      if (!full && !proofParts.includes(num)) return;
      const item = add(spec.scriptId + "/" + num, "part-" + num + ".wav", s.script, (s.end - s.start) * outputRate, s.focus);
      item.startFrame = s.start * outputRate;
      item.endFrame = s.end * outputRate;
      item.independent = s.independent;
    });
  } else {
    for (const id of full ? shortKeys : proofTokens) {
      const key = id.slice(4);
      const text = key === "10_short" ? "十" : digits[Number(key)] ?? key;
      add(id, "word-" + String(shortKeys.indexOf(id) + 1).padStart(2, "0") + ".wav", text,
        baseline.entries[id].lengthSamples, key === "10_short" ? "拼接用短十，核对十一、十二、十三，不吞字。" :
          key === "10" ? "独立的十，保留组末提示间隔。" : "咬字清楚，起声干脆，避免拖尾。");
    }
    for (const [i, text] of phrases.entries()) {
      const tokens = candidatePhraseTokens(text);
      requireVoice(tokens, "请使用可拼接的整句，数字不能带前导零，也不能和呼吸合读。");
      add("phrase:" + text, "phrase-" + (i + 1) + ".wav", text,
        phraseLimit(tokens, t => baseline.entries["tok:" + t]?.lengthSamples ?? 0), "成品不得长于实际词元拼接。");
    }
  }
  return {
    schema: "yangxia.voice-request/1" as const, jobId, mode: full ? "full" as const : "proof" as const,
    source: "synthetic" as const, permittedUse: "local-review" as const, allowPublish: false as const,
    kind, timbre, anchorRevision, outputRate,
    ...(long ? { scriptId: spec.scriptId, totalFrames: spec.totalSeconds * outputRate,
      tailZeroFromFrame: spec.cuts.at(-1)! * outputRate } : {
      tokenSetVersion: "android-audio/1", baselinePcmSha256: baseline.pcmSha256,
    }),
    input: { format: "WAV", encoding: "PCM_S16LE", channels: 1, sampleRates: [44100, 48000] },
    notice: "只作本机候选。使用前核对音色和来源授权。未经专业审核，不是医学建议，不能替代医生的判断。",
    instructions: [
      "这是训练口令。深吸气和慢呼气如有任务，须按训练讲解基准另交，不引用冥想声源。",
      "仅在获准的本地环境用 VoxCPM 制作。只念 text，不念标识与说明，保留数字、条件、方向和否定词。",
      "优先核对同一基准版本已有干声。逐条原速交付，不叠音乐或打点，不截字、不提速，超出预算只重做该条。",
      long ? "逐段交付，不自行拼整课。02 紧接 01 复听，不可独立起播。" : "独立十和拼接用短十分开交付，吸和呼各一条。不要合报数字和换气。",
      "按 outputRate 换算后须满足 round(输入帧数 × outputRate / 输入采样率) ≤ maxFrames，不能直接比较原 WAV 的帧数。按 file 命名，未完成可另交新 take。不得提供账号、路径、基准音原件或私密信息。",
    ],
    items,
  };
}
export type VoiceRequest = ReturnType<typeof createVoiceRequest>;

export function phraseLimit(tokens: string[], frames: (key: string) => number) {
  return tokens.reduce((total, token) => {
    const n = frames(token);
    requireVoice(n > 0, "整句缺少必需词元。");
    return total + n - Math.min(265, Math.floor(Math.min(total, n) / 2));
  }, 0);
}

export function validateVoiceRequest(value: unknown) {
  const request = value as VoiceRequest;
  requireVoice(request?.schema === "yangxia.voice-request/1" && ["proof", "full"].includes(request.mode) &&
    Array.isArray(request.items) && request.items.every(i => typeof i?.id === "string"), "请使用正式制作单，不能将示例当成任务。");
  const fresh = createVoiceRequest({ ...request, full: request.mode === "full",
    phrases: request.items.filter(i => i.id.startsWith("phrase:")).map(i => i.text) });
  requireVoice(canonicalVoiceJson(fresh) === canonicalVoiceJson(request), "任务与当前稿本、词表或预算不符，请重新出单。");
  return fresh;
}

export function readVoiceRequest(file: string) {
  const raw = readLocal(file);
  const request = validateVoiceRequest(readJson(raw));
  requireVoice(raw.equals(pretty(request)), "制作单字节有变化，请使用原始 request.json。");
  return { request, requestSha256: sha(raw) };
}

export function proofOf(request: VoiceRequest) {
  return createVoiceRequest({ kind: request.kind, timbre: request.timbre, anchorRevision: request.anchorRevision,
    jobId: request.jobId });
}
export function requestFiles(request: VoiceRequest) {
  const file = pretty(request);
  return new Map([["request.json", file], ["request.sha256", Buffer.from(sha(file) + "  request.json\n")]]);
}
