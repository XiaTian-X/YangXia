import { useEffect, useRef, useState } from "preact/hooks";
import { lessonDayText, moveDayNotice, type ExternalMove, type ReadinessSpec, type weekDaySummary } from "@yangxia/course-core";
import { apiRequest, formatApiError } from "../lib/api.ts";
import { emergencyFor } from "../lib/emergency.ts";

type Choice = { id: string; name: string; part: number; group: string; availableFrom?: string };
type Overview = {
  age?: string;
  version: number;
  moveDay?: string;
  medical: { count: number; key: string };
  school?: ReadinessSpec["school"];
  weeks: (ReturnType<typeof weekDaySummary> & { start: string })[];
  conflicts: { date:string; key: string; options: Choice[]; availableFrom?: string }[];
};
const relaxNames: Record<string, string> = { walk: "散步", stretch: "拉伸", breathe: "呼吸放松", ride: "慢骑", warmup: "热身" };

// 缺旧开练回执时 part 可能默认为 1，不能覆盖按课程编号还原的分段，也不改冲突核对依据。
function choiceTitle({ name, part }: Choice) {
  return /第\s*\d+\s*部分/.test(name) ? name : `${name} · 第 ${part} 部分`;
}

function Resolve({ id, issue, version, saved }: {
  id: string; issue: Overview["conflicts"][number]; version: number; saved: () => void;
}) {
  const [keep, setKeep] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const selected = issue.options.filter(x => keep.includes(x.id));
  const [noTraining, setNoTraining] = useState(false);
  const unmatched = issue.options.length === 0 && !issue.availableFrom;
  const allEarly = !unmatched && issue.options.every(o => o.availableFrom);
  async function submit() {
    if (busy || (unmatched && !noTraining)) return;
    setBusy(true);
    try {
      await apiRequest("/api/profiles/" + id + "/day-conflicts/resolve", {
        method: "POST", body: { expectedVersion: version, key: issue.key, keep },
      });
      saved();
    } catch (e) { setError(formatApiError(e)); }
    finally { setBusy(false); }
  }
  return <section class="banner warn" id={"day-conflict-"+issue.date} tabIndex={-1}>
    <strong>{issue.date} {unmatched ? "有开练回执，尚未收到练习记录" : "的开练和练习记录需要核对"}</strong>
    {issue.availableFrom && !issue.options.length && <p>训练周从 {issue.availableFrom} 开始。收到更早的开练回执，尚未收到练习总结。请在原设备保存并同步已有记录。</p>}
    <p>先同步所有设备，并和本人核对。{unmatched
      ? "实际练过，请先在原手机查找这次练习记录。还没保存的先保存，有待传记录时到“今天”点“立即同步”，再回网页刷新。原手机或记录丢失、无法核实时，请保持暂停，不要勾选“当天没有实际训练”。"
      : allEarly ? "这些记录都早于课程开始日，核对后不计训练。" : "只选同一次训练实际完成且可计入的部分。"}保留原记录和不适，当天不能再开练。</p>
    {unmatched && <label class="row">
      <input type="checkbox" disabled={busy} checked={noTraining} onChange={e => setNoTraining(e.currentTarget.checked)} />
      已同步所有设备并和本人核实，当天没有实际训练
    </label>}
    {issue.options.map((o, i) => <label class="row" key={o.id}>
      <input type="checkbox" checked={keep.includes(o.id)}
        disabled={busy || !!o.availableFrom || selected.some(x => x.id !== o.id && (x.group !== o.group || x.part === o.part))}
        onChange={e => setKeep(e.currentTarget.checked ? [...keep, o.id] : keep.filter(x => x !== o.id))} />
      记录 {i + 1} · {choiceTitle(o)}
      {o.availableFrom && <span>训练周从 {o.availableFrom} 开始，这条更早的记录保留，不计训练。</span>}
    </label>)}
    <button type="button" class="btn" disabled={busy || (unmatched && !noTraining)} onClick={submit}>
      {unmatched ? "确认当天未练" : keep.length ? "只计所选记录" : "核对完毕，这一天均不计训练"}
    </button>
    {error && <p role="alert">{error}</p>}
  </section>;
}

