// 本机发布索引与可选的播放副本（支持多篇受控稿本 × 多套音色并存）。课程访问及匹配另由单课路由检查。
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { requireLiveSession } from "../auth/middleware.ts";
import { isTeenMemberAccount, type AuthActor } from "../auth/permissions.ts";
import type { ServerContext } from "../context.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import { writeAuditLog } from "../db/audit.ts";
import { AppError, withTransaction } from "../db/lock.ts";
import {
  DEFAULT_SCRIPT_ID,
  DEFAULT_TIMBRE,
  getVoiceScript,
  isValidTimbreId,
  listVoiceScripts,
  type VoiceScriptSpec,
} from "./voice-scripts.ts";
import { lastWithdrawalRequest } from "./withdraw.ts";

const WEEK = 7 * 86_400_000;
type Scope = "self" | "family";
type Release = {
  id: string;
  author_id: string;
  scope: Scope;
  status: "active" | "stopped" | "revoked";
  script_id: string;
  timbre: string;
  revision: string;
  digest: string;
  choices: string;
  edit: string;
  updated_at: string;
};
type Option = {
  id: string;
  kind: "managed" | "account" | "device";
  label: string;
  user: string;
  profile?: string;
  binding?: string;
};
type Grant = {
  profile_id: string;
  grant_id: string;
  withdrawal: string | null;
  user_id: string;
  choice: string;
  permission: string;
  bound_id: string | null;
};
export type VoiceSelection = {
  version: string;
  scope: Scope;
  targets: string[];
  releaseId?: string;
  renew?: string[];
  scriptId?: string;
  timbre?: string;
  setDefaultTimbre?: boolean;
};

function conflict(): never {
  throw new AppError(409, "VOICE_CHANGED", "发布状态已变化，请重新加载当前讲解，再核对使用范围。");
}
function unavailable(): never {
  throw new AppError(409, "VOICE_TARGET", "使用范围已变化，请重新选择账号或已绑定设备。");
}
function epoch(db: DatabaseSync, key: string): string {
  return String(db.prepare("SELECT value FROM voice_epochs WHERE key=?").get(key)?.value ?? "");
}
// 发布后又撤回、删除时，列表可能与发布前完全相同。分开留代次，私用录音的变化仅本人可见。
const privateCatalog = (author: string) => "catalog:self:" + sha256Hex(author);
const familyCatalog = "catalog:family";
function advanceCatalog(db: DatabaseSync, key: string) {
  db.prepare("INSERT OR REPLACE INTO voice_epochs(key,value) VALUES (?,?)").run(key, newId());
}
function generation(db: DatabaseSync) {
  const site = epoch(db, "site");
  if (!/^[0-9a-f]{32}$/.test(site)) throw new AppError(503, "VOICE_STORAGE", "请核对跟练声音的存储状态。");
  return site;
}
export function currentDefaultTimbre(db: DatabaseSync): string {
  const raw = epoch(db, "default_timbre");
  if (!raw || !isValidTimbreId(raw) || raw === DEFAULT_TIMBRE) return DEFAULT_TIMBRE;
  const hasActiveFamily = db
    .prepare("SELECT 1 FROM voice_releases WHERE scope='family' AND status='active' AND timbre=? LIMIT 1")
    .get(raw);
  return hasActiveFamily ? raw : DEFAULT_TIMBRE;
}

// 在撤回、离任的原事务内清理。旧 021 库可能留有已失效的默认值，新增同音色之前也要核对。
export function clearInactiveVoiceDefault(db: DatabaseSync) {
  db.prepare(`DELETE FROM voice_epochs WHERE key='default_timbre' AND NOT EXISTS (
    SELECT 1 FROM voice_releases WHERE scope='family' AND status='active' AND timbre=voice_epochs.value
  )`).run();
}

