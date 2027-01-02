// 站点用途与本机核听、自用采用单严格分开。终端与网页共用同一份字段和核定词。
export const packFiles = ["audio_manifest.json", "audio_pcm.gz", "site.json"] as const;
export const maxPack = 16 * 1024 * 1024;
export const maxIndex = 1024 * 1024;
export const maxSheet = 8192;
export const referenceCode = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
export const sourceStatements = {
  recorded: "我已核实整包人声均为我的真实录音，有权在本站按核定范围存储和下发。",
  synthetic: "我已另行核实全部合成角色的声源及使用依据，获准在本站按核定范围存储和下发。",
};
export type PackEvidence = {
  timbre: "male" | "female";
  contentId: string; compatId: string; manifestSha256: string; gzipSha256: string; pcmSha256: string;
};
export type SiteSheet = PackEvidence & {
  schema: "yangxia.site-short/1";
  attestationVersion: "short-site-1";
  sourceKind: keyof typeof sourceStatements;
  sourceRef: string;
  sourceStatement: string;
  permittedUse: "site-self" | "site-family";
  validUntil: string;
  supersedes?: string;
  allRolesReviewed: true;
};
export const digestKeys = ["contentId", "compatId", "manifestSha256", "gzipSha256", "pcmSha256"] as const;
export const onlyLocal = "仅限本机的试听、个人采用包和原件目录不能在本站发布。请另用有站点分发依据的独立制作件。";

export function validTerm(value: unknown) {
  if (value === "until-revoked") return true;
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && time > Date.now() && new Date(time).toISOString() === value;
}

export function readSiteSheet(value: unknown): SiteSheet {
  const s = value as SiteSheet;
  const keys = ["schema", "attestationVersion", "timbre", ...digestKeys, "sourceKind", "sourceRef",
    "permittedUse", "validUntil", "sourceStatement", "allRolesReviewed"];
  if (s && Object.hasOwn(s, "supersedes")) keys.push("supersedes");
  if (!s || s.schema !== "yangxia.site-short/1" || s.attestationVersion !== "short-site-1" ||
      Object.keys(s).length !== keys.length || !keys.every(k => Object.hasOwn(s, k))) throw Error(onlyLocal);
  if (!digestKeys.every(k => typeof s[k] === "string" && /^[0-9a-f]{64}$/.test(s[k])) ||
      (s.timbre !== "male" && s.timbre !== "female")) throw Error("请重新核对本站核定单的音色及文件摘要。");
  if ((s.sourceKind !== "recorded" && s.sourceKind !== "synthetic") || s.sourceStatement !== sourceStatements[s.sourceKind] ||
      s.allRolesReviewed !== true || typeof s.sourceRef !== "string" || !referenceCode.test(s.sourceRef) ||
      (s.permittedUse !== "site-self" && s.permittedUse !== "site-family")) {
    throw Error("本站核定单缺少对应的来源声明、授权依据编号、范围或全部角色核听确认。");
  }
  if (Object.hasOwn(s, "supersedes") && (typeof s.supersedes !== "string" || !/^[0-9a-f]{64}$/.test(s.supersedes)
      || s.supersedes === s.contentId)) throw Error("前代须为已核准的另一套内置人声内容编号。");
  if (!validTerm(s.validUntil)) throw Error("请重新核对使用期限。依据须仍有效并注明 UTC 截止时刻或明确可用至撤回。");
  return s;
}
