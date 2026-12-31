import type { DatabaseSync } from "node:sqlite";
import {
  addDays, ageAt, assessRules, cleanText, collectProgressIssues, dateInZone, hasSymptoms,
  lastEndRecord, productInfo, profileDayState, reviewDataName, reviewName,
  stableParam, type ProfileBundle, type SegmentEntry,
} from "@yangxia/course-core";
import { pilotProduct } from "../db/calendar.ts";
import { AppError, type ProfileRowMeta } from "../db/lock.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { planEndCorrection } from "./end-revision.ts";

export function segmentArchived(db:DatabaseSync, profileId:string, segment:number) {
  return ["assessments","reviews","courses","workout_sessions","documents"].some(table =>
    db.prepare(`SELECT 1 FROM ${table} WHERE profile_id=? AND archived_segment=? LIMIT 1`).get(profileId, segment));
}

export interface CrossSegment {
  segment: number;
  start: string;
  blocked: boolean;
  corrected: boolean;
  reportDate?: string;
  message: string;
}

/** 原周可否预览联办。不能用「目前没课」替代从未发布，活动和已发留空也要查日历历史。 */
export function crossSegmentReview(db: DatabaseSync, meta: ProfileRowMeta, b: ProfileBundle, t: TemplatesSnapshot,
  now: Date, original: SegmentEntry, focus?: string): CrossSegment | undefined {
  const ss = b.profile.segments as SegmentEntry[];
  const index = ss.findIndex(s => s.n === original.n + 1);
  const future = ss[index], prev = ss[index-1];
  if (!future || !prev || prev.phase === "稳定" || prev.week !== 4 || original.product !== prev.product ||
      !b.reviewData[reviewDataName(original)]) return;
  const info = productInfo(t.manifest, prev.product);
  if (!info || !pilotProduct(info) || info.phase !== "起始" ||
      !lastEndRecord(b.assessments,"段末",prev.n)) return;
  const id = meta.id, segment = future.n, start = future.start;
  const conflict = meta.has_conflict ? JSON.parse(meta.conflict_json ?? "{}") : {};
  const corrected = conflict.reviewStart === original.start && focus === original.start;
  const event = b.dayEvents?.find(e=>e.id === conflict.dayEventId);
  const session = typeof conflict.sessionId === "string" && db.prepare(
    "SELECT started_at,has_symptoms FROM workout_sessions WHERE profile_id=? AND id=?").get(id,conflict.sessionId);
  const date = event ? ("priorDate" in event && event.priorDate) || event.date :
    session && Number.isFinite(Date.parse(String(session.started_at))) ?
      dateInZone(new Date(String(session.started_at)),meta.timezone) : undefined;
  const inWeek = date && date >= original.start && date <= addDays(original.start,6);
  const after = ss[ss.findIndex(s => s.start === original.start) + 1];
  const inGap = date && after && (b.resumeWeekStarts?.includes(original.start) || b.pausedWeekStarts?.includes(original.start)) &&
    date > addDays(original.start,6) && date < after.start && date < dateInZone(now,meta.timezone);
  const reportDate = (inWeek || inGap) && (event ? hasSymptoms(event.symptoms) : session && session.has_symptoms===1) ? date : undefined;
  const base = {segment,start,corrected,reportDate};
  const block = (reason:string):CrossSegment => ({...base,blocked:true,
    message:reason + `。不能随本次更正撤回第 ${segment} 段。原记录保留，请查看受影响记录。`});
  const today = dateInZone(now,meta.timezone);
  if (segmentArchived(db,id,prev.n)) return block(`第 ${prev.n} 段已归档`);
  if (index !== ss.length-1 || future.week !== 1) return block("新段已有后续周次");
  if (start <= today) return block(`第 ${segment} 段已到开始日期（${start}）`);
  const nextInfo = productInfo(t.manifest,future.product);
  const rules = assessRules(t.rules);
  if (!nextInfo || nextInfo.code !== info.code || future.product !== b.profile.product ||
      info.age !== b.profile.age || !rules || ageAt(b.profile,today,rules.assess).age !== info.age ||
      ageAt(b.profile,start,rules.assess).age !== info.age || "restart" in future || future.priorGoal ||
      meta.adult_pending || meta.withdraw_requested_at || meta.review_incomplete || b.extraIssues?.length)
    return block("档案、原评估或成品适用条件有变化");
  if (db.prepare("SELECT 1 FROM courses WHERE profile_id=? AND segment=? LIMIT 1").get(id,segment))
    return block("第 " + segment + " 段发过课，撤下或作废也要保留");
  if (db.prepare(`SELECT 1 FROM assessment_revisions r JOIN assessments a ON a.id=r.assessment_id
      WHERE a.profile_id=? AND a.kind='段末' AND json_extract(a.assessment_json,'$.segment')=?
        AND r.template_hash<>? LIMIT 1`).get(id,prev.n,t.templateHash))
    return block("原段末评估使用的模板已变化，目前只能查看旧依据");
  if (db.prepare(`SELECT 1 FROM calendar_entries WHERE profile_id=? AND (week_start>=? OR
        (local_day>=? AND (week_start IS NOT NULL OR status='published' OR batch_id IS NOT NULL
        OR completed_event_id IS NOT NULL OR json_extract(intent,'$.date') IS NOT local_day
        OR coalesce(json_extract(intent,'$.kind'),'') NOT IN ('empty','formal','recovery')))) LIMIT 1`).get(id,start,start))
    return block("新段已有发布或无法核实的日历记录");
  if (db.prepare("SELECT 1 FROM plan_pauses WHERE profile_id=? AND week_start>=? LIMIT 1").get(id,start) ||
      db.prepare("SELECT 1 FROM documents WHERE profile_id=? AND (segment>=? OR week_start>=?) LIMIT 1").get(id,segment,start) ||
      db.prepare("SELECT 1 FROM reviews WHERE profile_id=? AND (segment>=? OR start_date>=?) LIMIT 1").get(id,segment,start) ||
      b.assessments.some(a=>a.raw.segment >= segment || a.raw.date >= start) ||
      b.sessions.some(s=>!Number.isFinite(Date.parse(s.raw.startedAt)) || dateInZone(new Date(s.raw.startedAt),meta.timezone)>=start) ||
      b.dayEvents?.some(e=>e.date>=start) ||
      [...b.profile.progressLog ?? [],...b.profile.addOnLog ?? []].some(e=>e.date>=start))
    return block("新段已有后续记录");
  const day = profileDayState(b,t,today);
  if (b.dayConflict || day.conflict || day.pendingIds.length)
    return block("请先到「排课」核对重复开练或待补答的问题");
  if (meta.has_conflict) {
    // 旧待办有的是原路径，有的是界面标题。只接受仍能重现并归属于本次更正的差异。
    const paths = new Set(["复盘/"+reviewDataName(original),"复盘/"+reviewName(original),`segments[${index}]`,`segments[${index}].type`,
      ...b.assessments.filter(a=>a.raw.kind==="段末" && a.raw.segment===prev.n).map(a=>a.name+" conclusion")]);
    const live = collectProgressIssues(b,t,{now}).filter(i=>i.level==="error" && paths.has(i.path));
    if (conflict.kind !== "late_session_conflict" || focus !== original.start ||
        !Array.isArray(conflict.issues) || !conflict.issues.length || !(corrected || inWeek || inGap && reportDate) ||
        !conflict.issues.every((x:{path?:string;message?:string})=>live.some(i=>
          (i.path===x?.path || cleanText(i.path)===x?.path) && (i.message===x.message || cleanText(i.message)===x.message))))
      return block("请先到「排课」核对其他冲突");
  }
  if (corrected) {
    // 已存更正只能续办本次可证明失效的开段。保留新段的跨段重写不在本入口范围内。
    const prior = {...b,profile:{...b.profile,segments:ss.slice(0,-1),product:prev.product}};
    const plan = planEndCorrection(db,meta,prior,prior,t,now,original.start);
    try {
      checkWithdrawal(t,b,prior,plan);
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      return block(e.code==="CROSS_SEGMENT_UNCHANGED" ?
        "原开段选择仍适用，原周更正已保存。目前只能查看跨段结论，重复提交不能解决" : e.message);
    }
  }
  return {...base,blocked:false,message:`第 ${segment} 段原定 ${start} 开始，尚未发布。请先同步所有手机，再核对更正的影响。`};
}

