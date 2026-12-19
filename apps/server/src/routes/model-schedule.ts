// 可选的整周比较：候选只能来自本次待预览的课表。路由无发布、写草稿或调用对话工具的能力。
import type { Hono } from "hono";
import { z } from "zod";
import { dateInZone } from "@yangxia/course-core";
import { requireLiveSession } from "../auth/middleware.ts";
import { assertProfileAccess, type AuthActor } from "../auth/permissions.ts";
import type { ServerContext } from "../context.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import { writeAuditLog } from "../db/audit.ts";
import { AppError } from "../db/lock.ts";
import { consentChannel } from "../db/settings.ts";
import { assertConsent } from "../domain/consent-ops.ts";
import { ScheduleComparison, readRanking, scheduleChoices, scheduleInstruction, scheduleSummary } from "../domain/model-schedule.ts";
import { loadAgentLlmConfig } from "../agent/runtime/config.ts";
import { rankScheduleOnce } from "../agent/runtime/vercel-ai.ts";
import { cancelScheduleRequests, scheduleJobs } from "../agent/schedule-jobs.ts";

const base = "/api/profiles/:id/schedule/model";
const useOnce = z.object({ requestId: z.uuid(), confirmOnce: z.literal(true) }).strict();
const changed = () => new AppError(409, "SCHEDULE_STALE", "本次比较已经失效，请刷新后再选择。");
const settingKeys = "('agent.provider', 'agent.baseUrl', 'agent.model', 'agent.providerRegion', 'agent.apiKey')";

function eligibility(ctx: ServerContext, actor: AuthActor, id: string) {
  const db = ctx.getDb(), t = ctx.templates.current(), now = ctx.now();
  requireLiveSession(db, actor, now);
  const meta = assertProfileAccess(db, actor, id, "manage");
  if (actor.sessionKind !== "web" || meta.is_managed || actor.userId !== meta.owner_user_id ||
      !["a18","a40"].includes(meta.age ?? "") || meta.has_conflict)
    throw new AppError(403, "SCHEDULE_OWNER_ONLY", "只有本人自管的成人档案可选模型比较。");
  assertConsent(db, t, meta, "出课");
  assertConsent(db, t, meta, "助手");
  const channel = consentChannel(db);
  const cfg = loadAgentLlmConfig(db, ctx.masterKey);
  if (!cfg || !channel.region || channel.provider !== cfg.provider) throw changed();
  const settings = db.prepare(`SELECT * FROM app_settings WHERE key IN ${settingKeys} ORDER BY key`).all();
  // 密钥只使用加密态参与变更判定，不存到任务、不进审计。
  const fingerprint = sha256Hex(JSON.stringify([actor.sessionId, actor.userId, id, meta.grant_id, meta.version,
    meta.timezone, dateInZone(now, meta.timezone), t.templateHash, settings]));
  return { cfg, fingerprint, channel: { provider: cfg.provider, region: channel.region, label: channel.label } };
}

export function registerModelSchedule(app: Hono<{ Variables: { actor: AuthActor } }>, ctx: ServerContext) {
  app.get(base, c => {
    try {
      eligibility(ctx, c.get("actor"), c.req.param("id"));
      return c.json({ available: true });
    } catch {
      // 没有配置、不是本人或未确认渠道时，不在正常排课流程中弹出授权要求。
      return c.json({ available: false });
    }
  });

  app.post(base + "/prepare", async c => {
    const input = ScheduleComparison.parse(await c.req.json());
    const actor = c.get("actor"), id = c.req.param("id")!, db = ctx.getDb();
    const { fingerprint, channel } = eligibility(ctx, actor, id);
    const choices = scheduleChoices(ctx, actor, id, input);
    cancelScheduleRequests(db, id, actor.sessionId);
    if (choices.length < 2) return c.json({ ruleOnly: true });
    const jobs = scheduleJobs(db);
    if (jobs.size >= 128) return c.json({ ruleOnly: true });
    const requestId = newId();
    const summary = scheduleSummary(choices, input.preferences);
    const controller = new AbortController();
    const ttl = 120_000;
    jobs.set(requestId, { profileId: id, sessionId: actor.sessionId, controller, input, summary,
      fingerprint, expires: Date.now() + ttl, running: false });
    const release = () => jobs.delete(requestId);
    const expiry = setTimeout(() => controller.abort(), ttl);
    expiry.unref();
    controller.signal.addEventListener("abort", () => { clearTimeout(expiry); release(); }, { once: true });
    return c.json({ requestId, channel, summary, instruction: scheduleInstruction });
  });

  app.post(base + "/cancel", async c => {
    const { requestId } = useOnce.pick({ requestId: true }).parse(await c.req.json());
    const job = scheduleJobs(ctx.getDb()).get(requestId);
    if (job?.sessionId === c.get("actor").sessionId && job.profileId === c.req.param("id")) job.controller.abort();
    return c.json({ ok: true });
  });

  app.post(base + "/rank", async c => {
    const { requestId } = useOnce.parse(await c.req.json());
    const actor = c.get("actor"), id = c.req.param("id")!, db = ctx.getDb();
    const job = scheduleJobs(db).get(requestId);
    if (!job || job.sessionId !== actor.sessionId || job.profileId !== id || job.expires <= Date.now()) throw changed();
    if (job.running) throw new AppError(409, "SCHEDULE_BUSY", "已发起本次比较，不会重复发送。");
    // 在第一次异步操作前消费一次授权。超时、重放或输出异常均不得自动重发。
    job.running = true;
    const { controller, input, summary } = job;
    const stop = () => controller.abort();
    const signal = AbortSignal.any([controller.signal, c.req.raw.signal, AbortSignal.timeout(5000)]);
    function recheck() {
      if (db !== ctx.getDb() || job!.expires <= Date.now()) throw changed();
      const state = eligibility(ctx, actor, id);
      if (state.fingerprint !== job!.fingerprint) throw changed();
      return state.cfg;
    }
    function verify() {
      const cfg = recheck();
      const options = scheduleChoices(ctx, actor, id, input);
      if (options.length !== summary.候选.length || options.some((o, i) =>
        o.changes !== summary.候选[i].改动天数 || JSON.stringify(o.reasons) !== JSON.stringify(summary.候选[i].匹配)))
        throw changed();
      return { cfg, options };
    }
    // 注销、权限丢失和管理员换渠道也能取消，不依赖客户端还留在此页。
    const watch = setInterval(() => {
      try { recheck(); } catch { stop(); }
    }, 250);
    try {
      const { cfg } = verify();
      signal.throwIfAborted();
      writeAuditLog(db, { actorUserId: actor.userId, actorSessionId: actor.sessionId, profileId: id,
        action: "schedule.rank_once", ruleOrReason: "rank_v1", fields: ["preferences","candidate_summary"], now: ctx.now() });
      let raw: string;
      try {
        raw = await Promise.race([
          rankScheduleOnce(cfg, scheduleInstruction, JSON.stringify(summary), signal, () => { verify(); }),
          new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(changed()), { once: true })),
        ]);
      } catch {
        verify();
        return c.json({ ruleOnly: true });
      }
      const { options } = verify();
      if (signal.aborted) return c.json({ ruleOnly: true });
      try {
        const { first, reason } = readRanking(raw, summary);
        return c.json({ same: first === 0, reason, entries: options[first].entries });
      } catch {
        return c.json({ ruleOnly: true });
      }
    } finally {
      clearInterval(watch);
      stop();
    }
  });
}
