// 短口令与长讲解独立发布。公开选择沿用讲解的规则，许可、版次与媒体不互借。
import type { DatabaseSync } from "node:sqlite";
import { referenceCode, sourceStatements, type SiteSheet } from "../../../../scripts/voice-pack-cli-schema.ts";
import { isTeenMemberAccount, type AuthActor } from "../auth/permissions.ts";
import type { ServerContext } from "../context.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import { writeAuditLog } from "../db/audit.ts";
import { AppError, withTransaction } from "../db/lock.ts";
import {
  readStoredPack, removePackCopy, storePackCopy, verifyPack,
} from "./voice-pack-files.ts";
import { requireVoiceAdmin, snapshotVoiceGrants, voiceAdminVisible } from "./voice-store.ts";
import { lastWithdrawalRequest } from "./withdraw.ts";

const WEEK = 7 * 86_400_000;
const CONFIRM_MS = 10 * 60_000;
type Scope = "self" | "family";
type Source = "synthetic" | "recorded";
type Grant = ReturnType<typeof snapshotVoiceGrants>[number];
type Selection = {
  version: string;
  approved: true;
  scope: Scope;
  targets: string[];
  renew?: string[];
};
type Submission = Selection & SiteSheet & {
  seriesId?: string;
  prior?: "keep" | "stop" | "revoke";
  rollbackOf?: string;
};
type PreviewInput = Submission | (Selection & { releaseId: string });

type Release = {
  id: string;
  author_id: string;
  scope: Scope;
  status: "active" | "stopped" | "revoked";
  series_id: string;
  release_seq: number;
  revision: string;
  timbre: string;
  source_kind: Source;
  source_ref: string;
  valid_until: string;
  content_id: string;
  compat_id: string;
  supersedes: string | null;
  media_id: string;
  manifest_sha: string;
  gzip_sha: string;
  pcm_sha: string;
  manifest_bytes: number;
  gzip_bytes: number;
  choices: string;
  edit: string;
  updated_at: string;
};

function conflict(): never {
  throw new AppError(409, "PACK_CHANGED", "短口令的版本或发布状态已变化，请刷新列表后重新核对。");
}
function unavailable(): never {
  throw new AppError(409, "PACK_TARGET", "使用范围已变化，请重新选择账号或已绑定设备。");
}
function expired(): never {
  throw new AppError(409, "PACK_EXPIRED", "这份站点依据已到期。请重新核实使用期限后另行发布。");
}
function deadline(value: string) {
  return value === "until-revoked" ? Infinity : Date.parse(value);
}
function audit(ctx: ServerContext, actor: AuthActor, action: string) {
  writeAuditLog(ctx.getDb(), {
    actorUserId: actor.userId,
    actorSessionId: actor.sessionId,
    action: "voice-pack." + action,
    now: ctx.now(),
  });
}
function epoch(db: DatabaseSync, key: string) {
  return String(db.prepare("SELECT value FROM voice_epochs WHERE key=?").get(key)?.value ?? "");
}
const privateCatalog = (author: string) => "pack-self:" + sha256Hex(author);
const familyCatalog = "pack-family";
// 私人停用的影响和可见性都只限于作者本人；家庭目录中的同内容跨发布者停用。
const domain = (scope: Scope, author: string) => scope === "self" ? "self:" + author : "family";
function isBlocked(db: DatabaseSync, scope: Scope, author: string, content: string) {
  return !!db.prepare("SELECT 1 FROM voice_pack_blocks WHERE domain=? AND content_id=?").get(domain(scope, author), content);
}

function markEdit(db: DatabaseSync, scope: Scope, author: string) {
  const key = scope === "self" ? privateCatalog(author) : familyCatalog;
  db.prepare("INSERT OR REPLACE INTO voice_epochs VALUES (?,?)").run(key, newId());
}
function files(r: Release) {
  return {
    timbre: r.timbre, contentId: r.content_id, compatId: r.compat_id, manifestSha256: r.manifest_sha,
    gzipSha256: r.gzip_sha, pcmSha256: r.pcm_sha, manifestBytes: r.manifest_bytes, gzipBytes: r.gzip_bytes,
  };
}