export function requireVoiceAdmin(ctx: ServerContext, actor: AuthActor) {
  if (actor.sessionKind !== "web" || actor.role !== "admin")
    throw new AppError(403, "VOICE_ADMIN_ONLY", "请由管理员登录网页管理跟练声音。");
  requireLiveSession(ctx.getDb(), actor, ctx.now());
}

const ADULT = `p.identity_state='active' AND p.adult_pending=0 AND p.withdraw_requested_at IS NULL
  AND p.age IN ('a18','a40') AND p.grant_id<>''`;

function options(db: DatabaseSync, actor: AuthActor, now: string): Option[] {
  // 账号名单按已有公开信息取，不能根据独立档案是否存在、是否适配或是否已撤回筛选。
  const result: Option[] = db
    .prepare("SELECT id,username FROM users WHERE disabled_at IS NULL ORDER BY username")
    .all()
    .map((u) => ({
      id: "account:" + u.id,
      user: String(u.id),
      kind: "account",
      label: String(u.username),
    }));
  const members = db
    .prepare(`SELECT p.code,p.id,u.id AS member,u.username FROM profiles p
    JOIN users u ON p.member_user_id=u.id AND u.disabled_at IS NULL
    WHERE p.is_managed=1 AND ${ADULT} ORDER BY p.code`)
    .all();
  for (const r of members) {
    result.push({
      id: "managed:" + r.id + ":" + r.member,
      kind: "managed",
      label: r.code + " · " + r.username,
      user: String(r.member),
      profile: String(r.id),
    });
  }
  const devices = db
    .prepare(`SELECT s.id,s.user_id,s.device_name,p.id AS profile,p.code
    FROM profiles p JOIN auth_sessions s ON p.id=s.bound_profile_id JOIN users u ON s.user_id=u.id
    WHERE (p.is_managed=1 OR p.owner_user_id=?) AND ${ADULT} AND u.disabled_at IS NULL
    AND s.kind='mobile_bound' AND s.revoked_at IS NULL AND s.expires_at>? AND s.absolute_expires_at>?
    ORDER BY p.code,s.created_at,s.id`)
    .all(actor.userId, now, now);
  for (const r of devices) {
    result.push({
      id: "device:" + r.id,
      kind: "device",
      label: r.code + " · " + (r.device_name || "扫码设备") + " · " + String(r.id).slice(-6),
      user: String(r.user_id),
      profile: String(r.profile),
      binding: String(r.id),
    });
  }
  return result;
}

function eligibleProfiles(db: DatabaseSync, o: Pick<Option, "user" | "profile">) {
  const rows = db
    .prepare(`SELECT p.id,p.grant_id FROM profiles p WHERE ${ADULT} AND
    ${o.profile ? "p.id=?" : "p.owner_user_id=? AND p.is_managed=0"} ORDER BY p.id`)
    .all(o.profile ?? o.user);
  return rows.map((p) => ({
    profile_id: String(p.id),
    grant_id: String(p.grant_id),
    withdrawal: lastWithdrawalRequest(db, String(p.id)) ?? null,
  }));
}

function visible(ctx: ServerContext, actor: AuthActor) {
  requireVoiceAdmin(ctx, actor);
  const db = ctx.getDb();
  const rows = db
    .prepare(`SELECT * FROM voice_releases WHERE author_id=? OR
    (scope='family' AND status<>'revoked') ORDER BY updated_at DESC,id`)
    .all(actor.userId) as Release[];
  const available = options(db, actor, ctx.now().toISOString());
  // 除界面可见的选择外，只核对管理员本人的独立档案。其他账号的独立档案和收听许可不进版本。
  const choices = available.map(({ id, kind, label }) => ({ id, kind, label }));
  const version = sha256Hex(
    JSON.stringify([
      generation(db),
      epoch(db, "rollback"),
      epoch(db, "default_timbre"),
      actor.userId,
      epoch(db, "user:" + actor.userId),
      epoch(db, privateCatalog(actor.userId)),
      epoch(db, familyCatalog),
      choices,
      eligibleProfiles(db, { user: actor.userId }),
      rows.map((r) => [r.id, r.edit]),
    ]),
  );
  const audienceVersion = sha256Hex(JSON.stringify([
    generation(db), epoch(db, "rollback"), actor.userId, epoch(db, "user:" + actor.userId),
    choices, eligibleProfiles(db, { user: actor.userId }),
  ]));
  return { rows, version, available, choices, audienceVersion };
}

