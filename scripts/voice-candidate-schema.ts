import { TOKEN_SYLLABLES, voiceTokens } from "../packages/course-core/src/voice.ts";

// 本机候选交接。正式发布不消费这里的确认字段，导入方应重新核对清单和文件。
export type VoiceKind = "explanation" | "short";
export type VoiceIssue = {
  id: string;
  take?: number;
  severity: "error" | "review";
  code: string;
  message: string;
  atMs?: number;
};
export type VoiceReviewUnit = {
  id: string;
  kind: "item" | "context" | "full";
  label: string;
  text: string;
  itemIds: string[];
  file: string;
  sha256: string;
  durationMs: number;
};
export type VoiceCandidate = {
  schema: "yangxia.voice-candidate/1";
  kind: VoiceKind;
  jobId: string;
  requestSha256: string;
  timbre: string;
  anchorRevision: string;
  sourceKind: "synthetic";
  sourceRef: string;
  permittedUse: "local-review";
  allowPublish: false;
  scriptId?: string;
  tokenSetVersion?: string;
  rulesVersion: string;
  contentDigest: string;
  manifestDigest: string;
  status: "blocked" | "incomplete" | "needs-review" | "ready-to-listen";
  complete: boolean;
  proofOnly: boolean;
  requiredCount: number;
  requestedCount: number;
  readyCount: number;
  issues: VoiceIssue[];
  reviewUnits: VoiceReviewUnit[];
  files: Array<{ file: string; sha256: string; bytes: number }>;
};

/** 网页和终端共用同一套排序和字符串编码。仅接受可表示的 JSON 值。 */
export function canonicalVoiceJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalVoiceJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map(k => JSON.stringify(k) + ":" + canonicalVoiceJson(record[k])).join(",") + "}";
  }
  if (value === null || typeof value === "boolean" || typeof value === "string" || Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  throw new Error("语音文件包含不能核对的值");
}

export function voiceManifestPayload(candidate: VoiceCandidate): string {
  const { manifestDigest: _, ...rest } = candidate;
  return canonicalVoiceJson(rest);
}

export const proofTokens = ["1", "2", "3", "10", "10_short", "吸", "呼", "本组完成"].map(t => "tok:" + t);
export const proofParts = ["01", "02", "05", "07"];

// 旧计划仍能回放数字和方向的合读，新任务不能再制作它。拒绝数字和休息时长的前导零。
export function candidatePhraseTokens(text: string) {
  if (typeof text !== "string" || text.length > 48 || /[\x00-\x1f]|(?:^|\D)0\d/.test(text)) return null;
  const tokens = voiceTokens(text);
  return tokens && tokens.length > 1 && !tokens.some(t => t === "呼" || t === "吸") ? tokens : null;
}

// 不依赖 Node。按原任务集合核对每条、顺序连听和完整交付条件，含缺件或返工中的本机候选。
export function assertReviewLayout(c: VoiceCandidate): void {
  const fail = () => { throw Error("候选的试样范围、实际条目或连听顺序不符，请重新打包。"); };
  const long = c.kind === "explanation";
  const parts = ["01", "02", "03", "04", "05", "06", "07"];
  const required = long ? (c.proofOnly ? proofParts : parts).map(p => "T022-r1/" + p) :
    c.proofOnly ? proofTokens : Object.keys(TOKEN_SYLLABLES).filter(k => k !== "第").map(k => "tok:" + k);
  if ((!long && c.kind !== "short") || typeof c.proofOnly !== "boolean" || typeof c.complete !== "boolean" ||
    c.requiredCount !== (long ? 7 : 27) || !Number.isSafeInteger(c.requestedCount) || c.requestedCount < required.length ||
    c.requestedCount > required.length + (long || c.proofOnly ? 0 : 128)) fail();
  const order = c.reviewUnits.filter(u => u.kind === "item").flatMap(u => u.itemIds);
  const seen = new Set(order);
  if (seen.size !== order.length || c.readyCount !== order.length || order.length > c.requestedCount) fail();
  const extras = order.filter(id => !required.includes(id));
  if (extras.length > c.requestedCount - required.length || extras.some(id =>
      !id.startsWith("phrase:") || !candidatePhraseTokens(id.slice(7)))) fail();
  const missing = required.some(id => !seen.has(id));
  const full = !c.proofOnly && !missing && order.length === c.requestedCount;
  const status = c.issues.some(i => i.severity === "error") ? "blocked" : !full ? "incomplete" :
    c.issues.length ? "needs-review" : "ready-to-listen";
  if (full !== c.complete || c.status !== status || full && status === "blocked") fail();
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
  if (long && !same(order, required.filter(id => seen.has(id)))) fail();
  let chains = 0;
  for (const u of c.reviewUnits) {
    const ids = u.itemIds;
    if (!ids.length || ids.some(id => !seen.has(id))) fail();
    if (long) {
      const second = ids.indexOf("T022-r1/02");
      if (second !== -1 && ids[second - 1] !== "T022-r1/01") fail();
      if (u.kind === "item" && (second >= 0 ? ids.length !== 2 : ids.length !== 1)) fail();
      const seconds = ids.reduce((s, id) => s + [6, 12, 12, 5, 5, 3, 6][Number(id.slice(-2)) - 1], 0);
      const tail = u.kind !== "item" && ids.at(-1) === "T022-r1/07" ? 1 : 0;
      if (u.durationMs !== (seconds + tail) * 1000) fail();
    } else if (u.kind === "item" && ids.length !== 1) fail();
    if (u.kind === "full" || u.id === "sequence") {
      if (!same(ids, order) || (full ? u.kind !== "full" || u.id !== "full" : u.kind !== "context")) fail();
      chains++;
    } else if (u.kind !== "item" && (long || u.kind !== "context")) fail();
  }
  if (chains !== Number(order.length > 0)) fail();
}