function visible(ctx: ServerContext, actor: AuthActor) {
  const { available, choices, audienceVersion } = voiceAdminVisible(ctx, actor);
  const db = ctx.getDb();
  const rows = db.prepare(`SELECT * FROM voice_pack_releases WHERE author_id=? OR
    (scope='family' AND status<>'revoked') ORDER BY updated_at DESC,release_seq DESC,id`).all(actor.userId) as Release[];
  const preferred = epoch(db, "pack-default");
  const now = ctx.now().getTime();
  // 独立档案状态不能进入其他管理员的版本号。长讲解独立编辑也不作废短包的预览。
  const version = sha256Hex(JSON.stringify([
    audienceVersion, preferred, epoch(db, privateCatalog(actor.userId)), epoch(db, familyCatalog),
    rows.map(r => [r.id, r.edit, deadline(r.valid_until) > now]),
  ]));
  return { rows, available, choices, version, preferred, now };
}

export function voicePackAdminState(ctx: ServerContext, actor: AuthActor) {
  const { rows, choices, version, preferred, now } = visible(ctx, actor);
  const db = ctx.getDb();
  // 仅回读本会话用户明确提交的目标编号。关联停用的他人已撤回版本仍不可见。
  const blockedIds = db.prepare("SELECT release_id FROM voice_pack_blocks WHERE actor_id=? ORDER BY release_id")
    .all(actor.userId).map(row => String(row.release_id));
  const counts = new Map<string, number>();
  const key = (r: Release) => r.scope + ":" + r.content_id;
  for (const r of rows) counts.set(key(r), (counts.get(key(r)) ?? 0) + 1);
  return {
    version, blockedIds,
    options: choices,
    releases: rows.map(r => {
      const mine = r.author_id === actor.userId;
      const blocked = isBlocked(db, r.scope, r.author_id, r.content_id);
      const selected = new Set<string>(mine ? JSON.parse(r.choices) : []);
      return {
        id: r.id, seriesId: r.series_id, revision: r.revision, releaseSeq: r.release_seq, scope: r.scope,
        status: r.status, timbre: r.timbre, sourceKind: r.source_kind, mine, updatedAt: r.updated_at,
        blocked, blockCount: counts.get(key(r))!, canBlock: !blocked,
        expired: !(deadline(r.valid_until) > now),
        default: preferred === r.id && r.status === "active" && deadline(r.valid_until) > now,
        targets: choices.filter(o => selected.has(sha256Hex(o.id))).map(o => o.id),
        ...(mine ? {
          contentId: r.content_id, compatId: r.compat_id, sourceRef: r.source_ref, validUntil: r.valid_until,
          supersedes: r.supersedes,
        } : {}),
      };
    }),
  };
}

// 新版也要另选接收人。只改范围时，未勾选重新授权的对象保留原许可，原来无档案的不能补发。
function audience(ctx: ServerContext, actor: AuthActor, input: Selection,
  available: ReturnType<typeof visible>["available"], current?: Release) {
  const targets = new Set(input.targets);
  if (input.scope === "self") {
    if (targets.size) unavailable();
    targets.add("self");
    available.push({ id: "self", kind: "account", user: actor.userId, label: "本人" });
  }
  const selected = available.filter(o => targets.has(o.id));
  if (!targets.size || selected.length !== targets.size || input.renew?.some(id => !targets.has(id))) unavailable();
  const db = ctx.getDb();
  const old = new Set<string>(current ? JSON.parse(current.choices) : []);
  const existing = current ? db.prepare("SELECT * FROM voice_pack_grants WHERE release_id=?").all(current.id) as Grant[] : [];
  const recipients = selected.map(o => {
    const key = sha256Hex(o.id);
    const keep = old.has(key) && !input.renew?.includes(o.id);
    const grants = keep ? existing.filter(g => g.choice === key) : snapshotVoiceGrants(db, o);
    return { key, grants, hidden: o.kind === "account", accountEpoch: epoch(db, "user:" + o.user) };
  });
  const unchanged = !input.renew?.length && old.size === recipients.length && recipients.every(r => old.has(r.key));
  return { recipients, unchanged };
}