export function voiceAdminState(ctx: ServerContext, actor: AuthActor) {
  const db = ctx.getDb();
  const { rows, version, choices } = visible(ctx, actor);
  return {
    version,
    restored: !!epoch(db, "restored") && !rows.some((r) => r.status === "active"),
    defaultTimbre: currentDefaultTimbre(db),
    scripts: listVoiceScripts().map((s) => ({
      scriptId: s.scriptId,
      title: s.title,
      totalSeconds: s.totalSeconds,
      wavBytes: s.wavBytes,
    })),
    options: choices,
    releases: rows.map((r) => {
      const mine = r.author_id === actor.userId;
      const chosen = new Set<string>(mine ? JSON.parse(r.choices) : []);
      const spec = getVoiceScript(r.script_id);
      return {
        id: r.id,
        scope: r.scope,
        status: r.status,
        scriptId: r.script_id,
        scriptTitle: spec?.title ?? r.script_id,
        scopeNote: spec?.scopeNote,
        totalSeconds: spec?.totalSeconds ?? 50,
        timbre: r.timbre,
        ...(mine ? { digest: r.digest } : {}),
        mine,
        updatedAt: r.updated_at,
        targets: choices.filter((o) => chosen.has(sha256Hex(o.id))).map((o) => o.id),
      };
    }),
  };
}

// 先冻结意向，再在服务端解析；即使旧选择没有绑定到任何档案也不能自动重新解析。
function snapshot(db: DatabaseSync, o: Option): Grant[] {
  return eligibleProfiles(db, o).map((p) => ({
    ...p,
    user_id: o.user,
    bound_id: o.binding ?? null,
    choice: sha256Hex(o.id),
    permission: newId(),
  }));
}

function resolveSpecAndTimbre(old: Release | undefined, input: VoiceSelection): {
  scriptId: string;
  timbre: string;
  spec: VoiceScriptSpec;
} {
  let scriptId: string;
  let timbre: string;
  if (input.releaseId) {
    if (!old) conflict();
    if (
      (input.scriptId !== undefined && input.scriptId !== old.script_id) ||
      (input.timbre !== undefined && input.timbre !== old.timbre)
    ) {
      conflict();
    }
    scriptId = old.script_id;
    timbre = old.timbre;
  } else {
    scriptId = input.scriptId ?? DEFAULT_SCRIPT_ID;
    timbre = input.timbre ?? DEFAULT_TIMBRE;
  }
  const spec = getVoiceScript(scriptId);
  if (!spec) {
    throw new AppError(400, "VOICE_SCRIPT_UNKNOWN", `未登记或尚未开放的讲解稿本：${scriptId}`);
  }
  if (!isValidTimbreId(timbre)) {
    throw new AppError(400, "VOICE_TIMBRE_INVALID", "音色标识只允许小写字母、数字、下划线与短横线（1–32 位）。");
  }
  return { scriptId, timbre, spec };
}

