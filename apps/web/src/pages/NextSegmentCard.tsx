// 开下一段（阶段 9-0b，设计稿"养夏 · 培训期与开下一段设计"的"开下一段""其他情形"两张）：
// 段末、周期末评估之后照结论列出能怎么开；每一种都已经由服务端拼进档案跑过整档核对，被拒的照样列出来、写原因和下一步。
// 本人要答的"这一段第 1 周要不要培训期"必答；提交时服务端在档案锁里再算一遍，不信这里拼的。
import type { NextSegmentOption } from "@yangxia/course-core";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import { openingMatch, openingReceipt, undoMatch, type Opening, type UndoOpening } from "./segment-receipt.ts";
import { reviewDestination, type ReviewHandoff } from "./review-handoff.ts";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import type { NextSegmentResponse, OpenNextSegmentResponse, ProfileSummary, ScheduleResponse, TabId } from "../types.ts";

function addDay(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** 开始日期能选的几天（最早到最晚，最晚是明天，最多两三天）。 */
function datesIn(r: { earliest: string; latest: string }): string[] {
  const out: string[] = [];
  for (let d = r.earliest; d <= r.latest && out.length < 7; d = addDay(d, 1)) out.push(d);
  return out;
}
/** "今天""明天"照服务端的日子算（开始日期最晚是服务端的明天），不看这台电脑的钟。 */
function dayLabel(iso: string, today: string): string {
  const rel = iso === today ? "今天" : iso === addDay(today, 1) ? "明天" : `周${"日一二三四五六"[new Date(`${iso}T00:00:00Z`).getUTCDay()]}`;
  return `${iso.slice(5)} ${rel}`;
}

/** 判定原因：模板"培训期给谁"那一行的原话（几句用"；"连着）；旧档案的那一句不是原话，不加引号。开下一段不是建档，建档那一句不列。 */
function quotes(why: string): string {
  return why.startsWith("这一段开始时") ? why : why.split("；").filter((q) => !q.startsWith("建档时")).map((q) => `「${q}」`).join("");
}

const TRAINING_TEXT: Record<NextSegmentOption["training"], string> = {
  required: "第 1 周是培训期",
  choose: "第 1 周要不要培训期：问本人",
  none: "这一段没有培训期",
};

const icon = {
  clock: "M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM12 9v4l2.5 2M10 2h4",
  doc: "M5 4h11l3 3v13H5zM9 11h6M9 15h4",
  check: "M9 4h6v3H9zM7 5H5v15h14V5h-2M9 13l2 2 4-4",
  warn: "M12 3l9 16H3zM12 10v4M12 17v.01",
  term: "M4 17l6-6-6-6M12 19h8",
  stop: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8 8l8 8",
};

function StateCard({ tone, label, path, children, task }: { tone: "plain" | "warn" | "danger" | "info"; label: string; path: string; children: preact.ComponentChildren; task?: ScheduleTask }) {
  return (
    <section {...taskFocus(task, `section ns-state ${tone}`)} aria-live="polite">
      <div class="ns-state-head">
        <span class="ns-state-icon" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d={path}></path></svg>
        </span>
        <span class="ns-state-label">{label}</span>
      </div>
      {children}
    </section>
  );
}

export function NextSegmentCard({ onOpening, onSchedule, preventOpen, profile, refreshKey, onOpened, onGoAssess, onNavigate, onStatus, onArchiveWait, task }: {
  onArchiveWait?: (start?: string) => void;
  onOpening?: (value: boolean) => void;
  profile: ProfileSummary;
  onSchedule?: (handoff?: ReviewHandoff) => void;
  preventOpen?: boolean;
  task?: ScheduleTask;
  /** 复盘、评估存好以后加一，重新算。 */
  refreshKey: number;
  onOpened: () => void;
  onGoAssess: (kind: "段末" | "周期末" | "触发") => void;
  onNavigate?: (tab: TabId) => void;
  /** 一段练完、这张卡是这一页主要的事时告诉页面（页面把这一段最后一周的复盘收起来）。 */
  onStatus?: (status: NextSegmentResponse["status"] | "opened" | null) => void;
}) {
  const [data, setData] = useState<NextSegmentResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [checkedWeek, setCheckedWeek] = useState("");
  const [start, setStart] = useState<string>("");
  const [optionId, setOptionId] = useState<string>("");
  const [training, setTraining] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [done, setDone] = useState<{ sent: Opening; invalidated?: number }>();
  const [uncertain, setUncertain] = useState<Opening>();
  const [undoPending, setUndoPending] = useState<{ sent:UndoOpening; refused?:string }>();
  const [undoNote, setUndoNote] = useState("");
  const [handoff, setHandoff] = useState<ReviewHandoff>();
  const [checking, setChecking] = useState(false);
  const [reload, retry] = useState(0);
  const pending = useRef(0);
  const inFlight = useRef(false);
  useLayoutEffect(() => {
    onOpening?.(busy || !!uncertain || !!undoPending);
    return () => onOpening?.(false);
  }, [busy, !!uncertain, !!undoPending]);
  const [inspecting, setInspecting] = useState(false);
  const path = `/api/profiles/${profile.id}`;
  const read = (day?: string) => apiRequest<NextSegmentResponse>(path + "/next-segment" + (day ? "?start=" + day : ""),
    { grantId: profile.grantId, signal: AbortSignal.timeout(15000) });
  const deferEnd = data?.current?.pauseNeedsEnd === false && (data.status === "ready" || data.status === "wait" ||
    data.status === "needAssessment" && data.pendingAssessment?.kind === "段末");
  useEffect(() => { onStatus?.(done || data?.undoable ? "opened" : deferEnd ? null : data?.status ?? null); },
    [data?.status, !!done, !!data?.undoable, deferEnd]);

  const load = async (day?: string) => {
    const request = ++pending.current;
    setLoading(true);
    setLoadError(null);
    setCheckedWeek("");
    setTraining(null);
    try {
      let r = await read(day);
      if (pending.current !== request) return;
      // 跨日后原来选的日期可能已不在范围内，不能把按原日期算出的选项套到新日期。
      if (day && (!r.start || !datesIn(r.start).includes(day))) {
        day = undefined;
        r = await read();
      }
      if (pending.current !== request) return;
      setData(r);
      const valid = !!day && r.version === data?.version &&
        r.current?.templateHash === data?.current?.templateHash;
      setStart(day ?? r.start?.suggested ?? "");
      setOptionId(cur => valid && r.options.some(o => o.id === cur && o.entry.start === day && !o.rejected) ? cur : "");
    } catch (e) {
      if (pending.current !== request) return;
      setData(null);
      setLoadError(formatApiError(e));
    } finally {
      if (request === pending.current) setLoading(false);
    }
  };

  useEffect(() => {
    setInspecting(false);
    setDone(undefined);
    setHandoff(undefined);
    setUncertain(undefined);
    setUndoPending(undefined);
    setUndoNote("");
    inFlight.current = false;
    setBusy(false);
    setOptionId("");
    setError(null);
    void load();
    return () => { pending.current++; };
  }, [profile.id, refreshKey]);

  const opened = done || data?.undoable;
  const current = data?.current;
  const paused = !!current?.paused;
  const changed = !!data?.version && profile.version > data.version;
  useEffect(() => {
    onArchiveWait?.(current?.previousArchived ? "archived" : current?.archiveWait);
  }, [current?.archiveWait, current?.previousArchived]);
  const adult = profile.age === "a18" || profile.age === "a40";
  const pilot = !!onSchedule && !!opened && !!current && !paused && !changed && !undoPending &&
    /^(18-39|40-64)岁-(居家|纯徒手)版(（稳定期）)?$/.test(current.last.product);
  useEffect(() => {
    setHandoff(undefined);
    if (!pilot || !current || !data?.version) { setChecking(false); return; }
    const request = new AbortController();
    setChecking(true);
    apiRequest<ScheduleResponse>(path + "/schedule", {
      grantId: profile.grantId, signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
    }).then(s => {
      const { last } = current;
      if (!request.signal.aborted && s.templateHash === current.templateHash && s.currentSegment?.product === last.product)
        setHandoff(reviewDestination(s, profile.id, profile.code, data.version!, { segment:last.n, week:1, start:last.start }));
    }).catch(() => { /* 只给重读和人工核对入口，不能重发开段。 */ })
      .finally(() => { if (!request.signal.aborted) setChecking(false); });
    return () => request.abort();
  }, [pilot, current, reload]);

  const confirmOpening = async (sent: Opening, submitting: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true;
    const token = ++pending.current;
    setBusy(true);
    setError(null);
    setUndoNote("");
    let result: OpenNextSegmentResponse | undefined;
    try {
      if (submitting) {
        const { option: opt, before } = sent;
        try {
          result = await apiRequest<OpenNextSegmentResponse>(path + "/next-segment", {
            method: "POST", grantId: profile.grantId, signal: AbortSignal.timeout(30000),
            body: { expectedVersion: sent.version, expectedDate: before.today, templateHash: before.templateHash,
              optionId: opt.id, start: opt.entry.start,
              ...(profile.age === "a13" ? { outsideExamWeek: checkedWeek === profile.id + start } : {}),
              ...(opt.training === "choose" ? { trainingChoice: sent.training } : {}) },
          });
        } catch (e) {
          if (token !== pending.current) return;
          if (e instanceof ApiError && e.status < 500 && e.status !== 408) {
            setError(formatApiError(e));
            setOptionId("");
            inFlight.current = false;
            setBusy(false);
            if (e.status === 409) {
              setInspecting(true);
              onOpened();
            }
            void load();
            return;
          }
        }
      }
      if (token !== pending.current) return;
      const latest = await read();
      if (token !== pending.current) return;
      const status = openingMatch(sent, latest);
      if (status === "matched") {
        setData(latest);
        setDone({ sent, invalidated: openingReceipt(sent, result) ? result!.invalidatedCourses.length : undefined });
        setUncertain(undefined);
        onOpened();
      } else if (status === "unchanged" && !submitting) {
        setUncertain(undefined);
        setData(latest);
        setStart(latest.start?.suggested ?? "");
        setTraining(null);
        setCheckedWeek("");
        setOptionId("");
        setError("原段和版本没有变化，未见新段。请核对日期和选项，再决定是否办理。");
      } else {
        setUncertain(sent);
        setError(status === "different" ? "档案已有变化，无法确认是这次操作。请查看最新记录，不要重复开段。" :
          "还没查到新段。联网后请再核对一次，不要重复开段。");
      }
    } catch {
      if (token === pending.current) {
        setUncertain(sent);
        setError("未能读取最新档案。请联网核对开段结果，不要重复提交。");
      }
    } finally {
      if (token === pending.current) { inFlight.current = false; setBusy(false); }
    }
  };

  const submit = () => {
    if (!ready || busy || inFlight.current || !opt || !current || !data.version) return;
    void confirmOpening({ before: current, version: data.version, option: opt,
      training: opt.training === "required" || (opt.training === "choose" && training === true) }, true);
  };
  const undo = async (sent: UndoOpening, submitting: boolean) => {
    if (busy || inFlight.current || submitting && (preventOpen || changed || !data?.undoable)) return;
    inFlight.current = true;
    const token = ++pending.current;
    setBusy(true);
    if (submitting) setUndoPending({sent});
    setUndoNote("");
    setError(null);
    setDone(undefined);
    setHandoff(undefined);
    try {
      let refused = undoPending?.refused;
      if (submitting) {
        try {
          await apiRequest(path + "/next-segment/undo", { method: "POST", grantId:profile.grantId,
            signal:AbortSignal.timeout(30000), body: { expectedVersion: sent.version } });
        } catch (e) {
          if (token !== pending.current) return;
          if (e instanceof ApiError && e.status < 500 && e.status !== 408) {
            refused = e.code === "VERSION_CONFLICT" ? "档案另有更新，本次撤回未执行。" : formatApiError(e);
            setUndoPending({sent,refused});
          }
        }
      }
      if (token !== pending.current) return;
      const latest = await read();
      if (token !== pending.current) return;
      const status = undoMatch(sent, latest);
      if (!latest.current || status === "invalid") throw new Error();
      if (submitting && !refused && status === "unchanged") {
        setError("还没查到撤回结果。请再核对一次，先不要重复撤回或发课。");
        return;
      }
      const { last } = latest.current;
      const note = refused || (status === "matched" ? `已撤回第 ${sent.before.last.n} 段。`
        : status === "different" ? "档案另有更新，不能确认本次撤回。"
        : "未查到撤回记录。");
      setUndoNote(`${note}当前为第 ${last.n} 段第 ${last.week} 周，${last.start} 开始。`);
      setUndoPending(undefined);
      setInspecting(true);
      setData(latest);
      setStart(latest.start?.suggested ?? "");
      setOptionId("");
      setTraining(null);
      setCheckedWeek("");
      onOpened();
    } catch {
      if (token === pending.current) setError("暂时读不到当前段。请联网后核对撤回结果，先不要重复撤回或发课。");
    } finally {
      if (token === pending.current) { inFlight.current = false; setBusy(false); }
    }
  };

  if (undoPending) return <section class="section stack ns-uncertain" role="status">
    <h2>核对第 {undoPending.sent.before.last.n} 段的撤回结果</h2>
    <div>{profile.code} · {undoPending.sent.before.last.product} · 原定 {undoPending.sent.before.last.start} 开始</div>
    {busy ? "正在核对当前段…" : <>
      <div role="alert">{error}</div>
      <div><button type="button" class="btn primary" onClick={() => void undo(undoPending.sent, false)}>核对撤回结果</button></div>
    </>}
  </section>;
  const undoStatus = undoNote && !changed ? <div class="notice plain" role="status">{undoNote}</div> : null;
  if (loadError) return <div {...taskFocus(task, "notice plain")}>开下一段：{loadError}
    <button type="button" class="btn" onClick={() => void load()}>重新读取下一段</button></div>;
  if (uncertain) return <section class="section stack ns-uncertain" role="status">
    <h2>先核对第 {uncertain.option.entry.n} 段是否开好</h2>
    <div>{profile.code} · {uncertain.option.entry.product} · {uncertain.option.entry.start} 开始</div>
    <div>{error}</div>
    <div class="row">
      <button type="button" class="btn primary" disabled={busy} onClick={() => void confirmOpening(uncertain, false)}>核对保存结果</button>
      <button type="button" class="btn" disabled={busy} onClick={() => {
        setUncertain(undefined); setInspecting(true); setError(null); setOptionId(""); void load(); onOpened();
      }}>查看当前段，不重新提交</button>
    </div>
  </section>;
  if (!data) return null;
  const seg = data.segment;
  const next = seg !== null ? seg + 1 : null;
  const endKind = data.basis?.kind ?? "段末";

  if (changed) return <div class="notice warn">档案有更新，请核对当前段。
    <button class="btn" type="button" disabled={busy || loading}
      onClick={() => { setDone(undefined); setUndoNote(""); setInspecting(true); void load(); }}>重新读取下一段</button></div>;
  const u = data.undoable;
  if (current?.undoBlocked) return <section class="section stack" role="status">
    {undoStatus}
    <strong>当前为第 {current.last.n} 段第 {current.last.week} 周，{current.last.start} 开始。</strong>
    <div>{current.undoBlocked}</div>
    {onNavigate && <div><button type="button" class="btn" onClick={() => onNavigate("schedule")}>去排课中心核对</button></div>}
  </section>;
  const view = done && current
    ? { ...current.last, productChange:done.sent.option.productChange, invalidated:done.invalidated, canUndo:!!u }
    : u ? { n:u.segment, ...u, productChange:null, invalidated:undefined, canUndo:true } : null;
  if (view) {
    const o = { entry: { n: view.n, product: view.product, phase: view.phase, type: view.type }, productChange: view.productChange };
    const canUndo = view.canUndo && !!current && current.profileId === profile.id && !!data.version && view.start > current.today;
    return (
      <section class="section ns-done" aria-live="polite">
        {undoStatus}
        <div class="row" style={{ gap: "14px", flexWrap: "nowrap" }}>
          <span class="ns-done-icon" aria-hidden="true">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5 9-10"></path></svg>
          </span>
          <div>
            <h2 style={{ margin: 0, fontSize: "22px", fontWeight: 900 }}>{undoNote ? `当前第 ${o.entry.n} 段` : `第 ${o.entry.n} 段开好了`}</h2>
            <div class="muted" style={{ fontSize: "15px" }}>{o.entry.product} · {o.entry.phase === "稳定" ? "稳定期" : `起始期${o.entry.type}段`}第 1 周，{view.start.slice(5)} 开始</div>
          </div>
        </div>
        <div class="row">
          {o.productChange && <span class="quote">换成「{o.productChange}」</span>}
          <span class="quote">{view.training ? "第 1 周是培训期" : "第 1 周不做培训期"}</span>
          {adult && current && view.phase === "稳定" && <span class="quote">本周期目标 · {current.last.goal}</span>}
          {done && data.basis && <span class="quote">依据：{data.basis.date.slice(5)} {data.basis.kind}评估（{data.basis.result}）</span>}
        </div>
        <span>{paused ? "训练计划仍暂停。恢复后需重新发布安排。" :
          handoff?.draft ? "有草稿待核对。保存草稿不会替换已发布安排。" : handoff?.published ? "请到手机「今天」刷新，核对已发布的课。" :
          pilot && !handoff && !checking ? "下一段已开，课表暂未核实。无需再次开段。" : "开段没有发布新课。请到排课中心核对日期和时段。"}</span>
        {view.invalidated !== undefined && view.invalidated > 0 && (
          <div class="muted">上一段有课程已作废，原练习记录保留。</div>
        )}
        {error && <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>{error}</div>}
        <div class="row">
          {(onSchedule || onNavigate) && <button type="button" class="btn primary big" disabled={busy || checking}
            onClick={() => onSchedule ? onSchedule(pilot ? handoff : undefined) : onNavigate?.("schedule")}>
            {paused ? "去排课中心核对恢复条件" : checking ? "正在核对课表…" :
              pilot && !handoff ? "去排课中心核对安排" : handoff?.draft ? "核对 " + handoff.draft + " 的草稿" :
              handoff?.published ? "查看 " + handoff.published + " 已发布安排" : "去排课中心发第 1 周的课"}
          </button>}
          {pilot && !handoff && !checking && <button type="button" class="btn" onClick={() => retry(x=>x+1)}>重新读取课表</button>}
          {canUndo && current && data.version && <button type="button" class="btn big" disabled={busy || preventOpen}
            onClick={() => void undo({before:current, version:data.version!, previous:done?.sent.before.last}, true)}>撤回这次开段</button>}
        </div>
        <div class="muted">{canUndo ? "撤回只在开始日期之前、这一段还没发课时可以。" : "已到开始日或发过课后不能在网页上撤回。"}</div>
      </section>
    );
  }

  if (deferEnd) return undoStatus;
  if (data.options.some(o => o.id === "switch-product")) {
    return <div {...taskFocus(task, "notice plain")}>要换成品，请展开“换场地或年龄段”，按新成品核对告知、评估和开段条件。</div>;
  }
  switch (data.status) {
    case "notFinished":
    case "needReview":
      return (inspecting || error) && current ? <div class="notice plain" role="status">
        {error && <div>{error}</div>}
        {undoNote || `当前是第 ${current.last.n} 段第 ${current.last.week} 周，${current.last.start} 开始，${current.last.product}。未重复提交。`}
        <div>{paused ? "请先核对恢复条件。" : "请到排课中心查看最新安排和待办。"}</div>
        {onNavigate && <button class="btn" type="button" onClick={()=>onNavigate("schedule")}>去排课中心核对</button>}
      </div> : null;
    case "needAssessment":
      return (
        <StateCard task={task} tone="warn" label="先做评估" path={icon.check}>
          {undoStatus}
          <div class="ns-state-msg">{data.message}</div>
          <div><button type="button" class="btn primary" onClick={() => onGoAssess(data.message.includes("触发") ? "触发" : data.message.includes("周期末") ? "周期末" : "段末")}>去做{data.message.includes("触发") ? "触发" : data.message.includes("周期末") ? "周期末" : "段末"}评估</button></div>
        </StateCard>
      );
    case "wait":
      return (
        <StateCard task={task} tone="plain" label="等几天" path={icon.clock}>
          {undoStatus}
          <div class="ns-state-msg">{data.waitUntil ? addDay(data.waitUntil, -1) + " 可回来核对，最早 " + data.waitUntil + " 开始。" : data.message}</div>
          <div class="muted">按实际记录核对本周复盘和{endKind}评估。到时请在「评估与复盘」查看下一段选项。</div>
          <button class="btn small" type="button" disabled={loading || busy} onClick={()=>void load()}>重新核对可选日期</button>
        </StateCard>
      );
    case "doctor":
      return (
        <StateCard task={task} tone="danger" label="先看医生" path={icon.warn}>
          {undoStatus}
          {data.basis && (
            <div class="row" style={{ gap: "10px" }}>
              <span class="verdict danger">{data.basis.result}</span>
              {data.basis.quotes.map((q) => <span key={q} class="quote">「{q}」</span>)}
            </div>
          )}
          <div class="ns-state-msg" style={{ fontWeight: 400, fontSize: "16px" }}>{data.message}</div>
        </StateCard>
      );
    case "unsupported":
      return (
        <StateCard task={task} tone="info" label="网页上开不了 · 请用助手或命令行" path={icon.term}>
          {undoStatus}
          <div class="ns-state-msg">{data.message}</div>
          {onNavigate && <div><button type="button" class="btn" onClick={() => onNavigate("agent")}>打开助手</button></div>}
        </StateCard>
      );
    case "blocked":
      if (data.blocked?.issues.some(i => i.code === "CONCLUSION_MISMATCH" && i.path.includes("段末")) &&
          data.blocked.issues.every(i => i.path.includes("复盘") || i.path.includes("段末"))) {
        return <StateCard task={task} tone="warn" label="先核对原周和段末结论" path={icon.warn}>
          {undoStatus}
          <div>请在「周复盘与个人进度」查看原周记录。核对前暂不开下一段，不用重复填写评估。</div>
        </StateCard>;
      }
      return (
        <StateCard task={task} tone="danger" label="档案现在有错" path={icon.stop}>
          {undoStatus}
          <div class="ns-state-msg">{data.message}</div>
          {data.blocked && (
            <ul class="ns-issues">
              {data.blocked.issues.map((i, k) => <li key={k}><span class="num muted">{i.path}</span><br />{i.message}</li>)}
            </ul>
          )}
        </StateCard>
      );
  }

  // ready
  const opt = data.options.find((o) => o.id === optionId && o.entry.start === start) ?? null;
  const dates = data.start ? datesIn(data.start) : [];
  const today = data.start ? addDay(data.start.latest, -1) : "";
  const ready = !preventOpen && !loading && !!current && current.profileId === profile.id && current.last.n === seg &&
    !!data.version && !!opt && !opt.rejected && opt.entry.start === start && dates.includes(start) && (profile.age !== "a13" || checkedWeek === profile.id + start) && (opt.training !== "choose" || training !== null);
  const label = !opt ? "先选一种开法" : opt.training === "choose" && training === null ? "先答培训期那一问" : `照规则核对后开第 ${next} 段`;

  return (
    <section class="section ns-card" aria-labelledby="ns-title">
      {undoStatus}
      <div class="row-between">
        <h2 id="ns-title" style={{ margin: 0, fontSize: "19px" }}>第 {seg} 段练完了，开第 {next} 段</h2>
        {data.basis && <span class="muted" style={{ fontSize: "13px" }}>{data.basis.date.slice(5)} · {data.basis.kind}评估</span>}
      </div>
      {data.basis && (
        <div class="stack" style={{ gap: "6px" }}>
          <div class="row" style={{ gap: "14px" }}>
            <span class="verdict">{data.basis.result === "添装备" ? "可选器材" : data.basis.result}</span>
            {data.basis.result === "添装备" && <span>无需为开段购买器材。按下方可选安排继续。</span>}
          </div>
          <div class="row">
            <span class="muted">成品依据{data.basis.result === "添装备" && " · 原文「添装备」"}</span>
            {data.basis.adjustment ? <span>{data.basis.adjustment}</span> :
              data.basis.quotes.map((q) => <span key={q} class="quote">「{q}」</span>)}
          </div>
        </div>
      )}

      {/* 日期在选项之前，重算后培训问项的展开和收起不会把日期挤出视口。 */}
      {dates.length > 0 && (
        <div class="stack" style={{ gap: "8px" }}>
          <h3 class="h3">开始日期</h3>
          <div class="pills" role="group" aria-label="开始日期" aria-busy={loading}>
            {dates.map((d) => <button key={d} type="button" class="pill" aria-pressed={start === d} disabled={busy || loading} onClick={() => void load(d)}>{dayLabel(d, today)}</button>)}
          </div>
          <div class="muted">
            最早 {data.start!.earliest.slice(5)}（这一周满 7 天、评估做完），最晚明天。
            {start > today ? "明天开始的，发课之前还能撤回。" : "今天开始的，开了就不能在网页上撤回。"}
          </div>
        </div>
      )}

      <div class="stack" style={{ gap: "10px" }}>
        <h3 class="h3">开法 <span class="muted" style={{ fontWeight: 400 }}>请选择一种可用安排</span></h3>
        <div {...taskFocus(task, "ns-opts")} role="group" aria-label="开法">
          {data.options.map((o) => (
            <button key={o.id} type="button" class="ns-opt" aria-pressed={optionId === o.id} disabled={busy || loading || !!o.rejected}
              onClick={() => { setOptionId(o.id); setTraining(null); }}>
              <span class="head"><span class="radio" aria-hidden="true"></span><span class="t">{o.label}</span></span>
              {adult && o.entry.phase === "稳定" && <span class="s">本周期目标 · {o.entry.goal ?? "保持"}</span>}
              {o.rejected ? (
                <>
                  <span class="s">不能选 · 核对没过</span>
                  {o.rejected.issues.map((i, k) => <span key={k} class="ns-issue">{i.message}</span>)}
                  <span class="ns-next">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style={{ flex: "none", marginTop: "4px" }} aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"></path></svg>
                    <span>{o.rejected.next}</span>
                  </span>
                </>
              ) : (
                <>
                  <span class="s">{o.productChange ? `换成 ${o.productChange}` : `还是 ${o.entry.product}`}：{o.entry.phase === "稳定" ? "稳定期，从第 1 周开始" : `起始期第 ${o.entry.n} 段${o.entry.type}段，从第 1 周开始`}</span>
                  <span class="s"><span class={`chip ${o.training}`}>{TRAINING_TEXT[o.training]}</span></span>
                </>
              )}
            </button>
          ))}
        </div>
      </div>

      {opt && opt.training === "choose" && (
        <div class="ask-box">
          <div class="stack" style={{ gap: "4px" }}>
            <div class="row"><h3>这一段第 1 周要不要培训期？</h3><span class="chip must">必答</span></div>
            <div class="why">问过本人再选，不替本人答。照成品"培训期给谁"：{quotes(opt.trainingWhy)}</div>
          </div>
          {opt.tell.filter((t) => t.startsWith("这一段第 1 周要不要培训期")).map((t) => (
            <div key={t} class="what">{t.replace(/^这一段第 1 周要不要培训期，要本人答（[^）]*）。/, "")}</div>
          ))}
          <div class="choice2" role="group" aria-label="这一段第 1 周要不要培训期">
            <button type="button" class="choice" disabled={busy || loading} aria-pressed={training === true} onClick={() => setTraining(true)}>
              <span class="t">要培训期</span><span class="s">开头呼吸练习、全程领呼、动作前讲解，第 1 个训练周结束时做掌握评估</span>
            </button>
            <button type="button" class="choice" disabled={busy || loading} aria-pressed={training === false} onClick={() => setTraining(false)}>
              <span class="t">不要</span><span class="s">照第 1 周的处方直接练，不讲解、不做掌握评估</span>
            </button>
          </div>
        </div>
      )}
      {opt && opt.training !== "choose" && (
        <div class={`notice ${opt.training === "required" ? "ok" : "plain"}`}>
          <div>{opt.training === "required" ? opt.tell.find((t) => t.startsWith("第 1 周是培训期")) ?? "第 1 周是培训期。" : "这一段没有培训期。"}</div>
          <div>{opt.training === "required" ? "不用问，" : ""}照成品"培训期给谁"：{quotes(opt.trainingWhy)}</div>
        </div>
      )}

      {profile.age === "a13" && start && <label class="row">
        <input type="checkbox" disabled={busy || loading} checked={checkedWeek === profile.id + start}
          onChange={e => setCheckedWeek(e.currentTarget.checked ? profile.id + start : "")} />
        已与本人核对，所选开始日期避开考试周
      </label>}

      {opt && (opt.tell.some((t) => !t.startsWith("这一段第 1 周要不要培训期") && !t.startsWith("第 1 周是培训期")) || opt.warnings.length > 0) && (
        <div class="stack" style={{ gap: "8px" }}>
          <h3 class="h3">开段前请核对</h3>
          <ul class="tell-list">
            {opt.tell.filter((t) => !t.startsWith("这一段第 1 周要不要培训期") && !t.startsWith("第 1 周是培训期")).map((t) => <li key={t}>{t}</li>)}
            {opt.warnings.map((w, k) => <li key={`w${k}`}>{w.message}</li>)}
          </ul>
        </div>
      )}

      {error && <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>{error}</div>}
      {preventOpen && <div class="notice warn">原周复盘或评估还有填写未保存或结果待核对。请先回到对应页面处理，再开下一段。</div>}
      {!current && <div class="notice warn">暂时无法核对原周。请刷新网页并核对服务版本。</div>}
      <div class="row ns-submit">
        <button type="button" class="btn primary big" disabled={busy || !ready} onClick={() => void submit()}>{busy || loading ? "正在核对…" : label}</button>
        <span class="muted" style={{ flex: "1 1 280px" }}>开段前会重新核对。上一段未练的课程可能作废，已练记录保留。开段后还需另行排课和发布。</span>
      </div>
    </section>
  );
}
