// 已核实原周记录后，再读目标周历。读取失败时只重试读取，不再提交复盘。
import { addDays } from "@yangxia/course-core";
import { useEffect, useRef, useState } from "preact/hooks";
import { apiRequest } from "../lib/api.ts";
import type { ProfileSummary, ReviewFormResponse, ScheduleCheckResponse, ScheduleResponse } from "../types.ts";
import type { Withdrawal } from "./end-revision.ts";
import { reviewDestination, type ReviewHandoff } from "./review-handoff.ts";
import { focusWeekTarget } from "./week-planning.ts";

export interface SavedWeek {
  start: string;
  segment: number;
  week: number;
  version: number;
  product: string;
  templateHash?: string;
  destination?: { start: string; week: number; attempt?: number };
  keepTraining?: boolean;
  returnDue?: boolean;
  checkEnd?: boolean;
  endRevision?: ReviewFormResponse["endReceipt"];
  withdrawal?: Withdrawal;
  current?: { n: number; week: number; start: string };
  repaired?: boolean;
  changedAfterSave?: boolean;
  goalReverted?: string | null;
  restricted: boolean;
  paused: boolean;
}

export function ReviewReceipt({ profile, saved, inspect, schedule, onCheckNextSegment, nextStatus }: {
  profile: ProfileSummary;
  saved: SavedWeek;
  inspect: (start: string) => void;
  schedule: (handoff?: ReviewHandoff) => void;
  onCheckNextSegment?: () => void;
  nextStatus?: string | null;
}) {
  const destination = saved.destination;
  const [handoff, setHandoff] = useState<ReviewHandoff | "review" | null>();
  const [attempt, retry] = useState(0);
  const result = useRef<HTMLDivElement>(null);
  useEffect(() => { if (result.current) focusWeekTarget(result.current); }, []);
  const changed = profile.version > saved.version || profile.hasConflict;
  const check = !saved.restricted && !saved.paused && !changed && destination;
  useEffect(() => {
    if (!check) return;
    const request = new AbortController();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15000)]);
    apiRequest<ScheduleResponse>(`/api/profiles/${profile.id}/schedule`, { signal, grantId: profile.grantId })
      .then(async data => {
        if (request.signal.aborted) return;
        const next = reviewDestination(data, profile.id, profile.code, saved.version,
          { segment: saved.segment, week: check.week, start: check.start });
        if (!next || next.product !== saved.product || !saved.templateHash || next.templateHash !== saved.templateHash)
          return setHandoff(null);
        if (next.today <= addDays(next.start, 6)) return setHandoff(next);
        // 补交后目标周可能也已结束。只按同一份服务端日历与待办打开对应周，不自动提交。
        const status = await apiRequest<ScheduleCheckResponse>(`/api/profiles/${profile.id}/schedule/check`, {
          method: "POST", signal, grantId:profile.grantId, body: { expectedVersion: next.version, date: next.today, templateHash: next.templateHash, week: next.week },
        });
        const due = status.profileId === profile.id && status.version === next.version && status.date === next.today &&
          status.templateHash === next.templateHash && status.items.some(item => item.target === "review" &&
            item.start === next.start && (item.code === "REVIEW_DUE" || item.code === "REVIEW_MISSING"));
        if (!request.signal.aborted) setHandoff(due ? "review" : null);
      }).catch(() => { if (!request.signal.aborted) setHandoff(null); });
    return () => request.abort();
  }, [check, attempt]);
  const revision = saved.endRevision;
  if (revision) {
    if (saved.changedAfterSave || profile.version > saved.version) return <div class="section stack review-receipt" ref={result} tabIndex={-1} role="status">
      <div class="muted">{profile.code} · 第 {saved.segment} 段第 {saved.week} 周 · {saved.start} 至 {addDays(saved.start, 6)}</div>
      <h2>本次已保存，此后档案已有变化</h2>
      {saved.withdrawal && <p>本次办理时已撤回 {saved.withdrawal.start} 开始的第 {saved.withdrawal.segment} 段。后续又有变更，请重新核对当前安排。</p>}
      <p>请按原周核对最新记录和限制。不能沿用这次更正时的结论开段。</p>
      <div><button type="button" class="btn primary" onClick={() => inspect(saved.start)}>查看原周记录</button></div>
    </div>;
    const current = profile.version === saved.version;
    const held = revision.state === "hold";
    const showNext = current && !held && !changed && !saved.paused && !saved.restricted && nextStatus === "ready";
    return <div class="section stack review-receipt" ref={result} tabIndex={-1} role="status">
      <div class="muted">{profile.code} · 第 {saved.segment} 段第 {saved.week} 周 · {saved.start} 至 {addDays(saved.start, 6)}</div>
      <h2>{saved.repaired ? "已核对原周复盘" : "复盘已更正"}，{held ? "段末结论待核对" :
        revision.state === "unchanged" ? "段末结论不变" : "段末结论已更新"}</h2>
      {!saved.withdrawal && <span>{revision.message}</span>}
      {saved.withdrawal && saved.current && <>
        <strong>{saved.withdrawal.start} 开始的第 {saved.withdrawal.segment} 段已撤回。</strong>
        <span>已回到第 {saved.current.n} 段第 {saved.current.week} 周，{saved.current.start} 开始。原记录和测量日期保留。</span>
        <span>请回原手机「今天 → 刷新」。已经作废的课程不会恢复。</span>
      </>}
      <span>本次未开下一段，也未发布课程。</span>
      {saved.restricted && <div class="notice warn">请先按成品要求处理不适或核对待办。保存不会解除限制。</div>}
      {saved.paused && <div class="notice warn">训练计划仍暂停。请先核对恢复条件。</div>}
      {saved.withdrawal && (saved.restricted || saved.paused) ?
        <div><button type="button" class="btn primary" onClick={() => schedule()}>查看仍需处理的事项</button></div> :
        !held && current && saved.paused && !nextStatus ?
          <div><button class="btn primary" onClick={() => schedule()}>到排课中心核对恢复条件</button></div> :
        !held && current && onCheckNextSegment && <div>
          <button type="button" class="btn primary" onClick={onCheckNextSegment}>
            {showNext ? "查看可选的下一段" : "核对下一段的条件和限制"}
          </button>
        </div>}
      <div><button type="button" class="btn" onClick={() => inspect(saved.start)}>查看原周记录</button></div>
    </div>;
  }
  return <div class="section stack review-receipt" ref={result} tabIndex={-1} role="status">
    <div class="muted">{profile.code} · 第 {saved.segment} 段 · {saved.start} 至 {addDays(saved.start, 6)}</div>
    <h2>第 {saved.week} 周复盘已保存</h2>
    <span>本次未向手机发布课程。</span>
    {saved.goalReverted && <strong>{saved.goalReverted}</strong>}
    {saved.restricted && !destination && <div class="notice warn">请先按成品要求处理不适或核对待办。保存复盘不会解除限制。</div>}
    {changed ? <div class="notice warn">档案有新记录。请先重新核对原周和后续安排。</div> :
      saved.checkEnd && onCheckNextSegment ? <>
        <span>{saved.paused ? "计划仍暂停。核对段末并开下一段后，回到「排课 → 恢复计划」。" : "本次只保存了原周复盘。下一段还需按最新记录核对。"}</span>
        <div><button class="btn primary big" onClick={onCheckNextSegment}>核对段末和下一段</button></div>
      </> : saved.paused ? <>
        <strong>训练计划仍暂停。请核对中断期间的记录和恢复条件。</strong>
        <div><button class="btn primary" onClick={() => schedule()}>到排课中心核对恢复条件</button></div>
      </> : saved.returnDue ? <>
        <p>本次只保存了原周，尚未创建新周。回排课中心核对恢复条件和日期。</p>
        <div><button class="btn primary" onClick={() => schedule()}>去排课中心恢复训练</button></div>
      </> : !destination ? <p>暂未推进训练周。下次在「周复盘与个人进度」打开 {saved.start} 开始的原周，继续决定下一步。</p> : <>
        <strong>{destination.week === saved.week ? "重练" : "进入"}第 {destination.week} 周{destination.attempt && ` · 第 ${destination.attempt} 遍`} · {destination.start} 至 {addDays(destination.start, 6)}</strong>
        {saved.keepTraining && <p>本段保留开头呼吸练习、全程领呼吸和动作讲解，不再做掌握评估。</p>}
        {saved.restricted ? <>
          <p>不适记录已保留，重练不会解除原有限制。请先按成品要求处理，核对剩余限制。</p>
          <div><button class="btn primary" onClick={() => schedule()}>查看剩余限制</button></div>
        </> : handoff === undefined ? <span>正在核对新一周的安排…</span> : handoff === null ? <div class="notice warn">
          暂时无法核对新一周的课表。无需再次保存复盘。
          <div class="row"><button class="btn" onClick={() => { setHandoff(undefined); retry(n => n + 1); }}>重新读取课表</button>
            <button class="btn" onClick={() => schedule()}>到排课中心核对</button></div>
        </div> : handoff === "review" ? <>
          <span>这一周也已结束。请先同步所有设备，再按这七天的实际记录复盘。</span>
          <div><button class="btn primary big" onClick={() => inspect(destination.start)}>打开第 {destination.week} 周复盘</button></div>
        </> : <>
          {handoff.draft && <span>已保留原来的意向和时段，请按新训练周核对后再发布。</span>}
          {!handoff.draft && !handoff.published && !handoff.suggestion && <span>{handoff.manual
            ? "这周没有建议日。请点日期，在「正式课」里手选课程。"
            : "暂未找到可以新排正式课的日期。请到排课中心查看本周的安排和限制。"}</span>}
          <div><button class="btn primary big" onClick={() => schedule(handoff)}>{handoff.draft ?
            "核对 " + handoff.draft.slice(5).replace("-", "/") + " 的草稿" : handoff.published ?
            "查看 " + handoff.published.slice(5).replace("-", "/") + " 已发布安排" :
            handoff.manual || handoff.suggestion ? "安排下一练" : "查看日期与限制"}</button></div>
        </>}
      </>}
    <div><button class="btn" onClick={() => inspect(saved.start)}>查看原周记录</button></div>
  </div>;
}
