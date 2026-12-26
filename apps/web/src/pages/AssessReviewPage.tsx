// 评估与复盘：两块——评估（AssessPanel）、周复盘与个人进度（ReviewPanel），都照核心库算好的表单渲染。
import { useRef, useState } from "preact/hooks";
import type { ReviewTransfer } from "./review-draft.ts";
import { ConsentHint } from "../components/ConsentHint.tsx";
import { ScheduleReturn, type ScheduleTask } from "../components/ScheduleTask.tsx";
import { apiRequest, formatApiError } from "../lib/api.ts";
import type { ProfileSummary, ScheduleCheckItem, TabId } from "../types.ts";
import { AssessPanel } from "./AssessPanel.tsx";
import { ChangePlanPanel } from "./ChangePlanPanel.tsx";
import { NextSegmentCard } from "./NextSegmentCard.tsx";
import type { ReviewHandoff } from "./review-handoff.ts";
import { ReviewPanel } from "./ReviewPanel.tsx";

export function AssessReviewPage({
  profile,
  isAdmin,
  canChangePlan,
  onRefreshProfiles,
  onReviewSchedule,
  onOpenPlan,
  onEntryTask,
  onNavigate,
  goal,
  onReturnSchedule,
  markReviewDirty,
  reviewDirty,
}: {
  profile: ProfileSummary | null;
  isAdmin: boolean;
  canChangePlan: boolean;
  onRefreshProfiles: () => void;
  /** 看这一周的计划单（在排课中心）。 */
  onReviewSchedule?: (handoff?: ReviewHandoff) => void;
  onOpenPlan?: () => void;
  onEntryTask?: (item:ScheduleCheckItem)=>void;
  /** 开下一段以后去排课中心发课、开不了时打开助手。 */
  onNavigate?: (tab: TabId) => void;
  goal?: ScheduleTask;
  onReturnSchedule?: () => void;
  markReviewDirty?: (dirty: boolean) => void;
  reviewDirty?: boolean;
}) {
  const task = (profile?.canManage && !profile.withdrawRequestedAt && profile.identityState === "active" &&
    (goal?.target !== "changePlan" || canChangePlan) ? goal : undefined);
  const assess = task?.target === "assess" ? task : undefined;
  const review = task?.target === "review" ? task : undefined;
  const changePlan = task?.target === "changePlan" ? task : undefined;
  const [handoverReady,setHandoverReady] = useState(false);
  const [part, setPart] = useState<"review" | "assess">(assess ? "assess" : "review");
  // 从排课待办直入时还没有复盘草稿。即使首读失败或取消，也回到办理时选的那一遍。
  const transfer = useRef<ReviewTransfer>({ returnStart: assess?.kind === "培训" ? assess.start : undefined });
  const [held, setHeld] = useState(false);
  function switchPart(to: typeof part) {
    if (to === part || held) return;
    if (to === "assess") transfer.current.capture?.();
    else if (transfer.current.draft || transfer.current.pending) setShowDoneReview(true);
    setPart(to);
  }
  const [assessKind, setAssessKind] = useState<"入门" | "段末" | "周期末" | "触发" | "培训" | undefined>(
    assess?.kind === "健康信息" || assess?.kind === "风险告知" ? undefined : assess?.kind,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // 复盘、评估存好以后加一："开下一段"卡重新算
  const [nsKey, setNsKey] = useState(0);
  const changed = () => {
    task?.saved();
    setNsKey((k) => k + 1);
    onRefreshProfiles();
  };
  // 开了下一段：复盘、评估两块按新的一段重来（卡自己留着"开好了"那一屏）
  const [openKey, setOpenKey] = useState(0);
  // 一段练完、卡上就是下一步（能开、先看医生、请用助手、等几天）：这一段最后一周的复盘已经写了，收起来，要改再展开
  const [nsStatus, setNsStatus] = useState<string | null>(null);
  const [showDoneReview, setShowDoneReview] = useState(!!review);
  const segmentDone = !!nsStatus && ["ready", "doctor", "unsupported", "wait"].includes(nsStatus);
  const opened = () => {
    transfer.current = {};
    markReviewDirty?.(false);
    setHeld(false);
    task?.saved();
    setOpenKey((k) => k + 1);
    onRefreshProfiles();
  };

  if (!profile) {
    return <div class="section">先在"家庭与档案"选一份档案，或者新建一份。</div>;
  }
  if (!profile.canManage) {
    return (
      <div class="section">
        <h2>只能看</h2>
        <p class="muted">这个账号对这份档案只能看，评估和周复盘由有管理权限的家人办理。原档补办请由管理这份档案的家人打开“家庭与档案”，与你当面核对。</p>
      </div>
    );
  }

  if (profile.adultPending) return <div class="stack" {...task?.capture}>
    <ScheduleReturn task={task} onReturn={onReturnSchedule} />
    <p>档案已交给本人。请重新阅读成人告知，核对筛查与评估，完成换版后再出课。</p>
    <ChangePlanPanel key={profile.id+":"+nsKey} task={changePlan} id={profile.id} onSaved={opened} onReady={setHandoverReady}/>
    {handoverReady && <details class="section">
      <summary>核对交接前的停练、补传、复盘和评估</summary>
      <p>旧段有缺项时先补齐。每次保存后，重新选择成人版以核对最新记录。</p>
      <ReviewPanel profile={profile} onChanged={()=>{setHandoverReady(false);changed();}} onGoAssess={setAssessKind}/>
      <AssessPanel profile={profile} isAdmin={isAdmin} initialKind={assessKind ?? "触发"} onChanged={()=>{setHandoverReady(false);changed();}}/>
    </details>}
  </div>;
  const prevN = (profile.currentSegment?.n ?? 1) - 1;
  const archivePrev = async () => {
    if (prevN < 1 || !window.confirm(`把第 ${prevN} 段的记录归档？归档以后这一段的课程、复盘只读。`)) return;
    setBusy(true);
    setError(null);
    try {
      const d = await apiRequest<{ version: number }>(`/api/profiles/${profile.id}`);
      await apiRequest(`/api/profiles/${profile.id}/archive-segment`, { method: "POST", body: { expectedVersion: d.version, segment: prevN } });
      setNotice(`已把第 ${prevN} 段的记录归档`);
      onRefreshProfiles();
    } catch (e) {
      setError(formatApiError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="stack" style={{ gap: "16px" }} {...task?.capture}>
      <ScheduleReturn task={task} onReturn={onReturnSchedule} checkedByParent={reviewDirty} />
      <div class="row-between">
        <div class="pills" role="tablist" aria-label="评估与复盘" style={{ background: "var(--surface-2)", padding: "4px", borderRadius: "14px" }}>
          <button type="button" role="tab" class="pill" style={{ border: 0, minHeight: "40px" }} aria-selected={part === "review"} aria-pressed={part === "review"} disabled={held} onClick={() => switchPart("review")}>周复盘与个人进度</button>
          <button type="button" role="tab" class="pill" style={{ border: 0, minHeight: "40px" }} aria-selected={part === "assess"} aria-pressed={part === "assess"} disabled={held} onClick={() => switchPart("assess")}>评估</button>
        </div>
        {prevN >= 1 && (
          <button class="btn small" onClick={() => void archivePrev()} disabled={busy}>归档第 {prevN} 段</button>
        )}
      </div>
      {onNavigate && <ConsentHint profile={profile} onNavigate={onNavigate} />}
      {error && <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>{error}</div>}
      {notice && <div class="banner ok">{notice}</div>}
      {canChangePlan && !profile.withdrawRequestedAt && <ChangePlanPanel key={profile.id + ":" + nsKey + ":" + openKey} task={changePlan} id={profile.id} onSaved={(preliminary) => {
        setNotice(preliminary ? "已补跨段评估。这一轮结束时再换版。" : "已换成新的起始期成品。请重新排课并同步手机。"); setNsKey(k=>k+1); opened();
      }} />}
      <NextSegmentCard key={profile.id} profile={profile} task={task?.target === "nextSegment" ? task : undefined}
        refreshKey={nsKey} onOpened={opened} onNavigate={onNavigate} onStatus={(st) => { setNsStatus(st); if ((!review || nsKey) && !transfer.current.draft) setShowDoneReview(false); }}
        onGoAssess={(k) => { if (!held) { setAssessKind(k); switchPart("assess"); } }} />
      {part === "review" && !profile.hasConflict && segmentDone && !showDoneReview && !transfer.current.pending ? (
        <div class="notice plain row-between">
          <span>这一段最后一周的复盘已经写了。手机后来又传了练习记录、要改复盘的，展开再改。</span>
          <button type="button" class="btn small" onClick={() => setShowDoneReview(true)}>展开这一周的复盘</button>
        </div>
      ) : part === "review" ? (
        <ReviewPanel onSchedule={onReviewSchedule} key={profile.id + ":" + openKey} task={review} profile={profile} onChanged={changed}
          transfer={transfer.current} hold={setHeld} markDirty={markReviewDirty}
          onGoAssess={(k) => {
            if (k === "培训") transfer.current.capture?.();
            else { delete transfer.current.draft; markReviewDirty?.(false); }
            setAssessKind(k); setPart("assess");
          }} onOpenPlan={onOpenPlan} />
      ) : (
        <AssessPanel task={assess} onEntryTask={onEntryTask} onGoProfiles={()=>onNavigate?.("profiles")} key={profile.id + ":" + openKey}
          transfer={transfer.current} hold={setHeld} profile={profile} isAdmin={isAdmin} initialKind={assessKind} onChanged={changed} onGoReview={() => switchPart("review")} />
      )}
    </div>
  );
}
