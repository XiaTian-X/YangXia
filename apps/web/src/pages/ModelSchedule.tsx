// 只在已有本地预览上比较。所有选择留在本次编辑，不能由模型保存或发布。
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { apiRequest, ApiError } from "../lib/api.ts";
import type { CalendarEntry, ScheduleResponse } from "../types.ts";
import { plannedLesson } from "./week-planning.ts";

type Props = {
  data: ScheduleResponse;
  entries: CalendarEntry[];
  holds?: { date: string; start: string; end: string }[];
  disabled: boolean;
  apply: (entries: CalendarEntry[]) => void;
};
type Preview = {
  requestId: string;
  instruction: string;
  channel: { provider: string; region: string; label?: string };
  summary: { 偏好: string[]; 候选: { 编号: string; 匹配: string[]; 改动天数: number }[] };
};
type Recommendation = { same: boolean; reason: string; entries: CalendarEntry[] };
const timed = (controller: AbortController) => AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);

export function ModelSchedule(props: Props) {
  const { data, entries, disabled, holds } = props;
  const cal = data.calendar;
  const [available, setAvailable] = useState("");
  const path = "/api/profiles/" + data.profileId + "/schedule/model";
  const context = JSON.stringify([path, data.version, data.date, data.templateHash]);
  const eligible = cal?.pilot && !cal.paused && !cal.entryRequired && !data.hasConflict && entries.length > 0 &&
    entries.every(e => cal.weekStart && cal.weekEnd && e.date >= cal.weekStart && e.date <= cal.weekEnd &&
      !cal.locked.includes(e.date) && (e.kind === "empty" || e.start && e.end && e.start < e.end));
  useEffect(() => {
    if (!eligible) return;
    const request = new AbortController();
    const signal = timed(request);
    apiRequest<{ available: boolean }>(path, { signal }).then(res => {
      if (!signal.aborted) setAvailable(res.available ? context : "");
    }).catch(() => {});
    return () => request.abort();
  }, [context, eligible]);
  if (!eligible || available !== context || disabled) return null;
  // 调整日期、时段、保留项或更换档案时，旧响应既不能覆盖编辑，也不能沿用同意。
  const revision = JSON.stringify([context, entries, holds, cal.published, cal.drafts, cal.clearedDates]);
  return <Compare key={revision} {...props} path={path}/>;
}