function selection(ctx: ServerContext, actor: AuthActor, input: VoiceSelection) {
  const { rows, version, available } = visible(ctx, actor);
  if (input.version !== version) conflict();
  const old = rows.find((r) => r.id === input.releaseId);
  // 停用的许可只供已开练者继续。重新添加同音色须新建发布并重新选定范围。
  if (input.releaseId && (!old || old.author_id !== actor.userId || old.status !== "active" || old.scope !== input.scope))
    conflict();
  const { scriptId, timbre, spec } = resolveSpecAndTimbre(old, input);
  if (
    rows.some(
      (r) =>
        r.scope === input.scope &&
        r.script_id === scriptId &&
        r.timbre === timbre &&
        r.status === "active" &&
        r.id !== old?.id,
    )
  ) {
    conflict();
  }
  const targets = new Set(input.targets);
  if (input.scope === "self") {
    if (targets.size) unavailable();
    targets.add("self");
  }
  if (!targets.size || input.renew?.some((id) => !targets.has(id))) unavailable();
  const db = ctx.getDb();
  if (input.scope === "self") available.push({ id: "self", kind: "account", user: actor.userId, label: "本人" });
  const selected = available.filter((o) => targets.has(o.id));
  if (selected.length !== targets.size) unavailable();
  const choices = new Set<string>(old ? JSON.parse(old.choices) : []);
  const existing = old ? (db.prepare("SELECT * FROM voice_grants WHERE release_id=?").all(old.id) as Grant[]) : [];
  const recipients = selected.map((o) => {
    const key = sha256Hex(o.id);
    const keep = choices.has(key) && !input.renew?.includes(o.id);
    const grants = keep ? existing.filter((g) => g.choice === key) : snapshot(db, o);
    return { key, grants, hidden: o.kind === "account", accountEpoch: epoch(db, "user:" + o.user) };
  });
  return { old, recipients, scriptId, timbre, spec };
}

export function previewVoice(ctx: ServerContext, actor: AuthActor, input: VoiceSelection) {
  const resolved = selection(ctx, actor, input);
  return {
    input,
    session: actor.sessionId,
    scriptId: resolved.scriptId,
    timbre: resolved.timbre,
    spec: resolved.spec,
    recipients: resolved.recipients,
  };
}

function filePath(ctx: ServerContext, revision: string, create = false): string {
  if (!/^[a-f0-9-]{36}$/.test(revision)) conflict();
  const dir = join(ctx.config.dataDir, "private-voices");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("声音存储目录无效");
  return join(dir, generation(ctx.getDb()) + "-" + revision + ".wav");
}

function checkedPath(ctx: ServerContext, revision: string, expectedBytes: number): string | null {
  try {
    const path = filePath(ctx, revision);
    const stat = lstatSync(path);
    return stat.isFile() && stat.size === expectedBytes ? path : null;
  } catch {
    return null;
  }
}

function removeCopy(path: string) {
  try {
    rmSync(path, { force: true });
  } catch {
    console.warn("[yangxia-server] 跟练声音旧副本已停用，文件清理失败。");
  }
}

function audit(ctx: ServerContext, actor: AuthActor, action: string) {
  writeAuditLog(ctx.getDb(), {
    actorUserId: actor.userId,
    actorSessionId: actor.sessionId,
    action: "voice." + action,
    now: ctx.now(),
  });
}

