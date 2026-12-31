import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { courseLabel, courseTitle, isLessonProduct, lessonLabel, recordedTitle, type CourseDeliveryEnvelope } from "@yangxia/course-core";
import { MarkdownView } from "../components/MarkdownView.tsx";
import { ConsentHint, profileNav } from "../components/ConsentHint.tsx";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import type { ProfileSummary, ScheduleResponse, ScheduleCheckItem, TabId } from "../types.ts";
import { useScheduleCheck } from "../lib/schedule-check.ts";
import type { ScheduleTask } from "../components/ScheduleTask.tsx";
import { ScheduleStatus } from "../components/ScheduleStatus.tsx";
import { usePreparations } from "./PreparationList.tsx";
import type { DocumentHint } from "./DocsMealPage.tsx";
import { DayPanel, MoveSearch } from "./DayPanel.tsx";
import { byDate, cardioNotice, directPublication, electiveTitle, isElective, focusWeekTarget, missingFollow, pickupRows, plannedLesson, requestedDay, resetFormalChoice, verifiedDates, withdrawalOnly, type CalendarReceipt, type DirectRequest, type Hold } from "./week-planning.ts";
import { allCalendarDays, publicationDays, publishedDay, weekCounts } from "./week-planning-view.ts";
import { matchesDestination, reviewDestination, type ReviewHandoff } from "./review-handoff.ts";
import { WeeklySchedule, type CalendarWrite, type CalendarEdits } from "./WeeklySchedule.tsx";
import { ReturnPath, ReturnTraining, type ReturnState } from "./ReturnTraining.tsx";

const variantName = (id: string) => ({ short: "精简版", pe: "体育课后", hot: "天热少一组", lower: "降一级少一组", "minimum-push": "最低可行 · 俯卧撑", "minimum-squat": "最低可行 · 深蹲", grip: "握力替换", "low-bar": "低杠划船", "swap-smith": "替换史密斯深蹲", "swap-leg": "替换腿举", "swap-press": "替换坐姿推举", "swap-row": "坐姿划船换支撑划船", "swap-flat": "上斜哑铃卧推换哑铃平板卧推", "swap-cable": "坐姿划船换龙门架低位划船" } as Record<string, string>)[id] ?? "其他版本";

function publishedLesson(record: ScheduleResponse["activeCourses"][number]) {
  const { course } = record.envelope;
  const label = courseLabel(course);
  const pilot = isLessonProduct(course.source?.product);
  const minimum = label && record.variant.startsWith("minimum-") && record.variant === course.source.variant;
  const main = minimum && lessonLabel(course.source.product, course.source.day);
  const variant = record.variant && (minimum ? "最低可行" : variantName(record.variant));
  const subtitle = [
    label?.category, `第 ${record.week} 周`, !pilot && record.day + " 日",
    label && course.source.type === "减量" && "减量",
    label && course.coaching?.training && (record.week === 1 ? "培训期" : "保留讲解"),
    record.half && "半量", variant, main && `对应主课「${main.title}」`,
  ].filter(Boolean).join(" · ");
  return { title: courseTitle(course), subtitle };
}

function CourseChecks({ checks }: { checks: CourseDeliveryEnvelope["checks"] }) {
  const required = checks.filter(k => k.kind !== "level");
  return <>
    {required.length > 0 && <div class="muted">
      <strong>每次练之前确认（手机上逐部分核对）</strong>
      {required.map(k => <div key={k.ask}>{k.ask}
        {k.kind === "condition" && (k.requiresYes ? " · " + k.hint : " · 档案记的是" + (k.recorded === null ? "没确认（按保守版本）" : k.recorded ? "是" : "否"))}
      </div>)}
    </div>}
    {checks.map(k => k.kind === "level" && <details key={k.condition}>
      <summary>要领 · {k.ask}</summary><div style={{whiteSpace:"pre-line"}}>{k.hint}</div>
    </details>)}
  </>;
}

function directFeedback(data: ScheduleResponse, row: ScheduleResponse["activeCourses"][number], sent: DirectRequest) {
  const currentOnly = !sent.receipt;
  // 丢回执后只说明首次核实的当前批次，后续重读也须匹配这一批的每个原版部分。
  const receipt = sent.receipt ?? {
    version: data.version, batchId: row.batchId,
    parts: data.activeCourses.filter(c => c.batchId === row.batchId && !c.variant)
      .sort((a,b) => a.part - b.part).map(({id, snapshotHash}) => ({id, snapshotHash})),
  };
  const start = data.calendar?.weekStart;
  const later = data.date && start && data.date < start;
  const title = `「${recordedTitle(row.envelope.course)}」`;
  const when = later ? `${start} 起回手机「今天 → 刷新」取课` : "请在手机上刷新并核对当天状态";
  const text = currentOnly ? `目前已发布的安排为第 ${row.week} 周${title}，不能确认是否为上次提交。` :
    later ? `已提前发布第 ${row.week} 周${title}。` : row.parts > 1 ?
      `已发布第 ${row.week} 周「${courseTitle(row.envelope.course)}」${row.half ? "（半量）" : ""}，拆成 ${row.parts} 部分。` :
      `已发布跟练课程${title}。`;
  return { request: { ...sent, receipt }, text: text + when + "。网页无法确认手机已收到。" +
    (row.parts > 1 ? `共 ${row.parts} 部分，请取齐后在同一天按顺序练完。` : "") };
}

function PhonePickup({ data, receipt, hasEdits, pair }: {
  data: ScheduleResponse; receipt: CalendarReceipt; hasEdits: boolean; pair?: () => void;
}) {
  const cal = data.calendar!;
  const { rows, changed, kept, removed } = pickupRows(receipt, cal);
  const describe = (row: typeof rows[number], calendar = cal) => {
    const name = isElective(row) ? electiveTitle : row.kind === "formal" ? plannedLesson(data, row).text :
      [...calendar.trainingOptions, ...calendar.recoveryOptions].find(o => o.id === row.relaxId)?.label ?? "独立活动";
    return `${row.date} ${row.start}–${row.end} ${name}`;
  };
  const removedRows = removed.map(row =>
    <span key={row.id}>本次撤下 · {describe(row, receipt.calendar)}</span>);
  const withdrawals = removed.length > 3
    ? <details><summary>本次撤下 {removed.length} 个原时段</summary><div class="stack">{removedRows}</div></details>
    : removedRows;
  if (!rows.length) {
    return <><span>本次仅发布留空。{removed.length > 0 && "这些日期原有的安排已撤回。"}请在网页周课表核对留空日期，再回原手机“今天 → 刷新”更新安排。</span>{withdrawals}</>;
  }
  // 手机只在取到未来的实际时段时显示入口。按已核对的档案当地日判断，与网页绑定权限无关。
  const futureHint = rows.some(row => row.date > receipt.date) ? "未来的安排可点「查看后续安排」，到当天再刷新。" : "";
  const [first] = changed;
  const formal = changed.find(e => e.kind === "formal");
  const batch = formal?.batchId;
  const count = batch && data.activeCourses.find(c => c.batchId === batch && !c.variant)?.parts;
  const more = changed.filter(row => row !== first && row !== formal);
  const details = <>
    {more.map(row => <span key={row.id}>本次调整 · {describe(row)}</span>)}
    {kept.map(row => <span key={row.id}>原样保留 · {describe(row)}
      {row.completed ? " · 已完成" : row.activityState === "skipped" ? " · 已结束，未记完成" :
        row.activityState === "started" ? " · 已开始，结果待核对" : ""}</span>)}
  </>;
  const result = <>
    <span>核对代号「{data.code}」{first ?
      (kept.length ? " · 本次调整" : changed.length > 1 ? "和首项" : "和时段") + " · " + describe(first) :
      removed.length ? "，请核对撤下和保留的时段。" : "，本次没有新增时段。请按原日期核对保留的安排。"}</span>
    {formal && formal !== first && <strong>第一节正式课 · {describe(formal)}</strong>}
    {count && count > 1 && <span>这节正式课共 {count} 部分，取齐后按顺序核对，合计一练。</span>}
    {withdrawals}
    {more.length + kept.length > 3 ? <details>
      <summary>另有 {more.length} 项调整、{kept.length} 项原样保留</summary>
      <div class="stack">{details}</div>
    </details> : details}
    {rows.some(isElective) && <span>恢复选修单独记录，不抵主课。</span>}
    {first && !rows.some(row => row.kind === "formal" || isElective(row)) && <span>本次只发布了独立活动。</span>}
  </>;
  if (rows.some(isElective)) return <>{result}
    <span>恢复选修需要本人账号。请在新版养夏用本人账号登录，选择「{data.code}」，到“今天 → 刷新”核对。扫码绑定不能开始这节选修。{futureHint}</span>
    <small>首次开始要联网。已开始请回到原手机核对，网页发布不会自动打卡。</small>
  </>;
  const pickup = cal.returnStart && <span>请在原手机选择同一账号和档案。有待传记录先点「立即同步」，再点「今天 → 刷新」。{futureHint}是否取齐以手机为准，开练前按当天状态核对。</span>;
  if (!pair) return <>{result}{pickup || <span>网页已发布，还要在原手机取回。请回手机“养夏 → 今天 → 刷新”核对新安排。{futureHint}开练前再按当时状态选择。{data.age === "a65" && "还要核对陪护要求。"}</span>}</>;
  return <>
    {result}
    {pickup || <>
      <span>手机已连接？打开养夏“今天 → 刷新”。{futureHint}开练前按当时状态核对。</span>
      <small>网页只能核对发布结果，手机是否已取到课程请在手机上查看。</small>
    </>}
    <details>
      <summary>手机还没连接</summary>
      <div class="stack">
        <span>先核对家庭站点。{data.age === "a13"
          ? "请登记监护人取码，交给孩子本人在跟练手机上绑定。"
          : "可在手机用本人账号登录，选择「" + data.code + "」。也可以取码绑定。"}{profileNav}，选「{data.code} → 手机扫码绑定」。</span>
        <span>手机选“扫码 / 绑定码”。同一台手机可以复制绑定码，不用相机。一次性码 5 分钟内有效，仅绑定本档，不授予网页管理权。</span>
        {hasEdits ? <span>还有未保存的安排。离开前请先保存或放弃修改。</span> :
          <div><button class="btn" onClick={pair}>去本档案的手机绑定入口</button></div>}
      </div>
    </details>
  </>;
}

