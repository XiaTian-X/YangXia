import { useLayoutEffect, useRef } from "preact/hooks";
import { focusWeekTarget } from "./week-planning.ts";
import { emergencyNotice } from "../lib/emergency.ts";
import type { ReviewFormResponse } from "../types.ts";
import { confirmationLabel, type EndRevision, type Withdrawal } from "./end-revision.ts";
import { reviewIssue } from "./ReviewHistory.tsx";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import "./cross-segment-review.css";

type Preview = {
  changes: string[];
  unresolved: { path: string; message: string }[];
  retired: number;
  endRevision?: EndRevision;
  withdrawal?: Withdrawal;
};

/** 报告收件、复盘更正、段末修订和新段撤回各自判断。只在服务器核过整档的预览里确认撤回。 */
export function CrossSegmentReview({ data, code, task, preview, ready, repairing, reviewChanged,
  unaffected, symptoms, missing, busy, locate, submit, cancel }: {
  data: ReviewFormResponse;
  code: string;
  task?: ScheduleTask;
  preview: Preview | null;
  ready: boolean;
  repairing: boolean;
  reviewChanged: boolean;
  unaffected: boolean;
  symptoms: boolean;
  missing?: string;
  busy: boolean;
  locate: () => void;
  submit: (onlyReview?: boolean) => void;
  cancel: () => void;
}) {
  // 预览生成和请求结束可能在同一帧完成。以实际预览为准，等页头和结果排好再定位。
  const summary = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!preview) return;
    const frame = requestAnimationFrame(() => {
      if (summary.current?.isConnected && !summary.current.closest("[hidden]")) focusWeekTarget(summary.current);
    });
    return () => cancelAnimationFrame(frame);
  }, [preview]);
  const { form, saved, crossSegment: next } = data;
  if (!next || !saved) return null;
  const withdrawal = preview?.withdrawal;
  const canOffer = !next.blocked && (reviewChanged || repairing);
  const reported = form.symptomsLocked && !saved.record.symptoms;
  const headline = withdrawal ? `将撤回第 ${withdrawal.segment} 段 · ${withdrawal.start} 起` :
    preview ? "只更正原周复盘" : reported ? "报告已收到，原周还要更正" :
    reviewChanged ? "原周有修改，尚未保存" : next.corrected ?
      next.blocked ? "复盘已更正，段末结论未更新" : "复盘已更正，还要核对段末" : "请核对原周和后续安排";
  return <section aria-label="原周与下一段" data-preview={preview ? "true" : undefined} {...taskFocus(task, "section stack cross-review")}>
    <div ref={summary} class="stack" role="status" tabIndex={-1}>
      <div class="muted">{code} · 第 {form.segment} 段第 {form.week} 周 · {form.start} 至 {form.start.slice(0,4) === form.end.slice(0,4) ? form.end.slice(5) : form.end}</div>
      <h2>{headline}</h2>
      {(symptoms || form.symptomsLocked) && <div class="notice warn">暂不练。{emergencyNotice}</div>}
      <dl>
        {(!preview || repairing) && <>
          <dt>已存复盘</dt>
          <dd>{saved.record.trainings} 次训练 · {saved.record.symptoms ? "有不适" : "无不适"}</dd>
        </>}
        {(next.reportDate || reported) && <>
          <dt>已收记录</dt><dd>{next.reportDate && next.reportDate + " · "}{reported ? "已记不适" : "已收到补传"}</dd>
        </>}
        {!preview && !form.symptomsLocked && symptoms !== saved.record.symptoms && <>
          <dt>本次填写</dt><dd>{symptoms ? "有不适" : "无不适"} · 尚未保存</dd>
        </>}
        {preview?.changes.length ? <><dt>复盘更正</dt><dd>{preview.changes.map(c => <p key={c}>{c}</p>)}</dd></> : null}
        {preview?.endRevision && <>
          <dt>段末结论</dt>
          <dd>{preview.endRevision.changes.map((c, i) => <p key={i}>{c.date} · {c.from} → {c.to}</p>)}</dd>
        </>}
        {!withdrawal && <>
          <dt>第 {next.segment} 段</dt>
          <dd>{next.start} 起 · {preview ? "此次不撤回" : next.blocked ? "本次不可撤回" : "尚未发布"}</dd>
        </>}
      </dl>
      {preview ? <>
        {withdrawal ? <>
          <p>{preview.endRevision?.changes.some(c => c.from === "添装备" && c.to === "原样") &&
            <strong>不能进稳定期。</strong>}
            保留原评估、测量日和练习。不开段、不发课、不解除限制。</p>
          <span>请同步所有手机。有漏记或待传请返回。</span>
        </> : <span>{unaffected && !preview.unresolved.length ? "本次更正不影响原开段选择。" :
          "只保存原周事实，不更新段末结论。如仍有冲突，核对前继续停课。"}</span>}
        {!!preview.retired && <strong>本次将作废 {preview.retired} 条课程记录，请回手机「今天」刷新。</strong>}
        {!!preview.unresolved.length && <strong>保存后仍需停课并核对以下记录</strong>}
        {preview.unresolved.map((item, i) => <p key={i}>{reviewIssue(item, true, data.weeks)}</p>)}
      </> : <>
        <span>{next.blocked ? next.message : "请先同步所有手机，再核对更正的影响。"}</span>
        {next.blocked && <span>下方可查看原周与后续安排。重复提交不能解除限制。</span>}
      </>}
    </div>
    <div class="row">
      {preview ? <>
        <button type="button" class="btn primary" disabled={busy || !ready} onClick={() => submit()}>
          {withdrawal ? confirmationLabel(preview.endRevision, repairing, withdrawal) : "只保存复盘更正"}
        </button>
        <button type="button" class="btn" disabled={busy} onClick={cancel}>返回原周</button>
      </> : missing && !repairing ? <>
        <span>请核对「{missing}」</span>
        <button type="button" class="btn" disabled={busy} onClick={locate}>去核对</button>
      </> : canOffer || reviewChanged ?
        <button type="button" class="btn primary" disabled={busy || !ready} onClick={() => submit()}>
          {repairing ? "核对段末结论" : next.blocked ? "预览复盘更正" : "预览更正"}
        </button> : null}
      {canOffer && reviewChanged && (!preview || withdrawal) &&
        <button type="button" class="btn" disabled={busy || !ready} onClick={() => submit(true)}>先只更正复盘</button>}
    </div>
  </section>;
}