function resolve(ctx: ServerContext, actor: AuthActor, input: PreviewInput) {
  const { available, rows, version, now } = visible(ctx, actor);
  if (version !== input.version || !input.approved) conflict();
  const mine = rows.filter(r => r.author_id === actor.userId && r.scope === input.scope);
  let current: Release | undefined, previous: Release | undefined, rollback: Release | undefined;
  let series: { id: string; highest: number } | undefined;
  let lineage = "";
  if ("releaseId" in input) {
    current = mine.find(r => r.id === input.releaseId && r.status === "active");
    if (!current) conflict();
  } else {
    if (input.schema !== "yangxia.site-short/1" || !input.allRolesReviewed ||
        input.sourceStatement !== sourceStatements[input.sourceKind] ||
        input.permittedUse !== "site-" + input.scope || input.attestationVersion !== "short-site-1")
      throw new AppError(400, "PACK_USE", "请先核实站点存储和本次接收范围的使用依据。");
    if (!(deadline(input.validUntil) > now)) expired();
    if (input.supersedes === input.contentId) conflict();
    if (isBlocked(ctx.getDb(), input.scope, actor.userId, input.contentId))
      throw new AppError(409, "PACK_CONTENT_BLOCKED", "当前范围已停用这份口令内容。请更换内容并重新核定后再发布。");
    lineage = sha256Hex(JSON.stringify([input.scope, input.timbre, input.sourceKind, input.sourceRef]));
    series = ctx.getDb().prepare("SELECT id,highest FROM voice_pack_series WHERE author_id=? AND lineage=?")
      .get(actor.userId, lineage) as typeof series;
    const candidates = mine.filter(r => r.series_id === series?.id && r.status === "active" && deadline(r.valid_until) > now)
      .sort((a, b) => b.release_seq - a.release_seq);
    previous = candidates[0];
    if (input.seriesId && input.seriesId !== series?.id) conflict();
    const exact = candidates.filter(r => r.content_id === input.contentId && r.compat_id === input.compatId &&
      r.valid_until === input.validUntil && r.supersedes === (input.supersedes ?? null));
    if (input.rollbackOf) {
      rollback = exact.find(r => r.id === input.rollbackOf);
      if (!rollback || !input.seriesId || !previous || rollback.release_seq >= previous.release_seq ||
          rollback.manifest_sha !== input.manifestSha256 || rollback.gzip_sha !== input.gzipSha256 ||
          rollback.pcm_sha !== input.pcmSha256) conflict();
    } else current = exact[0];
    // 防止将同一目录的替换无意改为新建。已删除的全系列仅保留最高序号，重新发布仍从该序号递增。
    if (!current && !input.seriesId && mine.some(r => r.series_id === series?.id)) conflict();
    if (input.prior && input.prior !== "keep" && (!previous || current)) conflict();
  }
  if (current) {
    if (!(deadline(current.valid_until) > now)) expired();
    readStoredPack(ctx, current.media_id, files(current));
  }
  if (rollback) readStoredPack(ctx, rollback.media_id, files(rollback));
  const { recipients, unchanged } = audience(ctx, actor, input, available, current);
  const action = current ? unchanged ? "unchanged" : "scope" : "upload";
  return { input, session: actor.sessionId, action, current, series, lineage, previous, rollback, recipients };
}

export function previewVoicePack(ctx: ServerContext, actor: AuthActor, input: PreviewInput) {
  return resolve(ctx, actor, input);
}

