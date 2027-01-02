import { ApiError, apiRequest } from "../../lib/api.ts";
import type { SiteSheet } from "../../../../../scripts/voice-pack-cli-schema.ts";
import type { SitePack } from "./site-pack.ts";

export type Scope = "family" | "self";
export type Release = {
  id: string; revision: string; seriesId: string; releaseSeq: number; scope: Scope;
  status: "active" | "stopped" | "revoked"; expired: boolean;
  timbre: string; sourceKind: SiteSheet["sourceKind"]; default: boolean;
  mine: boolean; updatedAt: string; targets: string[];
  blocked?: boolean; blockCount?: number; canBlock?: boolean;
  sourceRef?: string; contentId?: string; compatId?: string; validUntil?: string; supersedes?: string | null;
};
export type Catalog = {
  version: string;
  releases: Release[];
  blockedIds?: string[];
  options: { id: string; kind: "managed" | "account" | "device"; label: string }[];
};
export type Change = "default" | "stop" | "revoke" | "delete";
export type Prior = "keep" | "stop" | "revoke";
export type Draft = { pack: SitePack; release?: never } | { pack?: never; release: Release };
export type Choice = {
  scope: Scope; targets: string[]; renew: string[];
  current?: Release; prior: Prior; previous?: Release; seriesId?: string; rollback?: Release;
};
export type Preview =
  | { action: "scope"; previewId: string; releaseId: string }
  | { action: "upload"; previewId: string }
  | { action: "unchanged"; version: string; releaseId: string };
export type Receipt = { ok: true; version: string; releaseId: string };
export type Expectation = { version: string; draft: Draft; choice: Choice; preview: Preview };
export const base = "/api/admin/voice-packs";
export const timeout = () => AbortSignal.timeout(30000);
const post = <T>(path: string, body: unknown) =>
  apiRequest<T>(base + path, { method: "POST", signal: timeout(), body });
export const catalog = async () => {
  const value = await apiRequest<Catalog>(base, { signal: timeout() });
  if (!value?.version || !Array.isArray(value.releases) || !Array.isArray(value.options)) {
    throw Error("当前站点未提供短口令管理，请先核对站点版本。");
  }
  return value;
};
export const active = (r: Release) => r.status === "active" && !r.expired && !r.blocked;
export const canBlock = (r: Release) => r.canBlock === true && r.blocked === false &&
  Number.isSafeInteger(r.blockCount) && (r.blockCount ?? 0) > 0 && (r.mine || r.scope === "family");
export type BlockReason = "pronunciation" | "rights";
export const blockContent = (id: string, version: string, reason: BlockReason, evidence: string) =>
  post<{ ok: boolean }>("/block", { id, version, approved: true, reason, evidence });

// 目录里看不到原对象不等于停用成功。其他管理员不可见的版本只能用本站本人操作记录核实。
export function confirmedBlock(state: Catalog, before: string, original: Release) {
  if (state.version === before) return false;
  const current = state.releases.find(r => r.id === original.id);
  if (current) return current.blocked === true && current.revision === original.revision && current.scope === original.scope;
  return Array.isArray(state.blockedIds) && state.blockedIds.includes(original.id);
}
export const scopeOf = (s: SiteSheet): Scope => s.permittedUse === "site-self" ? "self" : "family";
export const title = (r: Release) => (r.timbre === "male" ? "男声" : "女声") + " · 第 " + r.releaseSeq + " 版";
// 与安卓核对同一系列。版次只能在系列内比较，名称相同或目录顺序变化都不作为标识。
export function seriesLabel(state: Catalog, r: Release) {
  const prefix = r.seriesId.slice(0, 8);
  const collision = state.releases.some(other => other.seriesId !== r.seriesId && other.seriesId.startsWith(prefix));
  return "系列 " + (collision ? r.seriesId : prefix);
}

export const targetName = (state: Catalog, id: string) => id === "self" ? "本人" :
  state.options.find(o => o.id === id)?.label ?? "原对象已不可用";
export const audience = (state: Catalog, scope: Scope, ids: string[]) => scope === "self" ? "仅本人" :
  ids.map(id => targetName(state, id)).join("、") || "暂无可用对象";

function series(r: Release, sheet: SiteSheet) {
  return r.mine && r.scope === scopeOf(sheet) && r.timbre === sheet.timbre &&
    r.sourceKind === sheet.sourceKind && r.sourceRef === sheet.sourceRef;
}

