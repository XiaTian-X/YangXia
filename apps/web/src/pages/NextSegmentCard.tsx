// 开下一段（阶段 9-0b，设计稿"养夏 · 培训期与开下一段设计"的"开下一段""其他情形"两张）：
// 段末、周期末评估之后照结论列出能怎么开；每一种都已经由服务端拼进档案跑过整档核对，被拒的照样列出来、写原因和下一步。
// 本人要答的"这一段第 1 周要不要培训期"必答；提交时服务端在档案锁里再算一遍，不信这里拼的。
import type { NextSegmentOption } from "@yangxia/course-core";
import { useEffect, useRef, useState } from "preact/hooks";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import { apiRequest, formatApiError } from "../lib/api.ts";
import type { NextSegmentResponse, OpenNextSegmentResponse, ProfileSummary, TabId } from "../types.ts";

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

export function NextSegmentCard({ profile, refreshKey, onOpened, onGoAssess, onNavigate, onStatus, task }: {
  profile: ProfileSummary;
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
  const [done, setDone] = useState<{ opened: OpenNextSegmentResponse; start: string; training: boolean; today: string } | null>(null);
  useEffect(() => { onStatus?.(done || data?.undoable ? "opened" : data?.status ?? null); }, [data?.status, !!done, !!data?.undoable]);

  const pending = useRef(0);
  const load = async (day?: string) => {
    const request = ++pending.current;
    try {
      const r = await apiRequest<NextSegmentResponse>(`/api/profiles/${profile.id}/next-segment${day ? `?start=${day}` : ""}`);
      if (pending.current !== request) return;
      setData(r);
      setLoadError(null);
      if (!day) setStart(r.start?.suggested ?? "");
      // 重算以后选过的那一种不在了、或者被拒了：清掉
      setOptionId((cur) => (r.options.some((o) => o.id === cur && !o.rejected) ? cur : ""));
    } catch (e) {
      if (pending.current !== request) return;
      setData(null);
      setLoadError(formatApiError(e));
    }
  };

  useEffect(() => {
    setDone(null);
    setOptionId("");
    setTraining(null);
    setError(null);
    void load();
    return () => { pending.current++; };
  }, [profile.id, refreshKey]);

  const pickDate = (d: string) => {
    setCheckedWeek("");
    setStart(d);
    void load(d);
  };

  const submit = async () => {
    const opt = data?.options.find((o) => o.id === optionId);
    if (!data || !opt || !start) return;
    setBusy(true);
    setError(null);
    try {
      const opened = await apiRequest<OpenNextSegmentResponse>(`/api/profiles/${profile.id}/next-segment`, {
        method: "POST",
        body: { expectedVersion: data.version ?? undefined, optionId: opt.id, start, ...(profile.age === "a13" ? { outsideExamWeek: checkedWeek === profile.id + start } : {}), ...(opt.training === "choose" ? { trainingChoice: training === true } : {}) },
      });
      const tr = opt.training === "required" || (opt.training === "choose" && training === true);
      setDone({ opened, start, training: tr, today: addDay(data.start!.latest, -1) });
      onOpened();
    } catch (e) {
      setError(formatApiError(e));
      void load(start);
    } finally {
      setBusy(false);
    }
  };

  const undo = async () => {
    const version = done ? done.opened.version : data?.undoable ? data.version : null;
    if (version === null || version === undefined) return;
    setBusy(true);
    setError(null);
    try {
      await apiRequest(`/api/profiles/${profile.id}/next-segment/undo`, { method: "POST", body: { expectedVersion: version } });
      setDone(null);
      setOptionId("");
      setTraining(null);
      onOpened();
      await load();
    } catch (e) {
      setError(formatApiError(e));
    } finally {
      setBusy(false);
    }
  };

  if (loadError) return <div {...taskFocus(task, "notice plain")}>开下一段：{loadError}</div>;
  if (!data) return null;
  const seg = data.segment;
  const next = seg !== null ? seg + 1 : null;
  const endKind = data.basis?.kind ?? "段末";

  // 开好了：刚开的这一次，或者刷新、切页回来服务端说还能撤回的（开始日期没到、没发过课）
  const u = data.undoable;
  const view = done
    ? { n: done.opened.option.entry.n, product: done.opened.option.entry.product, phase: done.opened.option.entry.phase, type: done.opened.option.entry.type,
        start: done.start, training: done.training, productChange: done.opened.option.productChange, invalidated: done.opened.invalidatedCourses.length, canUndo: done.start > done.today }
    : u ? { n: u.segment, product: u.product, phase: u.phase, type: u.type, start: u.start, training: u.training, productChange: null, invalidated: 0, canUndo: true } : null;
  if (view) {
    const o = { entry: { n: view.n, product: view.product, phase: view.phase, type: view.type }, productChange: view.productChange };
    const canUndo = view.canUndo;
    return (
      <section class="section ns-done" aria-live="polite">
        <div class="row" style={{ gap: "14px", flexWrap: "nowrap" }}>
          <span class="ns-done-icon" aria-hidden="true">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5 9-10"></path></svg>
          </span>
          <div>
            <h2 style={{ margin: 0, fontSize: "22px", fontWeight: 900 }}>第 {o.entry.n} 段开好了</h2>
            <div class="muted" style={{ fontSize: "15px" }}>{o.entry.product} · {o.entry.phase === "稳定" ? "稳定期" : `起始期${o.entry.type}段`}第 1 周，{view.start.slice(5)} 开始</div>
          </div>
        </div>
        <div class="row">
          {o.productChange && <span class="quote">换成「{o.productChange}」</span>}
          <span class="quote">{view.training ? "第 1 周是培训期" : "第 1 周不做培训期"}</span>
          {done && data.basis && <span class="quote">依据：{data.basis.date.slice(5)} {data.basis.kind}评估（{data.basis.result}）</span>}
        </div>
        {view.invalidated > 0 && (
          <div class="muted">上一段还没练的 {view.invalidated} 节课已经作废</div>
        )}
        {error && <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>{error}</div>}
        <div class="row">
          {onNavigate && <button type="button" class="btn primary big" onClick={() => onNavigate("schedule")}>去排课中心发第 1 周的课</button>}
          {canUndo && <button type="button" class="btn big" disabled={busy} onClick={() => void undo()}>撤回这次开段</button>}
        </div>
        <div class="muted">{canUndo ? "撤回只在开始日期之前、这一段还没发课时可以。" : "今天开始的段不能在网页上撤回；要改请用助手或命令行。"}</div>
      </section>
    );
  }

  if (data.options.some(o => o.id === "switch-product")) {
    return <div {...taskFocus(task, "notice plain")}>要换成品，请展开“换场地或年龄段”，按新成品核对告知、评估和开段条件。</div>;
  }
  switch (data.status) {
    case "notFinished":
    case "needReview":
      return null;
    case "needAssessment":
      return (
        <StateCard task={task} tone="warn" label="先做评估" path={icon.check}>
          <div class="ns-state-msg">{data.message}</div>
          <div><button type="button" class="btn primary" onClick={() => onGoAssess(data.message.includes("触发") ? "触发" : data.message.includes("周期末") ? "周期末" : "段末")}>去做{data.message.includes("触发") ? "触发" : data.message.includes("周期末") ? "周期末" : "段末"}评估</button></div>
        </StateCard>
      );
    case "wait":
      return (
        <StateCard task={task} tone="plain" label="等几天" path={icon.clock}>
          <div class="ns-state-msg">{data.message}</div>
          <div class="muted">这一周的复盘、{endKind}评估可以提前做；开段要等这一周满 7 天</div>
        </StateCard>
      );
    case "doctor":
      return (
        <StateCard task={task} tone="danger" label="先看医生" path={icon.warn}>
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
          <div class="ns-state-msg">{data.message}</div>
          {onNavigate && <div><button type="button" class="btn" onClick={() => onNavigate("agent")}>打开助手</button></div>}
        </StateCard>
      );
    case "blocked":
      return (
        <StateCard task={task} tone="danger" label="档案现在有错" path={icon.stop}>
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
  const opt = data.options.find((o) => o.id === optionId) ?? null;
  const dates = data.start ? datesIn(data.start) : [];
  const today = data.start ? addDay(data.start.latest, -1) : "";
  const ready = !!opt && !!start && (profile.age !== "a13" || checkedWeek === profile.id + start) && (opt.training !== "choose" || training !== null);
  const label = !opt ? "先选一种开法" : opt.training === "choose" && training === null ? "先答培训期那一问" : `照规则核对后开第 ${next} 段`;

  return (
    <section class="section ns-card" aria-labelledby="ns-title">
      <div class="row-between">
        <h2 id="ns-title" style={{ margin: 0, fontSize: "19px" }}>第 {seg} 段练完了，开第 {next} 段</h2>
        {data.basis && <span class="muted" style={{ fontSize: "13px" }}>{data.basis.date.slice(5)} · {data.basis.kind}评估</span>}
      </div>
      {data.basis && (
        <div class="stack" style={{ gap: "6px" }}>
          <div class="row" style={{ gap: "14px" }}>
            <span class="verdict">{data.basis.result}</span>
            {data.basis.quotes.map((q) => <span key={q} class="quote">「{q}」</span>)}
          </div>
          <div class="muted">引号里是成品的原话；结论由服务端照规则重算</div>
        </div>
      )}

      <div class="stack" style={{ gap: "10px" }}>
        <h3 class="h3">开法 <span class="muted" style={{ fontWeight: 400 }}>选一种；每一种都已经拼进档案照规则核对过</span></h3>
        <div {...taskFocus(task, "ns-opts")} role="group" aria-label="开法">
          {data.options.map((o) => (
            <button key={o.id} type="button" class="ns-opt" aria-pressed={optionId === o.id} disabled={!!o.rejected}
              onClick={() => { setOptionId(o.id); setTraining(null); }}>
              <span class="head"><span class="radio" aria-hidden="true"></span><span class="t">{o.label}</span></span>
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
            <button type="button" class="choice" aria-pressed={training === true} onClick={() => setTraining(true)}>
              <span class="t">要培训期</span><span class="s">开头呼吸练习、动作前讲解，周末做掌握评估</span>
            </button>
            <button type="button" class="choice" aria-pressed={training === false} onClick={() => setTraining(false)}>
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
        <input type="checkbox" checked={checkedWeek === profile.id + start}
          onChange={e => setCheckedWeek(e.currentTarget.checked ? profile.id + start : "")} />
        已与本人核对，所选开始日期避开考试周
      </label>}
      {dates.length > 0 && (
        <div class="stack" style={{ gap: "8px" }}>
          <h3 class="h3">开始日期</h3>
          <div class="pills" role="group" aria-label="开始日期">
            {dates.map((d) => <button key={d} type="button" class="pill" aria-pressed={start === d} onClick={() => pickDate(d)}>{dayLabel(d, today)}</button>)}
          </div>
          <div class="muted">
            最早 {data.start!.earliest.slice(5)}（这一周满 7 天、评估做完），最晚明天。
            {start > today ? "明天开始的，发课之前还能撤回。" : "今天开始的，开了就不能在网页上撤回。"}
          </div>
        </div>
      )}

      {opt && (opt.tell.some((t) => !t.startsWith("这一段第 1 周要不要培训期") && !t.startsWith("第 1 周是培训期")) || opt.warnings.length > 0) && (
        <div class="stack" style={{ gap: "8px" }}>
          <h3 class="h3">要照实告诉本人的话</h3>
          <ul class="tell-list">
            {opt.tell.filter((t) => !t.startsWith("这一段第 1 周要不要培训期") && !t.startsWith("第 1 周是培训期")).map((t) => <li key={t}>{t}</li>)}
            {opt.warnings.map((w, k) => <li key={`w${k}`}>{w.message}</li>)}
          </ul>
        </div>
      )}

      {error && <div class="banner danger" role="alert" style={{ whiteSpace: "pre-wrap" }}>{error}</div>}
      <div class="row ns-submit">
        <button type="button" class="btn primary big" disabled={busy || !ready} onClick={() => void submit()}>{busy ? "正在核对…" : label}</button>
        <span class="muted" style={{ flex: "1 1 280px" }}>提交时服务端在档案锁里再照规则算一遍：档案刚被改过、选项已经不在了，会被拒并说明原因</span>
      </div>
    </section>
  );
}