function MedicalDate({ id, version, medical, saved }: {
  id: string; version: number; medical: Overview["medical"]; saved: () => void;
}) {
  const [date, setDate] = useState("");
  const [covers, setCovers] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit() {
    setBusy(true);
    try {
      await apiRequest("/api/profiles/" + id + "/day-clearances", {
        method: "POST",
        body: { expectedVersion: version, key: medical.key, doctorDate: date, coversAll: covers }
      });
      saved();
    } catch (e) { setError(formatApiError(e)); }
    finally { setBusy(false); }
  }
  return <section class="banner warn" id="day-medical" tabIndex={-1}>
    <strong>有 {medical.count} 条记录需要先问医生</strong>
    <p>先同步所有设备，与本人核对。只在医生明确同意这位使用者恢复训练，且涵盖本次所有待核对情况时填写。不能确定就继续停练。无需填写身体情况。</p>
    <label>医生同意恢复的实际日期 <input type="date" value={date} onInput={e => { setDate(e.currentTarget.value); setCovers(false); }} /></label>
    <label class="row"><input type="checkbox" checked={covers} onChange={e => setCovers(e.currentTarget.checked)} />已核对本次全部情况均在同意范围内</label>
    <button type="button" class="btn" disabled={!date || !covers || busy} onClick={submit}>记录日期</button>
    <p>当天停练和其他恢复要求仍然有效。医生的同意不代表计划经过专业审核。</p>
    {error && <p role="alert">{error}</p>}
  </section>;
}

export function DayPanel({ id, onChanged, readOnly, revisionKey, reloading }: { id: string; revisionKey?: number; reloading?:boolean; readOnly?: boolean; onChanged?: () => void }) {
  const [revision, refresh] = useState(0);
  const [data, setData] = useState<Overview | null>(null);
  const [loading,setLoading]=useState(false);
  const [updated,setUpdated]=useState(false);
  const last=useRef("");
  const [week, setWeek] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setLoading(true); setError("");
    apiRequest<Overview>("/api/profiles/" + id + "/day-overview",{signal:AbortSignal.timeout(15000)})
      .then(x => {
        if (!live) return;
        const pending=JSON.stringify([x.version,x.medical.key,x.conflicts.map(i=>i.key)]);
        if(last.current && pending!==last.current) setUpdated(true);
        last.current=pending;
        setData(x);
      }).catch(e => { if (live) setError(formatApiError(e)); })
        .finally(()=>{if(live) setLoading(false);});
    return () => { live = false; };
  }, [id, revision, revisionKey]);
  if (!data) return <div id="day-overview" tabIndex={-1} role="status">{error ? <>
    当天记录未能读取。{error} <button class="btn small" onClick={()=>refresh(n=>n+1)}>重新读取当天记录</button>
  </> : "正在读取当天记录…"}</div>;
  const w = data.weeks.find(x => x.start === week) ?? data.weeks[0];
  const moveDay = data.moveDay && moveDayNotice(data.moveDay);
  const symptoms = w ? [w.symptoms.pain ? "疼痛" : "", w.symptoms.dizzy ? "头晕" : "", w.symptoms.chest ? "胸闷" : "",
  w.falls ? "摔倒" : "", w.nearFalls ? "差点摔倒" : ""].filter(Boolean) : [];
  return <section class="section stack" id="day-overview" tabIndex={-1}>
    <div class="row-between"><h2>每周状态与其他运动</h2>
      {w && <label>从哪天起的一周 <select value={w.start} onChange={e => setWeek(e.currentTarget.value)}>
        {data.weeks.map(x => <option key={x.start}>{x.start}</option>)}
      </select></label>}
    </div>
    {w && <>
      <div>{Object.entries(w.decisions).map(([k, v]) => k + " " + v + " 天").join(" · ") || "这一周还没有当天状态记录"}</div>
      {symptoms.length > 0 && <div class="banner danger">{w.start} 起这一周记录有{symptoms.join("、")}。
        {w.symptoms.chest || w.falls || w.nearFalls ? emergencyFor(data.age) : "请先核对安全要求和复盘。"}</div>}
      <div>练习记录中，精简 {w.shortTrainings} 次，最低可行 {w.minimumTrainings} 次。最低可行只算训练下限，两类都不能单独作为加量依据。</div>
      {Object.entries(w.relax).map(([k, v]) => <span key={k}>{relaxNames[k]} {v} 天</span>)}
      {w.activities.map(a => <span key={a.category}>{a.category} · {a.count} 次，共 {a.minutes} 分钟</span>)}
      {w.activityDaysAt60 != null && <small>仅按其他运动，累计满 60 分钟的有 {w.activityDaysAt60} 天。和当天实际活动合并核对，不能重复算。</small>}
      {!!w.activities.length && <small>其他运动单列，不抵计划训练。{data.school ? "按当天实际活动时间核对每日打卡。" : ""}</small>}
    </>}
    {moveDay && <p><strong>{moveDay === data.moveDay && "成品原文 · "}调整训练日</strong><br/>{moveDay}</p>}
    {data.school && <details><summary>考试周、高中和体测前怎么排</summary>
      {[data.school.exam, data.school.highSchool, data.school.beforeTest, data.school.movePE].map(t => <p key={t}>{t}</p>)}
    </details>}
    {readOnly && (data.medical.count > 0 || data.conflicts.length > 0) && <p>仍有就医或冲突记录要核对，请保持暂停。</p>}
    {error && <p role="alert">当天记录更新失败，先暂停提交。{error} <button class="btn" onClick={()=>refresh(n=>n+1)}>重新读取当天记录</button></p>}
    {updated && <p role="status">记录有变化，请重新核对待办日期和对应选项。</p>}
    <fieldset class="entry-dependents stack" style={{minInlineSize:0,margin:0}} disabled={loading || reloading || !!error}>
    {!readOnly && data.medical.count > 0 && <MedicalDate key={data.medical.key + data.version} id={id} version={data.version}
      medical={data.medical} saved={() => { refresh(n => n + 1); onChanged?.(); }} />}
    {!readOnly && data.conflicts.length>0 && <h3>所有待核对日期（不受上方周次选择影响）</h3>}
    {!readOnly && data.conflicts.map(issue => <Resolve key={issue.key+":"+data.version} id={id} issue={issue} version={data.version}
      saved={() => { refresh(n => n + 1); onChanged?.(); }} />)}
    </fieldset>
  </section>;
}