type Resolved = ReturnType<typeof resolve>;
function frozenGrants(preview: Resolved, live: Resolved): Grant[] {
  if (live.action !== preview.action || live.current?.id !== preview.current?.id ||
      live.previous?.id !== preview.previous?.id || live.series?.id !== preview.series?.id ||
      live.series?.highest !== preview.series?.highest || live.rollback?.id !== preview.rollback?.id) conflict();
  const result: Grant[] = [];
  for (const p of preview.recipients) {
    const target = live.recipients.find(r => r.key === p.key);
    if (!target || target.accountEpoch !== p.accountEpoch) unavailable();
    for (const g of p.grants) {
      const present = target.grants.some(t => t.profile_id === g.profile_id && t.grant_id === g.grant_id &&
        t.user_id === g.user_id && t.bound_id === g.bound_id && t.withdrawal === g.withdrawal);
      if (present) result.push(g);
      else if (!p.hidden) unavailable(); // 不通过失败信息泄露他人的独立档案状态。
    }
  }
  return result;
}

function restrict(db: DatabaseSync, release: Release, action: "stop" | "revoke", now: string) {
  if (release.status === "revoked" || (action === "stop" && release.status !== "active")) conflict();
  if (action === "revoke") db.prepare("DELETE FROM voice_pack_grants WHERE release_id=?").run(release.id);
  db.prepare("UPDATE voice_pack_releases SET status=?,edit=?,updated_at=? WHERE id=?").run(
    action === "stop" ? "stopped" : "revoked", newId(), now, release.id,
  );
}