export function publishVoice(
  ctx: ServerContext,
  actor: AuthActor,
  preview: ReturnType<typeof previewVoice>,
  wav: Buffer | null,
) {
  if (preview.session !== actor.sessionId) conflict();
  const { input } = preview;
  const db = ctx.getDb();
  let created: string | undefined;
  let replaced: string | null = null;
  let receipt: { version: string; releaseId: string };
  try {
    receipt = withTransaction(db, () => {
      const { old, recipients, scriptId, timbre, spec } = selection(ctx, actor, input);
      if (scriptId !== preview.scriptId || timbre !== preview.timbre) conflict();
      const grants: Grant[] = [];
      for (const selected of preview.recipients) {
        const live = recipients.find((r) => r.key === selected.key);
        if (!live || selected.accountEpoch !== live.accountEpoch) unavailable();
        for (const frozen of selected.grants) {
          const match = live.grants.find(
            (g) =>
              g.profile_id === frozen.profile_id &&
              g.grant_id === frozen.grant_id &&
              g.user_id === frozen.user_id &&
              g.bound_id === frozen.bound_id &&
              g.withdrawal === frozen.withdrawal,
          );
          if (match) grants.push(frozen);
          else if (!selected.hidden) unavailable();
          // 独立档在预览后发生变化只能收窄范围，不能由确认结果泄露其状态。
        }
      }
      const id = old?.id ?? newId();
      const revision = wav ? newId() : old?.revision;
      const digest = wav ? sha256Hex(wav) : old?.digest;
      if (!revision || !digest) conflict();
      if (wav) {
        if (wav.byteLength !== spec.wavBytes) conflict();
        const path = filePath(ctx, revision, true);
        const tmp = path + ".tmp";
        try {
          writeFileSync(tmp, wav, { mode: 0o600, flag: "wx", flush: true });
          renameSync(tmp, path);
          created = path;
        } finally {
          removeCopy(tmp);
        }
        if (old) replaced = checkedPath(ctx, old.revision, spec.wavBytes);
      } else if (!old || old.status !== "active" || !checkedPath(ctx, revision, spec.wavBytes)) {
        throw new AppError(409, "VOICE_REUPLOAD", "请重新选择完整录音并授权发布。");
      }
      requireVoiceAdmin(ctx, actor);
      if (input.scope === "family") clearInactiveVoiceDefault(db);
      db.prepare(`INSERT INTO voice_releases
        (id,author_id,scope,status,script_id,timbre,revision,digest,choices,edit,updated_at)
        VALUES (?,?,?,'active',?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status='active',script_id=excluded.script_id,timbre=excluded.timbre,
          revision=excluded.revision,digest=excluded.digest,choices=excluded.choices,edit=excluded.edit,
          updated_at=excluded.updated_at`).run(
        id,
        actor.userId,
        input.scope,
        scriptId,
        timbre,
        revision,
        digest,
        JSON.stringify(recipients.map((r) => r.key)),
        newId(),
        ctx.now().toISOString(),
      );
      db.prepare("DELETE FROM voice_grants WHERE release_id=?").run(id);
      const insert = db.prepare(`INSERT INTO voice_grants
        (release_id,permission,user_id,profile_id,grant_id,bound_id,withdrawal,choice) VALUES (?,?,?,?,?,?,?,?)`);
      for (const g of grants)
        insert.run(id, g.permission, g.user_id, g.profile_id, g.grant_id, g.bound_id, g.withdrawal, g.choice);
      // 仅家庭范围发布允许更新全站默认音色，避免本人私用（self）意外改变他人默认音色。
      if (input.setDefaultTimbre && input.scope === "family") {
        db.prepare("INSERT OR REPLACE INTO voice_epochs (key,value) VALUES ('default_timbre',?)").run(timbre);
      }
      if (!old) advanceCatalog(db, input.scope === "family" ? familyCatalog : privateCatalog(actor.userId));
      audit(ctx, actor, wav ? "publish" : "scope");
      // 用此次写入后的版本续办下一篇。不能在提交后另取版本，带入并发的换声或撤回。
      return { version: visible(ctx, actor).version, releaseId: id };
    });
  } catch (e) {
    if (created) removeCopy(created);
    if (e instanceof AppError) throw e;
    throw new AppError(503, "VOICE_STORAGE", "未能保存播放副本，请核对服务器存储后重试。");
  }
  if (replaced) removeCopy(replaced);
  return receipt;
}

export function setVoiceDefaultTimbre(
  ctx: ServerContext,
  actor: AuthActor,
  input: { version: string; timbre: string },
) {
  if (!isValidTimbreId(input.timbre)) {
    throw new AppError(400, "VOICE_TIMBRE_INVALID", "音色标识只允许小写字母、数字、下划线与短横线（1–32 位）。");
  }
  const db = ctx.getDb();
  withTransaction(db, () => {
    const { rows, version } = visible(ctx, actor);
    if (version !== input.version) conflict();
    if (
      input.timbre !== DEFAULT_TIMBRE &&
      !rows.some((r) => r.scope === "family" && r.status === "active" && r.timbre === input.timbre)
    ) {
      throw new AppError(409, "VOICE_TIMBRE_UNAVAILABLE", "该家庭音色尚无已发布的讲解，请先发布后再设为默认。");
    }
    db.prepare("INSERT OR REPLACE INTO voice_epochs (key,value) VALUES ('default_timbre',?)").run(input.timbre);
    advanceCatalog(db, familyCatalog);
    audit(ctx, actor, "default_timbre");
  });
}