function samePack(r: Release, sheet: SiteSheet) {
  return series(r, sheet) && r.contentId === sheet.contentId && r.compatId === sheet.compatId &&
    r.validUntil === sheet.validUntil && (r.supersedes ?? undefined) === sheet.supersedes;
}

export function compare(state: Catalog, sheet: SiteSheet) {
  const related = state.releases.filter(r => series(r, sheet)).sort((a, b) => b.releaseSeq - a.releaseSeq);
  const live = related.filter(active);
  const existing = live.find(r => samePack(r, sheet));
  return { seriesId: related[0]?.seriesId, previous: live[0], existing,
    canRollback: !!existing && existing.releaseSeq < live[0].releaseSeq };
}

export async function previewPack(version: string, draft: Draft, choice: Choice): Promise<Preview> {
  const { scope, targets, renew, seriesId, prior, rollback } = choice;
  const sheet = draft.pack?.sheet;
  const response = await post<Preview>("/preview", { version, scope, targets, renew, approved: true, ...(sheet ? {
    ...sheet, seriesId, prior, rollbackOf: rollback?.id,
  } : { releaseId: draft.release?.id }) });
  if (response?.action === "upload" && draft.pack && !choice.current && response.previewId) return response;
  if (response?.action === "scope" && response.previewId && choice.current && response.releaseId === choice.current.id) return response;
  if (response?.action === "unchanged" && response.version === version && choice.current && !renew.length &&
      response.releaseId === choice.current.id && targets.length === choice.current.targets.length &&
      targets.every(i => choice.current!.targets.includes(i))) return response;
  throw new ApiError(409, "PREVIEW_CHANGED", "站点预览与本次操作不一致，请重新核对。");
}

export async function findReceipt(previewId: string) {
  const result = await post<Receipt>("/receipt", { previewId });
  if (result?.ok && result.releaseId && result.version) return result;
  throw Error("暂未查到对应回执。");
}

// 一次授权只尝试提交一次。断网、超时和不可读响应改查回执，不能重发媒体。
export async function commit(expected: Expectation): Promise<Receipt> {
  const { draft, preview } = expected;
  if (preview.action === "unchanged") return { ok: true, version: preview.version, releaseId: preview.releaseId };
  const { previewId } = preview;
  try {
    const result = preview.action === "scope"
      ? await post<Receipt>("/scope", { previewId })
      : await apiRequest<Receipt>(base + "/publish", {
          method: "POST", signal: timeout(), shortPack: { previewId, data: draft.pack!.data },
        });
    if (result?.ok && result.releaseId && result.version) return result;
  } catch (e) {
    if (e instanceof ApiError && e.status < 500 && e.status !== 408) throw e;
  }
  try { return await findReceipt(previewId); }
  catch { throw Error("暂未收到发布回执。"); }
}

export function matches(state: Catalog, expected: Expectation, receipt: Receipt) {
  const { version, draft, choice, preview } = expected;
  if (state.version !== receipt.version || (preview.action === "unchanged") !== (version === state.version)) return false;
  const result = state.releases.find(r => r.id === receipt.releaseId);
  if (!result || !result.mine || !active(result) || result.scope !== choice.scope ||
      result.targets.length !== choice.targets.length || !choice.targets.every(id => result.targets.includes(id)) ||
      draft.pack && !samePack(result, draft.pack.sheet)) return false;
  if (preview.action !== "upload") return result.id === preview.releaseId;
  const old = choice.previous;
  if (choice.seriesId && result.seriesId !== choice.seriesId) return false;
  if (!old) return true;
  return result.releaseSeq > old.releaseSeq && state.releases.find(r => r.id === old.id)?.status ===
    ({ keep: "active", stop: "stopped", revoke: "revoked" } as const)[choice.prior];
}

export async function changePack(version: string, id: string, action: Change) {
  const receipt = await post<{ ok: boolean }>("/change", { version, id, action });
  if (!receipt?.ok) throw Error("暂未收到修改回执。");
}

export function changed(state: Catalog, version: string, original: Release, action: Change) {
  if (state.version === version) return false;
  const item = state.releases.find(r => r.id === original.id);
  if (action === "delete" || action === "revoke" && !original.mine) return !item;
  if (action === "default") return !!item?.default && active(item);
  return item?.status === (action === "stop" ? "stopped" : "revoked");
}
