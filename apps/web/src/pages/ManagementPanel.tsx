import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import { apiRequest, formatApiError } from "../lib/api.ts";

type State = {
  today: string;
  version: number;
  latest: { addClear?: { date: string; items: string[] }; cardioClear?: { date: string }; weightClear?: { date: string }; dietByPro?: { date: string; pro: boolean } };
  items: { id: string; label: string; reminder?: string; active: boolean; reason: string }[];
};

export function ManagementPanel({ id, senior, onSaved, task }: { id: string; senior: boolean; onSaved: () => void; task?: ScheduleTask }) {
  const url = "/api/profiles/" + id + "/management";
  const [show, setShow] = useState(false);
  const [data, setData] = useState<State | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [date, setDate] = useState("");
  const [items, setItems] = useState<string[]>([]);
  const [kind, setKind] = useState("");
  const live = useRef(true);
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const submit = async (change?: object) => {
    setBusy(true); setError("");
    try {
      if (!change) setData(await apiRequest<State>(url));
      else if (data) {
        await apiRequest(url, { method: "POST", body: { expectedVersion: data.version, change } });
        if (live.current) onSaved();
      }
    } catch (e) { setError(formatApiError(e)); }
    finally { setBusy(false); }
  };
  useEffect(() => {
    if (task?.pending()) { setShow(true); void submit(); }
  }, [task]);
  const dateField = <label {...taskFocus(senior ? task : undefined, "field2")}>实际日期<input type="date" value={date}
    min={senior ? data?.latest.addClear?.date : undefined} max={data?.today}
    onChange={e => setDate(e.currentTarget.value)} /></label>;
  return <section class="section stack">
    <button class="btn" aria-expanded={show} disabled={busy} onClick={() => {
      if (!show) { setData(null); setDate(""); setItems([]); setKind(""); void submit(); }
      setShow(!show);
    }}>{senior ? "稳定期加减项和医生同意" : "减重同意和专业饮食方案"}</button>
    {show && error && <div {...taskFocus(data ? undefined : task, "banner danger")} role="alert">{error}</div>}
    {show && data && (senior ? <>
      <h3>医生说可以照本计划加哪些项</h3>
      {task?.code === "ADD_CLEAR" && <p class="banner warn">{task.message}</p>}
      <p>只记录实际同意的日期和项目。记录同意不会自动加项。一次只加一项，上下台阶每次都要家人在旁。</p>
      <p>日期需按先后顺序追加。若实际同意早于上次登记，或拿不准当时是否获准，请保留原记录，不要改填日期。</p>
      {data.latest.addClear && <small>上次登记于 {data.latest.addClear.date}，范围为{data.items.filter(i => data.latest.addClear!.items.includes(i.id)).map(i => i.label).join("、")}。是否仍有效按今天核对。</small>}
      {dateField}
      {data.items.map(i => <label class="row" key={i.id}><input type="checkbox" checked={items.includes(i.id)}
        onChange={e => setItems(e.currentTarget.checked ? [...items, i.id] : items.filter(x => x !== i.id))} />{i.label}</label>)}
      <button class="btn" disabled={busy || !date || !items.length} onClick={() => void submit({ kind: "addClear", date, items })}>记录这次医生同意</button>
      <h3>{data.today} 的加减项</h3>
      {data.items.map(i => <div class="stack" key={i.id}>
        <strong>{i.label} · {i.active ? "已加" : "未加"}</strong>
        {i.reminder && <div>{i.reminder}</div>}
        {!i.active && i.reason && <div class="muted">{i.reason}</div>}
        <button class="btn" disabled={busy || (!i.active && !!i.reason)}
          aria-label={(i.active ? "减去" : "加上") + i.label}
          onClick={() => void submit({ kind: "addOnLog", date: data.today, item: i.id, action: i.active ? "减" : "加" })}>
          {i.active ? "今天减去这一项" : "今天加这一项"}
        </button>
      </div>)}
    </> : <>
      <p>只登记实际发生的变化。单独同意有氧加量时只记这一项。按计划减重的同意同时涵盖有氧加量。有医生或营养师另给的方案时按原方案执行，不填方案内容。</p>
      {data.latest.cardioClear && <small>上次记录的有氧加量同意日期为 {data.latest.cardioClear.date}。使用时重新核对有效期。</small>}
      {data.latest.weightClear && <small>上次记录的减重同意日期为 {data.latest.weightClear.date}。开段时重新核对有效期。</small>}
      {data.latest.dietByPro && <small>{data.latest.dietByPro.date} 起{data.latest.dietByPro.pro ? "有" : "不再使用"}另给的方案。</small>}
      <label {...taskFocus(task, "field2")}>要登记哪一项<select value={kind} onChange={e => setKind(e.currentTarget.value)}>
        <option value="">请选择</option><option value="weightClear">医生同意按本计划减重</option>
        <option value="cardioClear">医生同意有氧加量</option>
        <option value="pro">医生或营养师另给了方案</option><option value="ended">不再照另给的方案执行</option>
      </select></label>
      {dateField}
      <button class="btn" disabled={busy || !date || !kind}
        onClick={() => void submit(kind === "weightClear" || kind === "cardioClear" ? { kind, date } : { kind: "dietByPro", pro: kind === "pro", date })}>追加记录</button>
    </>)}
  </section>;
}