export function SchedulePage({
  reviewReturn, markDirty,
  canPrepare, canChangePlan, onOpenTask, onResume, historyTask, hasProfiles, self,
  profile,
  onNavigate,
  onRefreshProfiles,
}: {
  reviewReturn?: ReviewHandoff;
  markDirty: (dirty: boolean | "checking" | "draft" | "return" | "returnChecking") => void;
  canPrepare: boolean;
  hasProfiles: boolean;
  self: boolean;
  historyTask?: ScheduleTask;
  canChangePlan: boolean;
  onOpenTask:(tab:"profiles"|"assess",item:ScheduleCheckItem)=>void;
  onResume:(id:string)=>void;
  profile: ProfileSummary | null;
  onNavigate: (tab: TabId, docHint?: DocumentHint) => void;
  onRefreshProfiles: () => void;
}) {
  const [data, setData] = useState<ScheduleResponse | null>(null);
  const [documents, setDocuments] = useState<{ version: number; plan?: string; dietNote?: string }>();
  const mixedVersions = !!documents && !!data && (documents.version !== data.version || documents.version < (profile?.version ?? 0));
  const planDoc = !mixedVersions && documents?.plan;
  const dietNote = !mixedVersions && documents?.dietNote;
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setNotice] = useState<string | ReturnType<typeof directFeedback> | null>(null);
  const notice = typeof feedback === "string" ? feedback :
    feedback && data && profile?.canManage && !profile.consentBlocked && data.version >= profile.version ? feedback.text : null;

  // 排课选项
  const [readError, setReadError] = useState("");
  const [docsError, setDocsError] = useState("");
  const [docLoading,setDocLoading] = useState(false);
  const [revision,refresh] = useState(0);
  const [unconfirmed,setUnconfirmed]=useState(false);
  const [action,setAction] = useState<"plan"|"publish"|"calendar"|"invalidate">();
  const [edits, setEdits] = useState<CalendarEdits>({});
  const [keep, setKeep] = useState<Record<string, string>>({});
  useEffect(() => setKeep({}), [profile?.id, profile?.timezone, profile?.product]);
  const [holds, setHolds] = useState<Hold[]>([]);
  const [moveDirty, setMoveDirty] = useState(false);
  const [returnState, markReturn] = useState<ReturnState>();
  const returnChecking = returnState === "checking";
  const dirty = !!Object.keys(edits).length || !!holds.length || moveDirty || !!returnState;
  const writingCalendar = useRef(false);
  type WriteReceipt = CalendarReceipt & { withdrawing: boolean };
  const withdrawnMessage = "已撤回原安排，同日草稿不受影响。请让手机联网同步。";
  const uncertainCalendar = useRef<WriteReceipt>();
  const uncertainDirect = useRef<DirectRequest>();
  const checkingWrite = () => !!uncertainDirect.current || uncertainCalendar.current?.action === "publish" ||
    uncertainCalendar.current?.action === "save";
  // 仅从已保存草稿发布时可能没有本页修改。回执未知仍须提示，不能默默丢失原请求。
  const checkingCalendar = !!profile?.canManage && !profile.withdrawRequestedAt && !profile.adultPending &&
    (busy && writingCalendar.current || unconfirmed && checkingWrite() && !!uncertainCalendar.current);
  const draftHint = !!data?.calendar?.weekStart && !!data.calendar.weekEnd && !moveDirty && !unconfirmed;
  useLayoutEffect(() => {
    markDirty(checkingCalendar ? "checking" : returnChecking ? "returnChecking" : returnState ? "return" : dirty && draftHint ? "draft" : dirty);
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    if (dirty || checkingCalendar) window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      markDirty(false);
    };
  }, [dirty,checkingCalendar,draftHint,returnState]);
  const [published, setPublished] = useState<CalendarReceipt>();
  const [focusTarget,setFocusTarget] = useState("");
  const list = usePreparations(canPrepare);
  const [choiceDay, setDay] = useState<string>();
  const day = choiceDay ?? data?.days[0] ?? "";
  const [half, setHalf] = useState(false);
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [noFallFor,setNoFallFor]=useState("");
  const scope=data && data.date ? JSON.stringify([data.profileId,data.version,data.templateHash,data.currentSegment?.product,data.date]) : "";
  const confirmedNoFall=!!scope && scope===noFallFor;
  const [newDate,setNewDate]=useState(false);
  const lastDate=useRef<string>();
  const lastProduct=useRef<string | null>();
  const midnight=useRef<ReturnType<typeof setTimeout>>();

  const generation = useRef(0);
  const load = async (background=false) => {
    const start=performance.now();
    const request = ++generation.current;
    setDocuments(undefined);
    if (!profile) {
      setData(null);
      return;
    }
    if(!background) setData(null);
    setLoading(true);
    setReadError("");
    setDocsError("");
    setDocLoading(true);
    const path="/api/profiles/"+profile.id;
    // 资料读取失败不清空课程。两次请求分别显示加载、失败和空结果。
    void apiRequest<{version:number; dietNote?:string; documents:{docType:string; contentMd:string; currentPlan:boolean}[]}>(path+"/documents",
      {grantId:profile.grantId,signal:AbortSignal.timeout(15000)}).then(docs=>{
      if(request===generation.current) {
        if (!Number.isSafeInteger(docs.version) || docs.version < profile.version) throw Error("资料有更新，请刷新后重新核对。");
        setDocuments({ version:docs.version, plan:docs.documents.find(d=>d.docType==="plan" && d.currentPlan)?.contentMd,
          dietNote:profile.canManage ? docs.dietNote : undefined });
      }
    }).catch(e=>{if(request===generation.current) setDocsError(formatApiError(e));})
      .finally(()=>{if(request===generation.current)setDocLoading(false);});
    try {
      const sched=await apiRequest<ScheduleResponse>(path+"/schedule",{grantId:profile.grantId,signal:AbortSignal.timeout(15000)});
      if (request !== generation.current) return;
      if (sched.profileId !== profile.id || sched.code !== profile.code || sched.version < profile.version)
        throw Error("档案已经变化，请刷新后核对。");
      const crossed=!!lastDate.current && lastDate.current!==sched.date;
      lastDate.current=sched.date;
      if(crossed){
        setNoFallFor("");
        setNewDate(true);
      }
      clearTimeout(midnight.current);
      const until=sched.calendar?.millisecondsUntilRefresh ?? sched.millisecondsUntilDayChange;
      if(until && until>0){
        midnight.current=setTimeout(()=>{
          setNoFallFor("");
          if (!document.hidden && !document.querySelector(".app-shell[hidden]")) void load(true);
        },Math.max(300,until-(performance.now()-start)+200));
      }
      // 整套模板共用一个摘要。按上次成功读取的完整成品核对选择，重读期间 data 可暂时为空。
      const product = sched.currentSegment?.product ?? null;
      if (lastProduct.current !== undefined && lastProduct.current !== product) {
        setEdits(old => Object.fromEntries(Object.entries(old).map(([d, rows]) => [d, rows.map(resetFormalChoice)])));
        setDay("");
        setHalf(false);
        setPicks({});
      } else {
        setDay(previous => previous && !sched.days.includes(previous) ? undefined : previous);
      }
      lastProduct.current = product;
      const direct = uncertainDirect.current;
      if (direct) {
        const course = directPublication(direct, sched);
        if (course) {
          uncertainDirect.current = undefined;
          setUnconfirmed(false);
          setError(null);
          setAction(undefined);
          setNotice(directFeedback(sched, course, direct));
        } else {
          setError("尚未核实这次无日期发布。请核对档案、训练周、课程和全部分课。没有自动重发。");
          setAction("publish");
          setUnconfirmed(true);
        }
      }
      if (sched.calendar && sched.date) {
        const {calendar,date} = sched;
        setHolds(old => calendar.pilot ? old.filter(h => h.date >= date && h.date <= calendar.through) : []);
        const pending = uncertainCalendar.current;
        const matched = pending && verifiedDates(pending, sched);
        if (pending?.action === "publish" && matched?.size) {
          // 丢失响应后只读核对原操作，完整匹配再给取课入口。
          uncertainCalendar.current = undefined;
          setPublished(pending.withdrawing ? undefined : pending);
          setUnconfirmed(false);
          setError(null);
          setAction(undefined);
          setNotice(pending.withdrawing ? withdrawnMessage : null);
        } else if (pending?.action === "save" && matched?.size) {
          uncertainCalendar.current = undefined;
          setUnconfirmed(false);
          setAction(undefined);
          setError(null);
          setNotice("已核对草稿，未发布到手机。");
        } else if (pending?.action === "save" || pending?.action === "publish") {
          // 仍不齐全时保留原版本、日期与全部时段。单击刷新、回前台和自动重读都不能解除核对。
          setError(pending.action === "save" ? "重读后仍不能核实这次草稿是否保存。没有再次保存，也没有发布。" :
            pending.withdrawing ? "重读后仍不能核实撤回结果。请核对原安排是否已撤回、同日草稿是否保留。没有再次撤回。" :
            "重读后仍不能核实上一次发布。请先逐日核对已发布的时段、课程和本页未保存的修改。没有自动重发。");
          setAction("calendar");
          setUnconfirmed(true);
        } else {
          uncertainCalendar.current = undefined;
        }
        // 只保留原日期仍可编辑的选择。新一天绝不把昨天的未保存内容平移到今天。
        setEdits(old => Object.fromEntries(Object.entries(old)
          .filter(([d]) => d >= date && d <= calendar.through && (calendar.pilot || !calendar.locked.includes(d)) && (withdrawalOnly(sched) || !matched?.has(d)))));
      }
      setNotice(last => last && typeof last !== "string" && !directPublication(last.request, sched) ? null : last);
      setData(sched);
      refresh(n=>n+1);
      return sched;
    } catch (err) {
      if (request === generation.current) {setData(null);setReadError(formatApiError(err));}
    } finally {
      if (request === generation.current) setLoading(false);
    }
  };
  const reload=()=>{
    if (checkingWrite()) {
      // 只重读原操作，不并发刷新账号列表，以免一次点击发起两次互相覆盖的课表读取。
      if (!loading && !busy) void load(true);
      return;
    }
    setPublished(undefined);
    setNotice(null);setUnconfirmed(false);
    setError(null);setAction(undefined);
    setFocusTarget("");
    onRefreshProfiles();
    list.refresh();
    void load();
  };
  const endCheck = async () => {
    if (!checkingWrite() || loading || busy) return;
    const pending = uncertainCalendar.current;
    if (!window.confirm(pending?.action === "save" ? "草稿是否保存仍未核实。读到最新课表后结束核对，保留仍可编辑的本页修改。不会再次保存或发布。确定继续？" :
      pending?.withdrawing ? "仍无法核实撤回结果。结束核对不会再次撤回。请按最新课表核对原安排和草稿，确定结束？" :
      "仍无法核实上一次发布。结束本次核对不会撤回或再次发布课程。请按最新课表逐日核对，确定结束？")) return;
    if (pending?.action === "save" || pending?.action === "publish") {
      // 结束核对也只读原档。查不到最新课表不能丢掉原请求，查到匹配结果沿用正常回读。
      const latest = await load(true);
      if (!latest || uncertainCalendar.current !== pending) return;
      uncertainCalendar.current = undefined;
      setUnconfirmed(false);
      setError(null);
      setAction(undefined);
      setNotice("已结束本次核对，仍未确认原操作是否成功。没有重新提交。请先按最新课表逐日核对。");
      return;
    }
    uncertainCalendar.current = undefined;
    uncertainDirect.current = undefined;
    reload();
  };
  useEffect(() => {
    setNoFallFor("");
    setPicks({});
    void load();
    return ()=>{generation.current++;clearTimeout(midnight.current);};
  }, [profile?.id, profile?.version, profile?.timezone, profile?.consentBlocked, profile?.adultPending,profile?.withdrawRequestedAt]);

  useEffect(()=>{
    // 切回时若正在等网络或核实权限，等 App 核实通过再响应刷新，不能由 online 先读旧档。
    const reread=()=>{if(!busy && !document.hidden && !document.querySelector(".app-shell[hidden]")){list.refresh();void load(true);}};
    window.addEventListener("yangxia-schedule-refresh",reread);
    window.addEventListener("online",reread);
    return ()=>{
      window.removeEventListener("yangxia-schedule-refresh",reread);
      window.removeEventListener("online",reread);
    };
  },[profile?.id, busy]);
  const attention=useRef<HTMLDivElement>(null);
  const delivery=published && data && !notice && !error && verifiedDates(published, data).size ? published : undefined;
  const deliveredDays = delivery && data?.calendar && publicationDays(delivery.date, data.calendar, delivery.entries);
  const received = deliveredDays && weekCounts(deliveredDays, d => publishedDay(data!.calendar!, d));
  useEffect(()=>{
    if(!error && !notice && !delivery) return;
    attention.current?.focus({preventScroll:true});
    attention.current?.scrollIntoView({block:"center"});
  },[error,notice,delivery]);
  const reach=(id:string)=>{
    const target=document.getElementById(id)??document.getElementById("day-overview");
    if (!target) return;
    const details = target.closest("details");
    if (details) details.open = true;
    setFocusTarget(id);
    if (id.startsWith("week-")) return focusWeekTarget(target);
    target.focus({preventScroll:true});
    target.scrollIntoView({block:"center"});
  };
  const [missingHistory,setMissingHistory]=useState(false);
  useEffect(()=>{
    setMissingHistory(false);
    const target=historyTask?.historyTarget;
    if (!data || !target || !historyTask.pending()) return;
    const id=target==="day" ? "day-overview" : "history-"+target;
    const node=document.getElementById(id);
    if (!node) { setMissingHistory(true); return; }
    setFocusTarget(id);
    historyTask.focus(node);
  },[data,historyTask]);
  const openTask=(item:ScheduleCheckItem)=>{
    const target=item.target;
    if(!target || target==="phone" || !profile?.canManage) return;
    if(target==="day") return reach(item.start?"day-conflict-"+item.start:"day-medical");
    if(target==="half" && data?.calendar?.returnStart && document.getElementById("week-first")) return reach("week-first");
    if(target==="half" || target==="noFall") return reach(data?.calendar?.managed && !document.getElementById("option-"+target) ? "week-preview" : "option-"+target);
    if(target==="changePlan" && !canChangePlan) return;
    onOpenTask(["review","assess","nextSegment","changePlan"].includes(target)?"assess":"profiles",item);
  };
  useEffect(()=>{
    if(!focusTarget) return;
    // 当天记录独立加载。定位请求先到时，等待真实条目渲染完再聚焦。
    let node=document.getElementById(focusTarget);
    const root=document.getElementById("day-overview")?.parentElement;
    const observer=new MutationObserver(()=>{
      node=document.getElementById(focusTarget);
      if(!node) return;
      observer.disconnect();
      node.classList.add("task-focus");
      node.focus({preventScroll:true});
      node.scrollIntoView({block:"center"});
    });
    if (node) node.classList.add("task-focus");
    else if (root) observer.observe(root,{childList:true,subtree:true});
    return ()=>{observer.disconnect();node?.classList.remove("task-focus");};
  },[focusTarget]);

  const chosen = Object.fromEntries(Object.entries(picks).filter(([, v]) => Boolean(v)));
  const choice = day && (half || Object.keys(chosen).length) ? JSON.stringify({ day, half, picks: chosen }) : "";
  const [custom, setCustom] = useState<{ key: string; preview: ScheduleResponse["dayPreview"][string] | null } | null>(null);
  // 无日期卡待重选时，周课表仍按新成品首日做页面初查，提交前再按所选日期逐节核对。
  const verification=useScheduleCheck(profile,data,{day: day || data?.days[0] || "", half: !!day && half, picks:chosen, confirmedNoFall},revision);
  const checked=verification?.result;
  const check=checked && !canChangePlan ? {...checked,items:checked.items.map(item=>item.target==="changePlan"?
    {...item,target:null,message:"请由登记监护人登录，前往评估与复盘办理换版。"}:item)} : checked;
  const [previewFailure,setPreviewFailure] = useState<{key:string;message:string}>();
  const choiceKey = JSON.stringify([profile?.id, data?.version, choice,revision]);
  const previewProblem=previewFailure?.key===choiceKey?previewFailure.message:"";
  useEffect(() => {
    let alive = true;
    setCustom(null);setPreviewFailure(undefined);
    if (profile?.canManage && !profile.withdrawRequestedAt && !profile.adultPending && data && choice) {
      apiRequest<{ preview: ScheduleResponse["dayPreview"][string] | null; version: number }>(
        "/api/profiles/" + profile.id + "/schedule/preview", { method: "POST", grantId:profile.grantId, body: JSON.parse(choice),signal:AbortSignal.timeout(15000) },
      ).then(r => {
        if (!alive) return;
        if (r.version !== data.version) {
          setPreviewFailure({key:choiceKey,message:"档案已经变化，请刷新后重新排课。"});
          return;
        }
        setCustom({ key: choiceKey, preview: r.preview });
      }).catch(err => { if (alive) setPreviewFailure({key:choiceKey,message:formatApiError(err)}); });
    }
    return () => { alive = false; };
  }, [choiceKey, data]);

  const resumable=list.items?.filter(x=>!x.deleteOnly)??[];
  const pendingEntry = !canPrepare ? null : list.error ? <section class="banner warn" role="alert">
    <strong>未能读取待开始记录</strong><span>{list.error} 请先重试，已有进度无需重新建档。</span>
    <div><button class="btn small" onClick={list.refresh}>重新读取待开始记录</button></div>
  </section> : !list.items ? <div role="status">正在读取准备进度…</div> :
    resumable.length ? <section class="banner info">
      <strong>{resumable.length===1 ? resumable[0].code+" · 待开始" : "有 "+resumable.length+" 份待开始的准备记录"}</strong>
      {resumable.length>1 && <ul class="pending-codes">{resumable.map(item =>
        <li key={item.id}>{item.code} · {item.agedOut ? "按长者要求核对" : item.reviewRequired ? "核对变化" :
          item.hasEntry ? "核对后开始第 1 周" : "继续准备资料和入门评估"}</li>)}</ul>}
      <span>请本人核对准备资料，确认开始第 1 周后再排课。{profile && "这是另存的准备记录。补办当前档案请按该档的提示操作。"}</span>
      <div><button class="btn small primary" onClick={()=>resumable.length===1 ? onResume(resumable[0].id) : onNavigate("profiles")}>继续准备</button></div>
    </section> : list.items.length ? <section class="banner info">
      <strong>准备记录由原办理账号继续</strong>
      <span>请联系原办理人，在网页“家庭与档案 → 待开始”当面继续。这个账号仅可删除准备记录。</span>
      <div><button class="btn small" onClick={()=>onNavigate("profiles")}>查看待开始记录</button></div>
    </section> : null;
  if (!profile) {
    if (pendingEntry) return pendingEntry;
    if (canPrepare && !hasProfiles) return <section class="card first-visit">
      <header>
        <h2 class="muted">尚未建立或选择档案</h2>
        <h1 class="h1">想先从哪里开始？</h1>
        <svg viewBox="0 0 460 92" preserveAspectRatio="none" aria-hidden="true">
          <path fill="#bad8b1" d="M0 66 Q93 44 190 66 T354 52 Q401 28 460 12 V92 H0Z"/>
          <path fill="#74aa87" d="M0 68 Q82 52 189 73 T364 65 Q417 42 460 31 V92 H0Z"/>
          <path fill="#347f62" d="M0 87 Q82 70 201 81 T392 72 L460 53 V92 H0Z"/>
          <path fill="#ffebbb" d="M393 61 Q339 78 391 92 H347 Q307 75 393 61"/>
        </svg>
      </header>
      <button type="button" class="btn first-start" aria-labelledby="first-action" aria-describedby="first-purpose"
        onClick={() => onNavigate("profiles")}>
        <span id="first-purpose"><strong>开始锻炼</strong><small>从建档到第一练，按自己的进度来。</small></span>
        <span id="first-action">去建档</span>
      </button>
      <div class="grid-2">
        <button type="button" class="btn" onClick={() => onNavigate("docs", { topic: "sleep" })}>
          <span><strong>先看作息</strong><small>查看计划里的作息说明</small></span>
        </button>
        <button type="button" class="btn" onClick={() => onNavigate("docs", { topic: "food" })}>
          <span><strong>先看饮食</strong><small>浏览全家餐饮模板</small></span>
        </button>
      </div>
      <small class="muted">之前办过？请先核对站点和登录账号，或请管理这份档案的家人核对关联，不必重新建档。</small>
    </section>;
    return <div class="card">
      <h2 class="h2">尚未建立或选择档案</h2>
      <p class="muted">{canPrepare?"请在上方“选择正式档案”中选原代号。找不到时先核对站点、登录账号和授权。":"请监护人核对关联账号。当前账号只能查看已关联的档案。"}</p>
      <button class="btn primary" onClick={() => onNavigate("profiles")}>{canPrepare?"核对家庭与档案":"查看账号与关联"}</button>
    </div>;
  }
  const paused=!!profile.withdrawRequestedAt || !!profile.adultPending;
  const canManage=profile.canManage && !paused;
  const pendingCalendar = unconfirmed && checkingWrite() ? uncertainCalendar.current : undefined;
  const pendingDraft = pendingCalendar?.action === "save" ? pendingCalendar : undefined;
  const pendingDates = byDate(pendingCalendar?.entries ?? []);
  const visibleDates = pendingCalendar && data?.calendar && data.date && data.supportedForWorkout &&
    !data.calendar.entryRequired && !data.calendar.paused ? allCalendarDays(data.date, data.calendar).flat() : [];
  const outside = pendingCalendar && canManage && data?.profileId === pendingCalendar.profileId &&
    data.date && pendingDates.some(d => !visibleDates.includes(d));
  // 入门待办也可能来自已有开练记录的旧档。只有服务端核实尚未开始，才收起暂停与恢复。
  const entryRequired = data?.calendar?.entryRequired;
  const returningWeek = canManage && !profile.consentBlocked && !entryRequired && data?.calendar?.returning;
  const ended = !!data?.calendar?.returning;
  // 首屏初查按未勾半量的首日执行。它只拦常规主课，不代表半量、已发课或独立活动都不可用。
  const halfNotice = data?.calendar?.returnStart && data.calendar.returnHalf
    ? check?.items.find(item => item.code === "HALF_REQUIRED" && item.target === "half" && item.level === "block") : undefined;
  // 恢复卡已有原周、评估和实际待办，避免同一操作重复列两次。核对回执时仍保留安全要求。
  const pageCheck = check && (returningWeek || halfNotice) ? {...check, items:check.items.filter(item => {
    if (!returningWeek) return item !== halfNotice;
    if (returnChecking && item.level === "stop") return true;
    if (item.code === "RETURN_TRAINING_REQUIRED") return false;
    return !returningWeek.blockers.some(x => x.code === item.code && x.target === item.target && x.message === item.message) &&
      !(["MASTERY","REVIEW_DUE","REVIEW_SAVED"].includes(item.code) && item.start === returningWeek.start) &&
      !(item.code === "INTERRUPTION" && item.target === "assess" && item.reason === "中断") && item.target !== "half";
  })} : check;
  const canPlan=!returnChecking && !entryRequired && !loading && !unconfirmed && canManage && !profile.consentBlocked && !data?.calendar?.paused && check?.plan==="checked";
  const canPublish=!returnChecking && !ended && !entryRequired && !loading && !unconfirmed && canManage && !profile.consentBlocked && !data?.calendar?.managed && !data?.calendar?.paused && check?.publish==="checked" && !previewProblem;
  const failAction=(err:unknown,which:"plan"|"publish"|"calendar"|"invalidate")=>{
    setAction(which);
    if(err instanceof ApiError && err.code==="DAY_CHANGED"){setNoFallFor("");void load(true);}
    const unknown = !(err instanceof ApiError) || err.status === 408 || err.status >= 500;
    setUnconfirmed(unknown);
    setError(formatApiError(err));
    // 回执不明时先保留未保存的选择。断网时立即重读档案会因无法核实权限而关闭页面。
    // 登录或授权失效仍由 API 统一处理，明确拒绝和用户主动重读仍重新核对。
    if (unknown) return;
    refresh(n=>n+1);
    onRefreshProfiles();
  };

  const writeCalendar = async (write: CalendarWrite) => {
    if (!canManage || entryRequired || !data?.calendar || !data.date || !data.templateHash || busy || loading || unconfirmed || writingCalendar.current) return;
    writingCalendar.current = true;
    const withdrawing = write.action === "publish" && withdrawalOnly(data);
    const sent: WriteReceipt = { withdrawing, action: write.action, entries: write.entries ?? [], profileId: data.profileId,
      product: data.currentSegment?.product, calendar: data.calendar, templateHash: data.templateHash, date: data.date, version: data.version + 1 };
    setPublished(undefined);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await apiRequest<{ok:true; version:number; publication?: CalendarReceipt["publication"]}>(`/api/profiles/${profile.id}/calendar`, {
        method: "POST", grantId: profile.grantId, signal: AbortSignal.timeout(30000),
        body: { ...write, ...(data.calendar.pilot ? { pilotRevision: 1 } : {}), expectedVersion: data.version, date: data.date, templateHash: data.templateHash,
          ...(data.age === "a65" && write.action === "publish" ? { confirmedNoFall } : {}) },
      });
      if (result.ok !== true || result.version !== sent.version) throw Error("未能核实处理结果。");
      if (write.action === "publish") sent.publication = result.publication;
      const readBack = (write.action === "publish" || write.action === "save") && !!sent.entries.length;
      const saved = readBack ? verifiedDates(sent, await load(true)) : new Set(sent.entries.map(entry => entry.date));
      if (readBack && !saved.size) throw Error("未能完整核对这次调整，请刷新并核对全部涉及日期。");
      if (!withdrawing) setEdits(old => Object.fromEntries(Object.entries(old).filter(([date]) => !saved.has(date))));
      if (withdrawing) setNotice(withdrawnMessage);
      else if (readBack && write.action === "publish") setPublished(sent);
      else setNotice({
        save: "已保存草稿，未发布到手机。",
        publish: "已发布日期安排，请让手机联网同步。更新个人计划单后可查看新安排。",
        pause: "已暂停计划。请让各台手机联网同步，保留实际完成量和不适记录。",
        resume: "已恢复计划。请逐日核对并重新发布，原课程不会自动恢复。",
      }[write.action]);
      setNoFallFor("");
      onRefreshProfiles();
      if (!readBack) await load(true);
    } catch (err) {
      if (!(err instanceof ApiError) || err.status === 408 || err.status >= 500) uncertainCalendar.current = sent;
      failAction(err, "calendar");
      if (err instanceof ApiError && err.code !== "DAY_CHANGED" &&
        (err.status === 409 || err.code === "CALENDAR_BLOCKED")) await load(true);
    } finally {
      writingCalendar.current = false;
      setBusy(false);
    }
  };

  const handleGeneratePlan = async () => {
    if(!canPlan || busy || !data) return;
    setPublished(undefined);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ ok: true; version: number; id: string; contentMd: string; file: string }>(`/api/profiles/${profile.id}/plan-sheet`, {
        method: "POST", signal:AbortSignal.timeout(30000),
        body: { expectedVersion: data.version },
      });
      if (res?.ok !== true || res.version !== data.version + 1 ||
          ![res.id, res.file, res.contentMd].every(value => typeof value === "string" && value.trim())) {
        throw Error("未能核实本周个人计划单的生成结果。");
      }
      setDocuments({version:res.version,plan:res.contentMd});
      setNotice(data.supportedForWorkout
        ? "本周个人计划单已生成。课程需另行发布，发布后请在手机上同步查看。"
        : "本周个人计划单已生成。");
      onRefreshProfiles();
      await load();
    } catch (err) {
      failAction(err,"plan");
    } finally {
      setBusy(false);
    }
  };

  const pickupFrom = data?.date && data.calendar?.weekStart && data.date < data.calendar.weekStart
    ? data.calendar.weekStart : undefined;
  const handlePublish = async () => {
    if (!canPublish || busy || !data?.currentSegment || !day || pending) return;
    const sent: DirectRequest = { before: data, day, half,
      picks: Object.fromEntries(Object.entries(picks).filter(([, v]) => Boolean(v))) };
    setPublished(undefined);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<NonNullable<DirectRequest["receipt"]>>(
        `/api/profiles/${profile.id}/courses/publish`,
        {
          method: "POST", grantId: profile.grantId, signal:AbortSignal.timeout(30000),
          body: {
            expectedVersion: data.version,
            date:data.date, templateHash:data.templateHash,
            week: data.currentSegment.week,
            day,
            half,
            ...(Object.keys(sent.picks).length ? { picks: sent.picks } : {}),
            ...(data.age === "a65" ? { confirmedNoFall } : {}),
          },
        },
      );
      if (!res?.batchId || !res.parts?.length || res.version !== data.version + 1) throw Error("未收到完整的发布回执。");
      sent.receipt = res;
      const read = await load(true);
      const course = directPublication(sent, read);
      if (!read || !course) throw Error("未能完整核对这次无日期发布。请在原档案重新读取。");
      setNotice(directFeedback(read, course, sent));
      onRefreshProfiles();
    } catch (err) {
      if (!(err instanceof ApiError) || err.status === 408 || err.status >= 500) uncertainDirect.current = sent;
      failAction(err,"publish");
    } finally {
      setBusy(false);
    }
  };

  const handleInvalidate = async (course: ScheduleResponse["activeCourses"][number]) => {
    if (!data || busy || unconfirmed) return;
    const { id: courseRecordId, segment, week, day, half, parts } = course;
    // 仅无日期的旧课有此入口。与服务端一致，同一段、周、训练日和半量标记的所有版本一起撤回。
    const affected = data.activeCourses.filter(c => c.segment === segment && c.week === week && c.day === day && c.half === half);
    const multiple = affected.some(c => c.variant !== course.variant);
    const lesson = affected.find(c => !c.variant) ?? course;
    const title = `第 ${week} 周「${courseTitle(lesson.envelope.course)}」${half ? "（半量）" : ""}`;
    const what = multiple ? `${title}的全部版本和各部分（共 ${affected.length} 份）` :
      parts > 1 ? `${title}（${parts} 部分一起）` : `「${recordedTitle(course.envelope.course)}」`;
    setAction(undefined);
    const reason = window.prompt(`作废${what}？手机下次同步时会撤回，作废后不能恢复。\n写一句原因：`, "");
    if (reason === null) return;
    setPublished(undefined);
    if (!reason.trim()) {
      setError("作废要写一句原因");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { ids } = await apiRequest<{ids: string[]}>(`/api/profiles/${profile.id}/courses/${courseRecordId}/invalidate`, {
        method: "POST", signal:AbortSignal.timeout(30000),
        body: { expectedVersion: data?.version, reason: reason.trim().slice(0, 200) },
      });
      if (!Array.isArray(ids) || ids.length !== affected.length || !affected.every(c => ids.includes(c.id))) {
        throw Error("未能核实这批课程的作废范围。");
      }
      const result = multiple ? `已作废同批全部版本和各部分，共 ${ids.length} 份` :
        parts > 1 ? `已作废这一天的 ${ids.length} 部分` : "已作废这节课";
      setNotice(result + "。手机下次同步时会撤回。");
      await load();
    } catch (err) {
      failAction(err,"invalidate");
    } finally {
      setBusy(false);
    }
  };

  const rotateGroups = day && data ? data.pickGroupsByDay[day] ?? {} : {};

  // 阶段 9：每天估算多长、要不要拆（设计稿"排课：一天拆成几部分"）
  const handoff = reviewReturn && self && canManage && data && data.version === profile.version
    ? reviewDestination(data, profile.id, profile.code, reviewReturn.version, reviewReturn) : undefined;
  const returning = reviewReturn && matchesDestination(reviewReturn, handoff) ? handoff : undefined;
  const preview = data?.dayPreview ?? {};
  const pending = !!choice && !previewProblem && custom?.key !== choiceKey;
  const cur = choice ? (pending ? undefined : custom?.preview) : preview[day];
  const trainingWeek = Object.values(preview).some((p) => p.training);
  // 发布了的课：拆成几部分的按天归在一起（一起列、一起作废）
  const groups = (data?.activeCourses ?? []).reduce<{ key: string; rows: ScheduleResponse["activeCourses"] }[]>((acc, c) => {
    const key = c.parts > 1 ? `${c.batchId}|${c.segment}|${c.week}|${c.day}|${c.half}|${c.variant}` : c.id;
    const g = acc.find((x) => x.key === key);
    if (g) g.rows.push(c);
    else acc.push({ key, rows: [c] });
    return acc;
  }, []).map((g) => ({ ...g, rows: [...g.rows].sort((a, b) => a.part - b.part) }));

  return (
    <div class="stack schedule-page" style={{ gap: "18px" }}>
      <div class="row-between">
        <div>
          <div class="eyebrow">排课中心</div>
          <h1 class="h1">
            {profile.code} · {data?.currentSegment ? `第 ${data.currentSegment.n} 段第 ${data.currentSegment.week} 周` : profile.product}
          </h1>
          <div class="row" style={{ marginTop: "6px" }}>
            <span class="tag ok">{data?.currentSegment?.product ?? profile.product}</span>
            {trainingWeek && <span class="tag info">这一周的课带呼吸练习和动作前讲解</span>}
            <span class="tag">时区：{profile.timezone}</span>
            {!canManage && <span class="tag info">只读视图</span>}
          </div>
        </div>
        <div class="row">
          {canManage && data?.calendar && !entryRequired && !data.calendar.paused && data.supportedForWorkout &&
            <button class={returningWeek ? "btn" : "btn primary"} onClick={() => reach(document.getElementById("week-settings") ? "week-settings" : "week-center")}>安排整周</button>}
          {!(pendingCalendar && readError) && <button class="btn" onClick={reload} disabled={loading || busy || returnChecking}>
            {loading ? "刷新中..." : "刷新"}
          </button>}
          {canManage && (
            <button class="btn" onClick={handleGeneratePlan} disabled={busy || !canPlan}>
              生成 / 更新本周计划单
            </button>
          )}
        </div>
      </div>
      {profile.adultPending && !profile.withdrawRequestedAt ? <div class="banner warn" role="status">
        <strong>档案已交接，需先完成成人换版</strong>
        <span>请本人到“评估与复盘 → 换场地或年龄段”核对成人告知和当前计划。完成后回排课重新检查。</span>
        {profile.canManage && <div><button class="btn small" onClick={()=>onOpenTask("assess",{code:"CHANGE_PLAN",level:"block",affects:["plan","publish"],target:"changePlan",role:"本人",message:"请本人先办理成人换版。"})}>去办理成人换版</button></div>}
      </div> : (paused || !profile.canManage || (!!verification?.error && profile.consentBlocked)) &&
        <ConsentHint profile={profile} onNavigate={onNavigate} />}
      {!profile.canManage && <p class="notice plain">当前账号只能查看。{data?.hasConflict && "有冲突记录需要核对。"}请有管理权限的人打开这份档案处理排课和复盘。</p>}
      {newDate && data && <div role="status" class="banner info">
        已到 {data.date}，以下按档案时区显示今天的安排。请重新核对仍可编辑的草稿。{data.age==="a65" && "请按今天的实际情况重新核对发课前确认。"}
      </div>}
      {readError && !pendingCalendar && <div class="banner warn" role="alert">本周课程未能读取。{readError}<button class="btn small" onClick={reload}>重新读取课程</button></div>}
      {canManage && data && !check && !verification?.error && <div role="status">正在检查本周计划和所选训练日…</div>}
      {canManage && (verification?.error || check?.plan==="unchecked" || (data?.supportedForWorkout && check?.publish==="unchecked")) &&
        <div class="banner warn" role="alert">
          <strong>部分排课条件还未核实</strong>
          <span>{verification?.error || "请检查档案、网络和配套模板后重试。"}</span>
          <div><button class="btn small" onClick={reload}>重新检查</button></div>
        </div>}
      {historyTask && missingHistory && <div class="banner warn" role="alert">当前页面未显示这条原记录。请保留原档，刷新后核对。<button class="btn small" onClick={reload}>重新读取课程</button></div>}
      {canManage && pageCheck && <ScheduleStatus code={profile.code} check={pageCheck} open={openTask} teen={profile.age === "a13"}
        weekly={data?.calendar?.managed} hasOverview workout={data?.supportedForWorkout && !(delivery && data?.calendar?.returnStart)}/>}
      {canManage && !profile.consentBlocked && <ReturnTraining profile={profile} schedule={data} mark={markReturn}
        disabled={busy || loading || unconfirmed} refresh={() => load(true)} changed={() => {
          setNotice(null); setPublished(undefined); setError(null); setAction(undefined); onRefreshProfiles();
        }}
        open={openTask} reach={reach}/>}
      {canManage && entryRequired && <div class="banner info">
        <strong>完成入门评估后再排课</strong>
        <span>请先按上方提示核对原档。入门前不能保存草稿、发布留空或暂停计划。{data?.calendar?.paused && "原计划仍暂停，补办后请回这里核对恢复条件。"}</span>
      </div>}
      {canManage && canPublish && !pending && day && data?.supportedForWorkout && !data.calendar && (
        <div class="row-between schedule-ready">
          <span>已核对所选训练日。{data.activeCourses.length ? "请先核对下方已发布的课程。" :
            pickupFrom ? `可提前发布，${pickupFrom} 起回手机刷新取课。` : "发布后，手机同步即可查看。"}</span>
          <button type="button" class="btn small" onClick={()=>reach("schedule-days")}>去选训练日</button>
        </div>
      )}
      {error && <div class="banner danger schedule-error" ref={attention} tabIndex={-1} role="alert">
        <strong>{unconfirmed ? "尚未确认操作结果" : action==="publish"?"未能发布课程":action==="plan"?"未能生成计划单":"操作未完成"}</strong>
        <span>{pendingCalendar && readError ? "本周课程未能读取。" + readError : error}</span>
        {pendingCalendar?.action === "publish" && <span>
          {pendingCalendar.withdrawing ? "撤回" : "发布"}待核对 · {pendingDates.join("、")}。
          请留在本页。{!outside && visibleDates.length > 0 && "可点日期查看。"}处理其他日期前先核实或主动结束本次核对。
        </span>}
        {pendingCalendar && outside && <div class="stack" role="group" aria-label="原日期与请求内容">
          <strong>部分日期已不在当前课表。以下是原请求，结果仍待核对。</strong>
          {pendingDates.map(d => <span key={d}>{d} · {requestedDay(pendingCalendar,d)}</span>)}
          <span>旧日安排不会自动改到今天。
            {pendingDraft ? "草稿不会发到手机，请在本页点「重新读取并检查」。" : "请在原手机核对已取回的安排或历史记录。"}
            仍无法核实时可点「结束本次核对」，不会重发。</span>
        </div>}
        {pendingDraft ?
          <span>草稿待核对 · {pendingDates.join("、")}。请留在本页，退出或换档可能丢失本页修改。联网后点「重新读取并检查」。如要继续修改，请先结束本次核对。</span> :
          unconfirmed && <span>请勿重复提交。联网后点“重新读取并检查”，核对{action==="calendar" ? "计划状态、草稿和已发布的日期" :
          action==="plan" ? "本周个人计划单" : action==="invalidate" ? "已发布课程和作废了的课" : "已发布课程"}。</span>}
        <div class="row">
          <button class="btn small" disabled={loading || busy} onClick={reload}>重新读取并检查</button>
          {checkingWrite() && <button class="btn small" disabled={loading || busy} onClick={endCheck}>结束本次核对</button>}
        </div>
      </div>}
      {notice && <div ref={attention} class="banner ok" tabIndex={-1} role="status">{notice}</div>}
      {delivery && canManage && data &&
        <div ref={attention} class="banner ok" tabIndex={-1} role="status">
          {data.calendar?.returnStart && <ReturnPath step={3}/>}
          <strong>已发布日期安排</strong>
          {!delivery.publication && <span>已核对目前已发布的安排，不能确认是否由上次提交产生。</span>}
          {received && deliveredDays && <span>服务器当前发布 · {deliveredDays[0]} 至 {deliveredDays.at(-1)} · {received.days} 天有安排，
            {received.formal} 节主课，{received.electives && <>{received.electives} 节恢复选修，</>}{received.activities} 项独立活动，主动留空 {received.blank} 天。</span>}
          {data.calendar?.returnStart && deliveredDays && <span>
            {deliveredDays.filter(d => data.calendar?.savedDraftDates?.includes(d)).length} 天仍是草稿，未随本次发布。
            {Object.keys(edits).length > 0 && "另有本页修改未保存。"}
          </span>}
          <PhonePickup data={data} receipt={delivery} hasEdits={Object.keys(edits).length > 0}
            pair={(self || profile.age === "a13") && canChangePlan ? () => onOpenTask("profiles", {code:"PAIR_DEVICE",
              role:profile.age === "a13" ? "登记监护人" : "本人", target:"profile", level:"notice", affects:[], message:"核对原档并绑定手机"}) : undefined}/>
        </div>}
      {reviewReturn && !returning && !busy && !loading && data && !notice && !delivery && !error &&
        <div class="banner warn" role="status">{reviewReturn.draft && data.date && data.date > reviewReturn.draft
          ? `${reviewReturn.draft} 已过，不会把原草稿移到今天。` : "日期、版本或安排有变化，未自动定位原日期。"}
          请按下方最新课表和待办核对。
        </div>}
      {pendingEntry}
      {docLoading && !data && !paused && <p role="status">正在核对本周资料…</p>}
      {readError && !paused && planDoc && <section class="card"><h2>本周个人计划单</h2><MarkdownView content={planDoc}/></section>}
      {data && !paused && <>
      {!ended && canManage && data.supportedForWorkout && data.currentSegment && !data.calendar?.managed &&
        !data.calendar?.paused && !entryRequired && data.invalidatedCourses.some(old =>
          old.segment === data.currentSegment!.n && old.week === data.currentSegment!.week &&
          !data.activeCourses.some(c => c.segment === old.segment && c.week === old.week && c.day === old.day && c.half === old.half)) &&
        <div class="banner warn">
          <strong>本周有作废的无日期课程</strong>
          <span>请核对本周训练日与已练记录。需要重发时在「发布跟练课程到手机」重新选择，已练过的不用补练。</span>
          <div class="row">
            <button class="btn small" onClick={() => reach("history-invalidated")}>查看作废课程</button>
            <button class="btn small" onClick={() => reach("schedule-days")}>核对无日期训练日</button>
          </div>
        </div>}
      {data && !data.supportedForWorkout && (
        <div class="banner info">
          <strong>6–12 岁户外与游戏版（家长版）不导出手机跟练课程</strong>
          <span>该年龄段以亲子户外活动与游戏引导为主，请直接阅读家长指导文档。</span>
          <div>
            <button class="btn small primary" onClick={() => onNavigate("docs", profile.product ?? undefined)}>
              打开《{profile.product}》阅读
            </button>
          </div>
        </div>
      )}

      {/* 发布跟练课程卡片 */}
      {data.supportedForWorkout && canManage && !entryRequired && data.calendar && data.date && data.templateHash &&
        <WeeklySchedule keep={keep} setKeep={setKeep} reviewReturn={returning} data={data} grantId={profile.grantId}
          returnToWeek={returningWeek ? () => reach("week-return") : undefined} halfNotice={halfNotice?.message}
          holds={holds} setHolds={setHolds} edits={edits} setEdits={setEdits} disabled={loading || busy || unconfirmed || returnChecking}
          awaiting={pendingCalendar} checkAgain={!loading && !busy ? reload : undefined} markMoveDirty={setMoveDirty}
          firstLesson={!returning && self && check?.publish === "checked" && !profile.consentBlocked && !data.hasConflict &&
            !ended && data.calendar.pilot && data.currentSegment?.phase === "起始" && data.currentSegment.n === 1 && data.currentSegment.week === 1 &&
            !data.calendar.managed && !data.calendar.completed && !data.activeCourses.length &&
            !data.invalidatedCourses.length && !data.recentSessions.length}
          blocked={profile.consentBlocked || data.hasConflict || !check || check.publish === "unchecked"}
          submit={writeCalendar} openTask={openTask} go={onNavigate} refresh={reload} showDayOverview={() => reach("day-overview")}
          confirmedNoFall={confirmedNoFall} setNoFall={value=>setNoFallFor(value ? scope : "")}/>}
      {data?.supportedForWorkout && <MoveSearch key={profile.id} id={profile.id} />}
      {data?.supportedForWorkout && canManage && <DayPanel key={profile.id + ":" + data.version} revisionKey={revision} reloading={loading} id={profile.id} onChanged={() => { onRefreshProfiles(); void load(); }} />}
      {data && data.supportedForWorkout && canManage && !ended && !entryRequired && !data.calendar?.managed && !data.calendar?.paused && (
        <div class="card publish-card">
          <div class="row-between">
            <div>
              <h2 class="h2">发布跟练课程到手机</h2>
              {data.calendar && <div class="muted">这里发课不绑定日期。启用按日期发布后，只能在周课表中调整。</div>}
              <div class="muted">选择训练日，核对动作和时长后再发布。手机同步后，开练前还要核对当天状态。</div>
            </div>
          </div>

          {previewProblem && <div class="notice warn" role="alert">
            未能读取所选版本的预览。{previewProblem} <button class="btn small" onClick={reload}>重新读取预览</button>
          </div>}
          <div class="day-cards" role="group" aria-label="训练日" id="schedule-days" tabIndex={-1}>
            {data.days.map((d) => {
              const pv = d === day ? cur : preview[d];
              const lesson = plannedLesson(data, { day: d, half: d === day && half });
              return (
                <button key={d} type="button" class="day-card" aria-pressed={day === d} onClick={() => { setDay(d); setPicks({}); }}>
                  <span class="row-between" style={{ width: "100%", alignItems: "baseline" }}>
                    <span class="d">{lesson.title}</span>
                    {pv?.minutes != null && <span class="num muted" style={{ fontSize: "15px" }}>跟练约 {pv.minutes} 分钟</span>}
                  </span>
                  {lesson.label && <span class="m">主课 · {lesson.subtitle}{pv?.training && (data.currentSegment?.week === 1 ? " · 培训期" : " · 保留讲解")}</span>}
                  {pv && lesson.label?.category === "综合" && <span class="m">{cardioNotice(lesson, pv, d === day && half)}</span>}
                  {pv ? <span class="m">{pv.moves.join("、")}</span> : <span class="m">{d === day && pending ? "等待预览" : d===day && previewProblem ? "预览读取失败" : "暂无动作预览，发布条件单独核对"}</span>}
                  {pv && <span class={`chip ${pv.parts ? "choose" : ""}`}>{pv.parts ? `拆成 ${pv.parts.length} 部分` : "一节练完"}</span>}
                </button>
              );
            })}
          </div>

          {cur && <p class="hint">{cur.variants?.length ? "一并发布" + cur.variants.join("、") + "。开练前按当天情况在手机上选一个版本。涉及器材时须现场核对。作废这批课时，同批版本一起作废。" : "这一天没有可单独播放的其他版本。培训、半量或原文无法确定做法时，照对应说明处理。"}</p>}
          {cur?.parts && (
            <div class="split-box">
              <div class="row" style={{ gap: "10px" }}>
                <strong style={{ fontSize: "17px" }}>拆成 {cur.parts.length} 部分，要当天练完</strong>
                <span class="muted" style={{ fontSize: "14px" }}>整节约 {cur.minutes} 分钟，超过上限；循环不拆，在动作之间拆</span>
              </div>
              <div class="split-parts">
                {cur.parts.map((pt, k) => {
                  const from = cur.parts!.slice(0, k).reduce((n, x) => n + x.moves.length, 0);
                  return (
                  <div key={pt.n} class="split-part">
                    <div class="row-between"><strong>第 {pt.n} 部分</strong><span class="num muted" style={{ fontSize: "15px" }}>约 {pt.minutes} 分钟</span></div>
                    <ol>
                      {cur.training && <li class="breath"><span class="n">·</span>呼吸练习</li>}
                      {pt.moves.map((m, i) => <li key={m}><span class="n num">{from + i + 1}</span>{m}{cur.training ? <span class="muted"> · 先讲解</span> : null}</li>)}
                    </ol>
                    {!pt.follow ? missingFollow : pt.follow.length > 0 && <div class="split-follow">照成品做{pt.follow.map((f,i) => <p key={i}>{f}</p>)}</div>}
                  </div>
                  );
                })}
              </div>
              <div class="muted">各部分合计一次训练，每部分都按成品热身和拉伸。时长按当前选择估算，发布时再核对。</div>
            </div>
          )}

          {cur && !cur.parts && !cur.follow && <div class="split-follow">{missingFollow}</div>}
          {cur && !cur.parts && cur.follow?.length > 0 && <div class="split-follow">照成品做
            {cur.follow.map((f,i) => <p key={i}>{f}</p>)}
          </div>}
          <div class="grid-3">
            {Object.entries(rotateGroups).map(([group, moves]) => (
              <label class="field" key={group}>
                <span>轮换动作（{group}）</span>
                <select
                  value={picks[group] ?? ""}
                  onChange={(e) => setPicks({ ...picks, [group]: (e.target as HTMLSelectElement).value })}
                >
                  <option value="">按规则自动轮换</option>
                  {moves.map((mv) => (
                    <option key={mv} value={mv}>
                      {mv}
                    </option>
                  ))}
                </select>
              </label>
            ))}

            <div class="stack" style={{ justifyContent: "center" }}>
              <label class="check">
                <input id="option-half" type="checkbox" disabled={!day} checked={half} onChange={(e) => setHalf((e.target as HTMLInputElement).checked)} />
                <span>半量课（中断后回来的第一次：组数减半向上取整，次数、秒数、休息不变）</span>
              </label>
            </div>
          </div>

          {data.age === "a65" && (
            <div class="banner warn">
              <label class="check">
                <input
                  type="checkbox"
                  id="option-noFall" checked={confirmedNoFall}
                  disabled={loading || !scope} onChange={(e) => {setNoFallFor(e.currentTarget.checked?scope:"");setNewDate(false);}}
                />
                <span>
                  <strong>65 岁以上发课前必确认</strong>：本人或家人确认最近未发生摔倒、差点摔倒或头晕
                </span>
              </label>
            </div>
          )}

          {pickupFrom && <p class="notice plain">本训练周从 {pickupFrom} 开始。可提前发布，到开始日再回手机「今天 → 刷新」取课。</p>}
          {previewProblem && <p class="notice warn">暂不能发布，请先重新读取上方的训练日预览。</p>}
          {check && check.publish!=="checked" && <ScheduleStatus code={profile.code} check={check} open={openTask} teen={profile.age === "a13"}
            action="publish" hasOverview workout={data?.supportedForWorkout}/>}
          {verification?.error && <p class="notice warn">未能核实发布条件。<button class="btn small" onClick={reload}>重试检查</button></p>}
          <div class="row">
            <button
              class="btn primary"
              onClick={handlePublish}
              disabled={busy || !canPublish || pending || !day || data.hasConflict || (data.age === "a65" && !confirmedNoFall)}
            >
              {busy ? "发布中..." : !day ? "请重新选择训练日" : `发布第 ${data.currentSegment?.week ?? 1} 周 ${plannedLesson(data, { day }).title}课程${cur?.parts ? `（${cur.parts.length} 部分）` : ""}`}
            </button>
          </div>
        </div>
      )}

      {/* 活跃课程 & 计划单 */}
      <div class="grid-2">
        {data.coursesHidden || (!canManage && profile.consentBlocked) ?
          <div class="card"><h2 class="h2">{profile.consentBlocked ? "当前不能查看课程" : "回手机查看课程"}</h2>
            {profile.consentBlocked ? <p>请先到“家庭与档案 → {profile.code} 的确认”核对尚未完成的告知。</p> :
              <p>按日期发布的课程在手机上查看。请在原手机核对代号「{profile.code}」，打开「今天 → 刷新」。未来的安排可点「查看后续安排」。</p>}
          </div>
          : <div class="card">
          <div class="row-between">
            <h2 class="h2" id="history-courses" tabIndex={-1}>{data.calendar?.managed ? "跟练版本及分课" : "已发布课程"}（{data.activeCourses.length}）</h2>
          </div>
          {!data?.activeCourses.length ? (
            <p class="muted">{data.calendar?.managed ? "暂时没有有效的正式跟练课，独立恢复见周课表。" : "暂时没有已发布的课程。"}{canManage && data.supportedForWorkout && canPublish && "核对上方训练日后可以手动发布。"}</p>
          ) : (
            <div class="stack">
              {groups.map((g) => {
                const c = g.rows[0];
                const lesson = publishedLesson(c);
                const scheduled = data.calendar?.published.find(row=>row.batchId === c.batchId);
                const details = (
                  <>
                  {scheduled && <strong>{scheduled.date} · {scheduled.start}–{scheduled.end}</strong>}
                  {!c.envelope.follow ? missingFollow : c.envelope.follow.length > 0 && (
                      <div class="muted">
                        <strong>照成品做（不在跟练里）：</strong>
                        {c.envelope.follow
                          .map((item: any) =>
                            typeof item === "string" ? item : [item?.name, item?.reason ?? item?.text].filter(Boolean).join("："),
                          )
                          .filter(Boolean)
                          .join("；")}
                      </div>
                    )}
                    <CourseChecks checks={c.envelope.checks ?? []} />
                    {c.envelope.notes.length > 0 && (
                      <div class="muted">
                        <strong>注意事项：</strong>
                        {c.envelope.notes
                          .map((item: any) =>
                            typeof item === "string" ? item : [item?.name, item?.reason ?? item?.text].filter(Boolean).join("："),
                          )
                          .filter(Boolean)
                          .join("；")}
                      </div>
                    )}

                  </>
                );
                if (c.parts <= 1) {
                  return (
                    <div class="card-soft" key={g.key}>
                      <div class="row-between">
                        <strong>{lesson.title}</strong>
                        <div class="row">
                          <span class="tag ok">{lesson.subtitle}</span>
                          {canManage && !data.calendar?.managed && (
                            <button class="btn small danger" onClick={() => void handleInvalidate(c)} disabled={busy || unconfirmed}>
                              作废
                            </button>
                          )}
                        </div>
                      </div>
                      {details}
                    </div>
                  );
                }
                // 拆成几部分的一天：一起列、一起作废
                return (
                  <div class="part-group" key={g.key}>
                    <div class="part-group-head">
                      <span class="row" style={{ gap: "10px" }}>
                        <strong style={{ fontSize: "16px" }}>{lesson.title}</strong>
                        <span class="tag ok">{lesson.subtitle}</span>
                        <span class="chip choose">拆成 {c.parts} 部分 · 要当天练完</span>
                      </span>
                      {canManage && !data.calendar?.managed && (
                        <button class="btn small danger" onClick={() => void handleInvalidate(c)} disabled={busy || unconfirmed}>
                          作废这一天（{c.parts} 部分一起）
                        </button>
                      )}
                    </div>
                    {g.rows.map((r) => (
                      <div class="part-row" key={r.id}>
                        <span class="part-n num">{r.part}</span>
                        <span style={{ flex: "1 1 260px" }}>{courseTitle(r.envelope.course)} · 第 {r.part} 部分，共 {r.parts} 部分</span>
                        <span class="muted" style={{ fontSize: "13px" }}>{r.envelope.course.blocks.flatMap((b) => b.items.map((it) => it.name)).join("、")}</span>
                        <CourseChecks checks={(r.envelope.checks ?? []).filter(k => k.kind === "level")} />
                        {!r.envelope.follow ? missingFollow : r.envelope.follow.length > 0 && (
                          <span class="muted" style={{ flexBasis: "100%", fontSize: "13px" }}>照成品做：{r.envelope.follow.map((f: any) => (typeof f === "string" ? f : [f?.name, f?.reason].join(" · "))).filter(Boolean).join("、")}</span>
                        )}
                      </div>
                    ))}
                    <div class="part-row" style={{ flexDirection: "column", alignItems: "flex-start" }}>
                      {scheduled && <strong>{scheduled.date} · {scheduled.start}–{scheduled.end}</strong>}
                      <CourseChecks checks={(c.envelope.checks ?? []).filter(k => k.kind !== "level")} />
                      {c.envelope.notes.length > 0 && (
                        <div class="muted"><strong>注意事项：</strong>{c.envelope.notes.map((item: any) => (typeof item === "string" ? item : item?.name)).filter(Boolean).join("；")}</div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {data && data.invalidatedCourses.length > 0 && (
            <div class="stack" style={{ marginTop: "8px" }}>
              <h3 class="h3" id="history-invalidated" tabIndex={-1}>作废了的课（手机同步时会撤回）</h3>
              {data.invalidatedCourses.map((ic) => (
                <div class="banner warn" key={ic.id}>
                  <span>
                    第 {ic.segment} 段第 {ic.week} 周 · {ic.displayTitle || "待核对的课程"} —{" "}
                    {ic.invalidatedReason || "规则已变更"}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>}

        <div class="card">
          <div class="row-between">
            <h2 class="h2">本周个人计划单</h2>
            <button class="btn small" onClick={() => onNavigate("docs")}>查看历史计划和资料</button>
            {canManage && (
              <button class="btn small" onClick={handleGeneratePlan} disabled={busy || !canPlan}>
                重新生成
              </button>
            )}
          </div>
          {canManage && check && check.plan!=="checked" && <ScheduleStatus code={profile.code} check={check} open={openTask} teen={profile.age === "a13"}
            action="plan" hasOverview workout={data?.supportedForWorkout}/>}
          {verification?.error && <p class="notice warn">还未核实生成条件。<button class="btn small" onClick={reload}>重试检查计划单</button></p>}
          {docLoading ? <p role="status">正在读取本周计划单…</p> : mixedVersions ?
            <p class="notice warn" role="alert">资料与课表版本不一致。<button class="btn small" disabled={busy || loading} onClick={reload}>刷新后核对</button></p>
          : docsError ? <p class="notice warn" role="alert">
            计划单读取失败。{docsError} <button class="btn small" onClick={reload}>重新读取计划单</button>
          </p> : planDoc ? (
            <MarkdownView content={planDoc} />
          ) : (
            <>
              {dietNote && <p class="notice warn">当前饮食安排　{dietNote} 请勿继续使用旧单中的个人份量调整。</p>}
              <p class="muted">暂无适用的本周计划单。旧单可在历史资料中查看。{canManage && "如需新单，请核对排课条件后点「生成 / 更新本周计划单」。"}</p>
            </>
          )}
        </div>
      </div>

      </>}
      {/* 近期手机同步练习记录 */}
      {data && canManage && <>
      <div class="card">
        <h2 class="h2" id="history-sessions" tabIndex={-1}>近期练习记录（{data?.recentSessions.length ?? 0}）</h2>
        {!data?.recentSessions.length ? (
          <p class="muted">暂无练习记录。手机端完成跟练并同步后会自动显示在这里。</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table class="tbl">
              <thead>
                <tr>
                  <th>开始时间</th>
                  <th>课程</th>
                  <th>状态标记</th>
                </tr>
              </thead>
              <tbody>
                {data.recentSessions.map((s) => (
                  <tr key={s.id}>
                    <td>{s.started_at.replace("T", " ").slice(0, 16)}</td>
                    <td>{s.displayTitle || "待核对的课程"}
                      <details><summary>查看原资料</summary>课程标识 <code>{s.course_id}</code></details>
                    </td>
                    <td class="row">
                      {s.has_symptoms === 1 ? <span class="tag danger">记录了不适</span> : <span class="tag ok">无不适</span>}
                      {s.edited === 1 && <span class="tag warn">已调整，不作加量依据</span>}
                      {s.stale_course === 1 && <span class="tag warn">基于旧版课</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      </>}
    </div>
  );
}