/** 只限有效段末变更使已选去向失效。早期补评、其他冲突或仍可按原选项继续，均不据此撤销新段。 */
export function checkWithdrawal(t: TemplatesSnapshot, before: ProfileBundle, proposed: ProfileBundle,
  plan: ReturnType<typeof planEndCorrection>) {
  const future: SegmentEntry = before.profile.segments.at(-1);
  const prior: SegmentEntry = proposed.profile.segments.at(-1);
  const end = lastEndRecord(proposed.assessments,"段末",prior.n);
  if (!plan || plan.state === "hold" || !end || end.archived)
    throw new AppError(422,"CROSS_SEGMENT_BLOCKED", plan?.message ?? "原段末依据无法核实。请先核对原周。");
  const change = plan.revisions.find(r=>r.row.logical_path===end.name);
  const info = productInfo(t.manifest,prior.product)!;
  const allowed = stableParam(t.rules,info.code,"进稳定期的结论")?.value?.split("、") ?? [];
  const compatible = (result: Record<string,unknown>) =>
    future.phase === "稳定" ? result.next === "标准" && allowed.includes(String(result.result)) && !result.downgraded :
      (result.next === "不评重来" ? "标准" : result.next) === (future.type ?? "标准");
  if (!change || compatible(change.after))
    throw new AppError(422,"CROSS_SEGMENT_UNCHANGED","本次更正不需要撤回新段。请单独预览原周更正。");
  if (!compatible(change.before))
    throw new AppError(422,"CROSS_SEGMENT_BLOCKED","无法核实原开段依据。请查看原评估和复盘历史。");
  return {segment:future.n,start:future.start};
}