function Compare({ data, entries, holds = [], apply, path }: Props & { path: string }) {
  const cal = data.calendar!;
  const [swap, setSwap] = useState<string[]>([]);
  const [home, setHome] = useState(false);
  const [variety, setVariety] = useState(false);
  const [date, setDate] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [pending, setPending] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [result, setResult] = useState<Recommendation>();
  const [notice, setNotice] = useState("");
  const active = useRef<AbortController>();
  const requestId = useRef<string>();
  function stop() {
    active.current?.abort();
    const id = requestId.current;
    requestId.current = undefined;
    if (id) void apiRequest(path + "/cancel", {
      method: "POST", body: { requestId: id }, signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  }
  useLayoutEffect(() => stop, []);
  function reset(message = "") {
    stop();
    setPending(false);
    setResult(undefined);
    setPreview(undefined);
    setNotice(message);
  }

  const fixed = new Set([...cal.published, ...cal.drafts].map(e => e.date).concat(cal.clearedDates ?? []));
  const free = entries.filter(e => !fixed.has(e.date));
  const rests = free.filter(e => e.kind === "recovery" && e.relaxId !== "lunch" &&
    entries.filter(row => row.date === e.date).length === 1);
  const allowSwap = new Set(rests.map(e => e.relaxId)).size > 1;
  const mains = free.filter(e => e.kind === "formal");
  if (!allowSwap && !mains.length) return null;

  const main = mains.find(e => e.date === date);
  const valid = (!swap.length || swap.length === 2 && (home || variety)) && (!!date || swap.length === 2) &&
    (!date || main?.end && start && end && start < end && end < main.end);
  const activity = (id?: string) => cal.recoveryOptions.find(r => r.id === id)?.label ?? "独立活动";
  const label = (row: CalendarEntry) => (row.kind === "formal" ? plannedLesson(data, row).text : activity(row.relaxId)) +
    " " + row.start + "–" + row.end;
  const fallback = "本次未采用模型结果，已保留规则方案。";
  const localOnly = "本次未请求模型，已保留规则方案。";
  async function compare(authorize?: Preview) {
    if (!valid || active.current && !active.current.signal.aborted) return;
    const controller = new AbortController();
    active.current = controller;
    const signal = timed(controller);
    setPending(true);
    setNotice("");
    try {
      const preferences = [
        ...(swap.length && home ? ["周日少外出"] : []),
        ...(swap.length && variety ? ["活动换着来"] : []),
        ...(date ? ["主课早点结束"] : []),
      ];
      if (!authorize) {
        const res = await apiRequest<Preview | { ruleOnly: true }>(path + "/prepare", {
          method: "POST", signal, body: {
            expectedVersion: data.version, date: data.date, templateHash: data.templateHash,
            entries, holds, preferences, swap: swap.length ? swap : undefined,
            alternate: date ? { date, start, end } : undefined,
          },
        });
        signal.throwIfAborted();
        if ("ruleOnly" in res) setNotice(localOnly);
        else {
          requestId.current = res.requestId;
          setPreview(res);
        }
      } else {
        const res = await apiRequest<Recommendation | { ruleOnly: true }>(path + "/rank", {
          method: "POST", signal, body: { requestId: authorize.requestId, confirmOnce: true },
        });
        signal.throwIfAborted();
        requestId.current = undefined;
        setPreview(undefined);
        if ("ruleOnly" in res) setNotice(fallback);
        else setResult(res);
      }
    } catch (e) {
      // 手动退出沿用本人选择，连接超时则撤销本轮授权并明确回到原方案。
      if (controller.signal.aborted) return;
      reset(e instanceof ApiError && e.status === 422 && e.code === "CALENDAR_BLOCKED" ? e.message :
        e instanceof ApiError && e.status === 422 ? "请先核对预览里的时段和活动。" :
        e instanceof ApiError && [401,403,409].includes(e.status) ? "身份、安排或授权有变化，请刷新后再核对。" :
        authorize ? "未能核实比较结果，内容可能已发送。已保留规则方案。" : "候选核对未完成。" + localOnly);
    } finally {
      if (active.current === controller) {
        setPending(false);
        active.current = undefined;
      }
    }
  }

  return <details class="week-detail" onToggle={e => { if (!e.currentTarget.open) reset(); }}>
    <summary>让模型按偏好再排一版</summary>
    <div class="stack">
      {!preview && !result && !pending && <>
        <small>只比较你选定的项目。可以跳过比较，直接按原方案核对发布。</small>
        {allowSwap && <>
          <strong>可对调的两次独立活动，保留原时段</strong>
          {rests.map(e => <label key={e.date} class="check"><input type="checkbox" checked={swap.includes(e.date)}
            disabled={swap.length === 2 && !swap.includes(e.date)}
            onChange={ev => setSwap(ev.currentTarget.checked ? [...swap, e.date] : swap.filter(d => d !== e.date))}/>
            {e.date} · {label(e)}</label>)}
          {swap.length > 0 && <>
            <label class="check"><input type="checkbox" checked={home} onChange={e => setHome(e.currentTarget.checked)}/>
              希望周日少外出（按散步外出、拉伸或慢骑在家比较）</label>
            <label class="check"><input type="checkbox" checked={variety} onChange={e => setVariety(e.currentTarget.checked)}/>
              希望活动换着来</label>
          </>}
        </>}
        {mains.length > 0 && <label class="field">希望主课早点结束
          <select value={date} onChange={e => { setDate(e.currentTarget.value); setStart(""); setEnd(""); }}>
            <option value="">不改主课时段</option>
            {mains.map(e => <option value={e.date} key={e.date}>{e.date} · {label(e)}</option>)}
          </select>
        </label>}
        {date && <div class="row">
          <label class="field">另一个可用开始时间<input type="time" value={start} onChange={e => setStart(e.currentTarget.value)}/></label>
          <label class="field">更早的结束时间<input type="time" value={end} onChange={e => setEnd(e.currentTarget.value)}/></label>
        </div>}
        <div><button type="button" class="btn" disabled={!valid} onClick={() => void compare()}>核对候选与拟发送内容</button></div>
      </>}
      {preview && <>
        <strong>仅本次比较 · {preview.channel.label ?? preview.channel.provider}（{preview.channel.region}）</strong>
        <small>模型将看到这些偏好和相对差异，可能了解你的生活习惯。不会收到档案、具体日期时间、身体情况或聊天记录。发送后无法保证服务方删除。</small>
        <div>{preview.summary.偏好.join("、")}</div>
        {preview.summary.候选.map(c => <div key={c.编号}>{c.编号} · {c.匹配.join("、")} · 调整 {c.改动天数} 天</div>)}
        <details><summary>核对发送原文</summary>
          <div style={{ overflowWrap: "anywhere" }}>{preview.instruction}<br/>{JSON.stringify(preview.summary)}</div>
        </details>
        {!pending && <div class="row">
          <button type="button" class="btn primary" onClick={() => void compare(preview)}>仅本次同意发送并比较</button>
          <button type="button" class="btn" onClick={() => reset("已保留规则方案，未发送。")}>继续用规则</button>
        </div>}
      </>}
      {pending && <div class="row" role="status">
        {preview ? "正在比较，可随时停止" : "正在本地核对候选"}
        <button type="button" class="btn" onClick={() => reset(preview ? "已停止等待，内容可能已发送。已保留规则方案。" : localOnly)}>
          {preview ? "停止比较，用回原方案" : "取消核对"}
        </button>
      </div>}
      {notice && <div role="status">{notice}</div>}
      {result && <>
        <strong>{result.same ? "模型与原建议一致" : "模型推荐"} · {result.reason}</strong>
        {result.entries.map((e,i) => {
          const old = entries[i];
          return old && (old.relaxId !== e.relaxId || old.start !== e.start || old.end !== e.end) &&
            <div key={i}>{e.date} · {label(old)} → {label(e)}</div>;
        })}
        <small>仅更新当前预览，不自动保存或发布。</small>
        <div class="row">
          {!result.same && <button type="button" class="btn primary" onClick={() => apply(result.entries)}>采用模型方案</button>}
          <button type="button" class="btn" onClick={() => reset("已保留规则方案。")}>用回原方案</button>
        </div>
      </>}
    </div>
  </details>;
}