function addRevision(ctx: ServerContext, actor: AuthActor, live: Resolved, data: Buffer, choices: string,
  onWrite: (cleanup: () => void) => void) {
  const { input, series, previous, rollback } = live;
  if ("releaseId" in input) conflict();
  const { manifestBytes, gzipBytes } = verifyPack(data, input);
  const db = ctx.getDb();
  const now = ctx.now().toISOString();
  const seq = (series?.highest ?? 0) + 1;
  const seriesId = series?.id ?? newId();
  if (!Number.isSafeInteger(seq)) conflict();
  if (!series) db.prepare("INSERT INTO voice_pack_series VALUES (?,?,?,?)").run(seriesId, actor.userId, live.lineage, seq);
  else db.prepare("UPDATE voice_pack_series SET highest=? WHERE id=?").run(seq, seriesId);
  const id = newId(), revision = newId();
  // 发布依据与文件分开。收到并核实全部新文件后，才能在同作者同系列内复用完全相同的字节。
  // 旧授权、旧对象以及同声关系均不沿用。旧文件损坏不阻止重新提交合格原件。
  const same = db.prepare(`SELECT * FROM voice_pack_releases WHERE series_id=? AND author_id=?
    AND content_id=? AND compat_id=? AND manifest_sha=? AND gzip_sha=? AND pcm_sha=?
    ORDER BY release_seq DESC LIMIT 1`)
    .get(seriesId, actor.userId, input.contentId, input.compatId, input.manifestSha256, input.gzipSha256,
      input.pcmSha256) as Release | undefined;
  let mediaId = newId();
  if (same) {
    try {
      if (readStoredPack(ctx, same.media_id, files(same)).equals(data)) mediaId = same.media_id;
    } catch (e) {
      if (!(e instanceof AppError) || e.code !== "PACK_STORAGE") throw e;
    }
  }
  if (mediaId !== same?.media_id) onWrite(storePackCopy(ctx, mediaId, data));
  requireVoiceAdmin(ctx, actor);
  if (!(deadline(input.validUntil) > ctx.now().getTime())) expired();
  if (previous && !(deadline(previous.valid_until) > ctx.now().getTime())) conflict();
  if (previous && input.prior && input.prior !== "keep") restrict(db, previous, input.prior, now);
  db.prepare(`INSERT INTO voice_pack_releases (
    id,author_id,scope,status,series_id,release_seq,revision,timbre,source_kind,source_ref,permitted_use,
    attestation,valid_until,approved_at,content_id,compat_id,supersedes,rollback_of,media_id,
    manifest_sha,gzip_sha,pcm_sha,manifest_bytes,gzip_bytes,choices,edit,updated_at)
    VALUES (?,?,?,'active',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, actor.userId, input.scope, seriesId, seq, revision, input.timbre, input.sourceKind, input.sourceRef,
      input.permittedUse, input.attestationVersion, input.validUntil, now, input.contentId, input.compatId,
      input.supersedes ?? null, rollback?.id ?? null, mediaId, input.manifestSha256, input.gzipSha256,
      input.pcmSha256, manifestBytes, gzipBytes, choices, newId(), now);
  return id;
}

// 回执对原网页会话短时可查。成功回执只说明首次提交已落库，之后是否仍在用另看目录。
export function voicePackReceipt(ctx: ServerContext, actor: AuthActor, id: string, digest?: string) {
  requireVoiceAdmin(ctx, actor);
  const row = ctx.getDb().prepare(`SELECT digest,version,release_id,created_at FROM voice_pack_receipts
    WHERE preview_id=? AND session_id=?`).get(id, actor.sessionId);
  if (!row) return;
  const age = ctx.now().getTime() - Number(row.created_at);
  if (age < 0 || age >= CONFIRM_MS) return;
  if (digest !== undefined && row.digest !== digest) conflict();
  return { version: String(row.version), releaseId: String(row.release_id) };
}

export function publishVoicePack(ctx: ServerContext, actor: AuthActor, previewId: string, preview: Resolved, data: Buffer | null) {
  if (actor.sessionId !== preview.session || preview.action !== (data ? "upload" : "scope")) conflict();
  const db = ctx.getDb();
  let cleanup: (() => void) | undefined;
  try {
    return withTransaction(db, () => {
      const digest = data ? sha256Hex(data) : "scope";
      const previous = voicePackReceipt(ctx, actor, previewId, digest);
      if (previous) return previous;
      const live = resolve(ctx, actor, preview.input);
      const grants = frozenGrants(preview, live);
      const choices = JSON.stringify(live.recipients.map(r => r.key));
      let id: string;
      if (data) id = addRevision(ctx, actor, live, data, choices, remove => { cleanup = remove; });
      else {
        if (!live.current) conflict();
        id = live.current.id;
        db.prepare("UPDATE voice_pack_releases SET choices=?,edit=?,updated_at=? WHERE id=?")
          .run(choices, newId(), ctx.now().toISOString(), id);
        db.prepare("DELETE FROM voice_pack_grants WHERE release_id=?").run(id);
      }
      const insert = db.prepare(`INSERT INTO voice_pack_grants
        (release_id,permission,user_id,profile_id,grant_id,bound_id,withdrawal,choice) VALUES (?,?,?,?,?,?,?,?)`);
      for (const g of grants)
        insert.run(id, g.permission, g.user_id, g.profile_id, g.grant_id, g.bound_id, g.withdrawal, g.choice);
      markEdit(db, live.input.scope, actor.userId);
      audit(ctx, actor, data ? "publish" : "scope");
      const version = visible(ctx, actor).version;
      const time = ctx.now().getTime();
      db.prepare("DELETE FROM voice_pack_receipts WHERE created_at<=? OR created_at>?").run(time - CONFIRM_MS, time);
      db.prepare("INSERT INTO voice_pack_receipts VALUES (?,?,?,?,?,?)")
        .run(previewId, actor.sessionId, id, digest, version, time);
      return { version, releaseId: id };
    });
  } catch (e) {
    cleanup?.();
    if (e instanceof AppError) throw e;
    throw new AppError(503, "PACK_STORAGE", "未能保存短口令，请核对服务器存储后重试。");
  }
}

/** 独立于停止新用、单版撤回与清理文件。依据只写本地管理记录，不写入审计文本和手机响应。 */
export function blockVoiceContent(ctx: ServerContext, actor: AuthActor, input: {
  version: string; id: string; approved: true; reason: "pronunciation" | "rights"; evidence: string;
}) {
  const db = ctx.getDb();
  withTransaction(db, () => {
    const { rows, version } = visible(ctx, actor);
    const target = rows.find(r => r.id === input.id);
    if (!target || input.version !== version || input.approved !== true || typeof input.evidence !== "string" ||
        !referenceCode.test(input.evidence) || !["pronunciation", "rights"].includes(input.reason) ||
        isBlocked(db, target.scope, target.author_id, target.content_id)) conflict();
    const now = ctx.now().toISOString();
    db.prepare(`INSERT INTO voice_pack_blocks
      (domain,content_id,release_id,actor_id,reason,evidence,created_at) VALUES (?,?,?,?,?,?,?)`)
      .run(domain(target.scope, target.author_id), target.content_id, target.id, actor.userId,
        input.reason, input.evidence, now);
    // 能继续播放的所有同范围版本一定在此目录内。旧撤回记录不复活，旧预览随目录代次失效。
    for (const r of rows) {
      if (r.content_id === target.content_id && r.scope === target.scope && r.status !== "revoked")
        restrict(db, r, "revoke", now);
    }
    markEdit(db, target.scope, target.author_id);
    audit(ctx, actor, "block");
  });
}

export function changeVoicePack(ctx: ServerContext, actor: AuthActor, input: {
  version: string; id: string; action: "default" | "stop" | "revoke" | "delete";
}) {
  const db = ctx.getDb();
  withTransaction(db, () => {
    const { rows, version } = visible(ctx, actor);
    const r = rows.find(row => row.id === input.id);
    if (version !== input.version || !r) conflict();
    if (input.action === "default") {
      if (r.scope !== "family" || r.status !== "active") conflict();
      if (!(deadline(r.valid_until) > ctx.now().getTime())) expired();
      readStoredPack(ctx, r.media_id, files(r));
      db.prepare("INSERT OR REPLACE INTO voice_epochs VALUES ('pack-default',?)").run(r.id);
    } else if (input.action === "delete") {
      if (r.author_id !== actor.userId || r.status !== "revoked") conflict();
      // 只有撤回另行提交后才允许删除。任何引用仍在，副本都不能删。
      if (!db.prepare("SELECT 1 FROM voice_pack_releases WHERE media_id=? AND id<>?").get(r.media_id, r.id))
        removePackCopy(ctx, r.media_id);
      db.prepare("DELETE FROM voice_pack_releases WHERE id=?").run(r.id);
    } else restrict(db, r, input.action, ctx.now().toISOString());
    markEdit(db, r.scope, r.author_id);
    audit(ctx, actor, input.action);
  });
}

function audienceRights(ctx: ServerContext, actor: AuthActor, profileId: string) {
  const db = ctx.getDb();
  const bound = actor.sessionKind === "mobile_bound";
  if (bound ? actor.boundProfileId !== profileId :
      actor.sessionKind !== "mobile_account" || actor.boundProfileId !== null || isTeenMemberAccount(db, actor)) return { packs: [], blockedContentIds: [] };
  const session = db.prepare(`SELECT expires_at,absolute_expires_at FROM auth_sessions s
    JOIN users u ON s.user_id=u.id WHERE s.id=? AND s.user_id=? AND s.kind=? AND bound_profile_id IS ?
    AND revoked_at IS NULL AND u.disabled_at IS NULL`).get(actor.sessionId, actor.userId, actor.sessionKind, actor.boundProfileId);
  if (!session) return { packs: [], blockedContentIds: [] };
  const now = ctx.now().getTime();
  const until = Math.min(now + WEEK, Date.parse(String(session.expires_at)), Date.parse(String(session.absolute_expires_at)));
  if (!(until > now)) return { packs: [], blockedContentIds: [] };
  // 缩小范围或撤回单版后，仍可向原许可对应的接收人告知同内容停用。只下发必需摘要。
  const blockedContentIds = db.prepare(`SELECT DISTINCT b.content_id FROM voice_pack_blocks b
    JOIN voice_pack_recipients a ON a.domain=b.domain AND a.content_id=b.content_id
    JOIN profiles p ON p.id=a.profile_id
    WHERE a.user_id=? AND a.profile_id=? AND a.grant_id=p.grant_id AND a.bound_id=?
      AND p.identity_state='active' AND p.adult_pending=0 AND p.withdraw_requested_at IS NULL
      AND p.age IN ('a18','a40') AND p.grant_id<>''
      AND (a.bound_id<>'' OR (CASE WHEN p.is_managed=1 THEN p.member_user_id ELSE p.owner_user_id END)=a.user_id)
    ORDER BY b.content_id`).all(actor.userId, profileId, bound ? actor.sessionId : "").map(b => String(b.content_id));
  const blocked = new Set(blockedContentIds);
  // 只读原授权。代管者不是接收者，重新扫码也不是原设备许可。旧版停止时不给新下载、不续期。
  const rows = db.prepare(`SELECT r.*,g.permission FROM voice_pack_grants g
    JOIN voice_pack_releases r ON r.id=g.release_id JOIN profiles p ON p.id=g.profile_id JOIN users u ON u.id=r.author_id
    WHERE p.identity_state='active' AND p.adult_pending=0 AND p.withdraw_requested_at IS NULL
    AND p.age IN ('a18','a40') AND p.grant_id<>'' AND g.grant_id=p.grant_id AND g.withdrawal IS ?
    AND g.user_id=? AND g.bound_id IS ? AND p.id=? AND u.role='admin' AND u.disabled_at IS NULL
    AND (r.status='active' OR (r.status='stopped' AND r.updated_at>?))
    AND ((g.bound_id IS NOT NULL AND (p.is_managed=1 OR p.owner_user_id=r.author_id))
      OR (g.bound_id IS NULL AND (CASE WHEN p.is_managed=1 THEN p.member_user_id ELSE p.owner_user_id END)=g.user_id))
    ORDER BY r.scope='self' DESC,r.series_id,r.release_seq DESC`)
    .all(lastWithdrawalRequest(db, profileId) ?? null, actor.userId, bound ? actor.sessionId : null, profileId,
      new Date(now - WEEK).toISOString()) as (Release & { permission: string })[];
  const preferred = epoch(db, "pack-default");
  const packs = rows.filter(r => !blocked.has(r.content_id) && deadline(r.valid_until) > now).map(r => ({
    ...files(r),
    revision: r.revision,
    permission: r.permission,
    until: Math.min(until, deadline(r.valid_until), r.status === "active" ? Infinity : Date.parse(r.updated_at) + WEEK),
    seriesId: r.series_id,
    releaseSeq: r.release_seq,
    sourceKind: r.source_kind,
    bytes: r.manifest_bytes + r.gzip_bytes + 4,
    scope: r.scope,
    default: preferred === r.id && r.status === "active",
    supersedes: r.supersedes,
    canStart: r.status === "active",
  }));
  return { packs, blockedContentIds };
}

export function voicePackRights(ctx: ServerContext, actor: AuthActor, profileId: string) {
  const { packs, blockedContentIds } = audienceRights(ctx, actor, profileId);
  return { allowedPermissions: packs.map(p => p.permission), packs, blockedContentIds };
}

// 路由在读取前和发送前均按当前档案、原课和实际许可复核。数据只按本地授权目录定位。
export function readVoicePack(ctx: ServerContext, pack: ReturnType<typeof audienceRights>["packs"][number]) {
  const r = ctx.getDb().prepare(`SELECT r.* FROM voice_pack_releases r
    JOIN voice_pack_grants g ON g.release_id=r.id WHERE r.status='active' AND r.revision=? AND g.permission=?
      AND NOT EXISTS (SELECT 1 FROM voice_pack_recipients a JOIN voice_pack_blocks b
        ON b.domain=a.domain AND b.content_id=a.content_id WHERE a.content_id=r.content_id AND a.profile_id=g.profile_id
        AND a.grant_id=g.grant_id AND a.user_id=g.user_id AND a.bound_id=coalesce(g.bound_id,''))`)
    .get(pack.revision, pack.permission) as Release | undefined;
  if (!r || !pack.canStart || !(Math.min(pack.until, deadline(r.valid_until)) > ctx.now().getTime()) ||
      r.content_id !== pack.contentId || r.compat_id !== pack.compatId) conflict();
  return readStoredPack(ctx, r.media_id, files(r));
}