export function MoveSearch({ id }: { id: string }) {
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<ExternalMove[] | null>(null);
  const [error, setError] = useState("");
  const request = useRef(0);
  async function find() {
    const serial = ++request.current;
    setError(""); setMatches(null);
    try {
      const r = await apiRequest<{ matches: ExternalMove[] }>("/api/profiles/" + id + "/moves/search", { method: "POST", body: { query } });
      if (serial === request.current) setMatches(r.matches);
    } catch (e) { if (serial === request.current) setError(formatApiError(e)); }
  }
  return <details class="section"><summary>查动作和替代动作</summary>
    <p>按这份成品查名称或别名。查询不会改变课程或进度。</p>
    <form class="row" onSubmit={e => { e.preventDefault(); void find(); }}>
      <label>动作名称 <input maxLength={60} value={query} onInput={e => {
        request.current++; setMatches(null); setError(""); setQuery(e.currentTarget.value);
      }} /></label>
      <button class="btn" disabled={!query.trim()}>查询</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {matches?.length === 0 && <p>本成品没有匹配记录。不能据此自行替换训练。</p>}
    {matches?.map(m => <div key={m.name}><h3>{m.name} · {m.status}</h3><p>{m.reason}</p><small>{m.source}</small>
      {m.locations?.map(l => <p key={l.product + l.day + l.order + l.kind}>
        {l.product} · {l.kind === "addOn" ? "稳定期加项" : l.kind === "optional" ? "选做说明" : (l.lesson ?? lessonDayText(l.product, l.day)) + " 第 " + l.order + " 项"}
        {l.requirement && " · " + l.requirement}
      </p>)}
    </div>)}
  </details>;
}