export function changeVoice(
  ctx: ServerContext,
  actor: AuthActor,
  input: { version: string; id: string; action: "stop" | "revoke" | "delete" },
) {
  const db = ctx.getDb();
  withTransaction(db, () => {
    const { rows, version } = visible(ctx, actor);
    if (version !== input.version) conflict();
    const r = rows.find((row) => row.id === input.id);
    const action = input.action;
    if (!r || (r.author_id !== actor.userId && action !== "revoke")) conflict();
    if (action === "delete") {
      if (r.status !== "revoked") conflict();
      // 撤回已单独提交，清理失败可重试，绝不恢复已有授权。
      try {
        rmSync(filePath(ctx, r.revision), { force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT")
          throw new AppError(503, "VOICE_DELETE", "这份录音已停用，副本未清理。请稍后重试删除。");
      }
      db.prepare("DELETE FROM voice_releases WHERE id=?").run(r.id);
    } else {
      if (r.status === "revoked" || (action === "stop" && r.status !== "active")) conflict();
      if (action === "revoke") db.prepare("DELETE FROM voice_grants WHERE release_id=?").run(r.id);
      db.prepare("UPDATE voice_releases SET status=?,edit=?,updated_at=? WHERE id=?").run(
        action === "stop" ? "stopped" : "revoked",
        newId(),
        ctx.now().toISOString(),
        r.id,
      );
      if (r.scope === "family") clearInactiveVoiceDefault(db);
    }
    audit(ctx, actor, action);
  });
}

type RightRow = {
  id: string;
  scope: Scope;
  script_id: string;
  timbre: string;
  revision: string;
  digest: string;
  permission: string;
  status: string;
  updated_at: string;
  until: number;
};

// 只有已选的账号本人或单个绑定会话可用。管理员可代管不代表能听。
// 注意：此处绝不按 timbre 过滤，以保证练中切换默认音色或 stop 时已开练音轨在 7 天/会话期内仍保活（不被误判为安全撤回）。
function rights(ctx: ServerContext, actor: AuthActor, profileId: string): RightRow[] {
  const db = ctx.getDb();
  const bound = actor.sessionKind === "mobile_bound";
  if (
    bound
      ? actor.boundProfileId !== profileId
      : actor.sessionKind !== "mobile_account" || actor.boundProfileId !== null || isTeenMemberAccount(db, actor)
  )
    return [];
  const session = db
    .prepare(`SELECT expires_at,absolute_expires_at FROM auth_sessions s
    JOIN users u ON s.user_id=u.id WHERE s.id=? AND s.user_id=? AND s.kind=?
    AND bound_profile_id IS ? AND revoked_at IS NULL AND u.disabled_at IS NULL`)
    .get(actor.sessionId, actor.userId, actor.sessionKind, actor.boundProfileId);
  if (!session) return [];
  const now = ctx.now().getTime();
  const until = Math.min(now + WEEK, Date.parse(String(session.expires_at)), Date.parse(String(session.absolute_expires_at)));
  if (!(until > now)) return [];
  const rows = db
    .prepare(`SELECT r.id,r.scope,r.script_id,r.timbre,r.revision,r.digest,r.status,r.updated_at,g.permission
    FROM voice_grants g JOIN voice_releases r ON r.id=g.release_id
    JOIN profiles p ON p.id=g.profile_id JOIN users u ON u.id=r.author_id
    WHERE ${ADULT} AND g.user_id=? AND g.bound_id IS ? AND p.id=? AND g.grant_id=p.grant_id
    AND g.withdrawal IS ? AND u.role='admin' AND u.disabled_at IS NULL
    AND (r.status='active' OR (r.status='stopped' AND r.updated_at>?))
    AND ((g.bound_id IS NOT NULL AND (p.is_managed=1 OR p.owner_user_id=r.author_id))
      OR (g.bound_id IS NULL AND (CASE WHEN p.is_managed=1 THEN p.member_user_id ELSE p.owner_user_id END)=g.user_id))
    ORDER BY r.scope='self' DESC,r.updated_at DESC,r.id DESC`)
    .all(
      actor.userId,
      bound ? actor.sessionId : null,
      profileId,
      lastWithdrawalRequest(db, profileId) ?? null,
      new Date(now - WEEK).toISOString(),
    ) as Omit<RightRow, "until">[];
  return rows.map((r) => ({ ...r, until }));
}

/** 仅供当前课次判断是否应停声。停止默认不续权，换声或切默认音色均保留未撤回者原来的许可。 */
export function allowedVoicePermissions(ctx: ServerContext, actor: AuthActor, profileId: string): string[] {
  return rights(ctx, actor, profileId).map((r) => r.permission);
}

export interface ResolvedVoice {
  revision: string;
  digest: string;
  permission: string;
  until: number;
  path: string;
  scriptId: string;
  timbre: string;
  wavBytes: number;
}

/**
 * 为指定稿本解析最优有效录音：
 * 1. scope='self' 永远优先于 scope='family'；
 * 2. 同一 scope 内按：已核关联 > requestedTimbre > 站点 default_timbre > 'default' > 最新 updated_at。
 */
export function resolveVoiceForScript(
  ctx: ServerContext,
  actor: AuthActor,
  profileId: string,
  scriptId = DEFAULT_SCRIPT_ID,
  requestedTimbre?: string | null,
  paired?: ReadonlySet<string>,
): ResolvedVoice | null {
  const spec = getVoiceScript(scriptId);
  if (!spec) return null;
  const pref = currentDefaultTimbre(ctx.getDb());
  const want = requestedTimbre && isValidTimbreId(requestedTimbre) ? requestedTimbre : null;
  const candidates = rights(ctx, actor, profileId)
    .filter((r) => r.status === "active" && r.script_id === scriptId)
    .sort((a, b) => {
      if (a.scope !== b.scope) return a.scope === "self" ? -1 : 1;
      if (paired?.has(a.revision) !== paired?.has(b.revision)) return paired?.has(a.revision) ? -1 : 1;
      const rank = (t: string) => (want && t === want ? 3 : t === pref ? 2 : t === DEFAULT_TIMBRE ? 1 : 0);
      const diff = rank(b.timbre) - rank(a.timbre);
      if (diff !== 0) return diff;
      if (a.updated_at !== b.updated_at) return b.updated_at.localeCompare(a.updated_at);
      return b.id.localeCompare(a.id);
    });

  for (const selected of candidates) {
    const path = checkedPath(ctx, selected.revision, spec.wavBytes);
    if (!path) continue;
    const { revision, digest, permission, until, timbre } = selected;
    return { revision, digest, permission, until, path, scriptId, timbre, wavBytes: spec.wavBytes };
  }
  return null;
}

/** 兼容既有单稿本（T022-r1）解析接口。 */
export function resolveVoice(
  ctx: ServerContext,
  actor: AuthActor,
  profileId: string,
  requestedTimbre?: string | null,
) {
  const hit = resolveVoiceForScript(ctx, actor, profileId, DEFAULT_SCRIPT_ID, requestedTimbre);
  if (!hit) return null;
  const { revision, digest, permission, until, path } = hit;
  return { revision, digest, permission, until, path };
}

export { visible as voiceAdminVisible, snapshot as snapshotVoiceGrants };
