import { useEffect, useRef, useState } from "preact/hooks";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import type { EntryRepair } from "../lib/preparation.ts";

type Answer = "是" | "否";
type Screen = { answers: { item: string; answer: Answer }[]; date: string; doctorCleared: boolean; recheckPending?: boolean };
type Form = {
  recheckTicket?: string;
  items: string[];
  missing: string[];
  version: number;
  date: string;
  notCovered?: { item: string; advice: string }[];
};

// 以题目原文匹配旧答案。新增题和报告变化后需重新核对的原题没有默认值。
export function ScreeningUpdate({
  id,
  version,
  screening,
  recheckTicket,
  senior,
  onSaved,
  missing,
  task,
  repair,
  repairLoading,
  repairError,
  onReload,
  onPaused,
}: {
  id: string;
  version: number;
  screening: Screen;
  recheckTicket?: string;
  senior: boolean;
  missing: boolean;
  onSaved: (version: number) => void;
  task?: ScheduleTask;
  repair?: EntryRepair;
  repairLoading?: boolean;
  repairError?: boolean;
  onReload: () => void;
  onPaused: (version?: number) => void;
}) {
  const [form, setForm] = useState<Form | null>(null);
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [reviewed, setReviewed] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [paused, setPaused] = useState(!!screening.recheckPending);
  const [uncertain, setUncertain] = useState(false);
  const alive = useRef(true);
  const path = "/api/profiles/" + id;
  const old = new Map(screening.answers.map((a) => [a.item, a.answer]));
  const value = (item: string) => answers[item] ?? (paused || form?.missing.includes(item) ? undefined : old.get(item));
  const positive = form?.items.some((q) => value(q) === "是" && old.get(q) !== "是");
  const missingItems = form?.items.filter((q) => !value(q)) ?? [];
  const exclusion = form?.notCovered?.find((q) => value(q.item) === "是");
  // 前台恢复会重读档案摘要。旧表只能用开表时配对的版本和凭据报告变化，不能借新版恢复放行。
  const ticket = form ? form.recheckTicket : (repair?.version === version ? repair.recheckTicket : undefined) ?? recheckTicket;
  const joint = !!repair?.annual && !!(repair.needsScreening || repair.eligible);
  const valid = () => alive.current;
  async function readForm(expectedVersion: number) {
    const r = await apiRequest<Form>(path + "/screening", { signal: AbortSignal.timeout(15000) });
    if (r.version !== expectedVersion) {
      setUncertain(true);
      throw Error("档案已变化，请重新读取原档案。");
    }
    return r;
  }
  async function open() {
    if (busy || repairError) return;
    setBusy(true);
    setError("");
    try {
      const r = await readForm(form?.version ?? version);
      if (!valid()) return;
      setAnswers({});
      setReviewed(false);
      setForm({ ...r, recheckTicket: ticket ?? r.recheckTicket });
    } catch (e) {
      if (valid()) setError(formatApiError(e));
    } finally {
      if (valid()) setBusy(false);
    }
  }
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  useEffect(() => {
    if (task?.pending() && !repairLoading && !form && !busy && !uncertain) void open();
  }, [task, repairLoading, repairError]);
  // 报告变化先独立收紧原档，不等待整份问卷完成。收紧成功时保留引起重核的这次选择。
  async function pause(item?: string, answer?: Answer) {
    if (busy || paused || !ticket) return;
    // 网络往返期间保留本人刚选的答案，不能因进入忙碌状态就跳回原值。
    if (item && answer) setAnswers({ [item]: answer });
    setBusy(true);
    setReviewed(false);
    setError("");
    onPaused();
    try {
      const result = await apiRequest<{ version: number }>(path + "/entry-preparation/recheck", {
        method: "POST",
        body: { expectedVersion: form?.version ?? version, recheckTicket: ticket },
      });
      if (!valid()) return;
      setPaused(true);
      onPaused(result.version);
      const current = await readForm(result.version);
      if (!valid()) return;
      setForm(current);
      setAnswers(item && answer && current.items.includes(item) && current.date === form?.date ? { [item]: answer } : {});
    } catch (e) {
      if (!valid()) return;
      setUncertain(true);
      setError("请先暂停训练和测试，核实原档的最新状态。" + formatApiError(e));
    } finally {
      if (valid()) setBusy(false);
    }
  }
  function choose(item: string, a: Answer) {
    if (busy || uncertain || repairError) return;
    // 旧档仅补齐缺题且答“否”时，不抹去已核过的旧题。
    if (!paused && old.get(item) !== a && (old.has(item) || a === "是")) {
      if (!ticket) {
        setUncertain(true);
        setError("暂时无法报告变化。请先暂停训练和测试，重新读取原档案。");
        return;
      }
      void pause(item, a);
      return;
    }
    setAnswers({ ...answers, [item]: a });
    setReviewed(false);
  }
  async function save() {
    if (!form || busy || uncertain || repairError || !reviewed || missingItems.length || exclusion) return;
    setBusy(true);
    setError("");
    try {
      const next = { ...screening, answers: form.items.map((item) => ({ item, answer: value(item) })), date: form.date };
      if (paused) next.doctorCleared = false;
      const saved = await apiRequest<{ version: number }>(path, {
        method: "PATCH",
        body: { expectedVersion: form.version, screeningReviewed: reviewed, patch: { screening: next } },
        signal: AbortSignal.timeout(20000),
      });
      if (valid()) onSaved(saved.version);
    } catch (e) {
      if (!valid()) return;
      setError(formatApiError(e));
      setReviewed(false);
      if (!(e instanceof ApiError) || e.status >= 500 || e.status === 409 || e.code === "DAY_CHANGED") setUncertain(true);
    } finally {
      if (valid()) setBusy(false);
    }
  }
  return (
    <section class="section stack">
      <h2>{missing || paused ? "请补齐安全筛查" : "重新核对安全筛查"}</h2>
      {!missing && !paused && (
        <p>
          上次筛查在 {screening.date}。
          {joint
            ? "保存后回本档案一起补办入门和年度复评。"
            : repair && !repair.complete
              ? "请按真实情况核对。原档能否补办须另外检查。"
              : "情况变化时请重新核对，超过一年还要在评估与复盘做满一年触发评估。"}
        </p>
      )}
      <p>
        先按身份阅读并确认最新健康信息告知，再逐项核对。旧答案按原题显示。只记是或否，不填写病情细节。原医生同意日期仅作历史依据。
        {joint ? "如需医生意见，请在补办时核对适用事项和实际日期。" : "仍需医生同意的，请在补筛后另填本次实际日期。"}
      </p>
      {!paused && ticket && !uncertain && (
        <div class="notice plain stack">
          <span>上次筛查后身体情况有变化，如新查出病、开始用新药或{senior ? "视力、听力明显变差" : "受伤"}，请先停练并报告。无需填写病名或药名。</span>
          <span>报告变化、改动原答案或补答“是”会立即暂停原资格，旧课失效。请重新核对全部原题，拿不准可稍后继续。</span>
          <div>
            <button type="button" class="btn small" disabled={busy} onClick={() => void pause()}>
              有变化或拿不准
            </button>
          </div>
        </div>
      )}
      {paused && (
        <p class="notice warn" role="status">
          已暂停原资格。{senior && "请先问医生，按成品在「评估与复盘」核对身体变化和跌倒风险。"}请重新核对所有题目，未完成时先不要测试或训练。
        </p>
      )}
      {repairError && (
        <div {...taskFocus(task, "notice warn")} role="alert">
          还没核实原档案的状态。情况有变请先暂停测试和训练，联网后重新核对。
          <button type="button" class="btn small" onClick={onReload}>
            重新读取原档案
          </button>
        </div>
      )}
      {!form ? (
        <div>
          <button
            type="button"
            class="btn"
            disabled={busy || repairLoading || uncertain || repairError}
            onClick={() => void open()}
          >
            {missing || paused ? "打开筛查" : "重新筛查"}
          </button>
        </div>
      ) : (
        <>
          {form.items.map((item, i) => (
            <fieldset key={item} {...taskFocus(item === (form.missing[0] ?? form.items[0]) ? task : undefined, "screen-item")}>
              <legend>
                {form.missing.includes(item) ? "需补答 · " : ""}
                {item}
              </legend>
              {paused && old.has(item) && <div class="muted">原档答案　{old.get(item)}（仅供核对）</div>}
              {(["是", "否"] as const).map((a) => (
                <label key={a}>
                  <input
                    type="radio"
                    name={"screen-" + i}
                    checked={value(item) === a}
                    disabled={busy || uncertain || repairLoading || repairError}
                    onChange={() => choose(item, a)}
                  />
                  {a}
                </label>
              ))}
              {exclusion?.item === item && (
                <p class="notice danger" role="alert">
                  这份计划不适用。{exclusion.advice} 暂停训练和运动测试。误选请在本题更正。
                </p>
              )}
            </fieldset>
          ))}
          {positive && !exclusion && (
            <p class="banner warn">有新增的“是”。保存后原来的医生同意不再适用。请先问医生，并遵守成品的适用范围。</p>
          )}
          {!!missingItems.length && (
            <p class="muted">
              还有 {missingItems.length} 道原题待核对，请先看“{missingItems[0]}”。
            </p>
          )}
          <label class="row">
            <input
              type="checkbox"
              checked={reviewed}
              disabled={busy || uncertain || !!exclusion || !!missingItems.length}
              onChange={(e) => setReviewed(e.currentTarget.checked)}
            />
            已在 {form.date} 逐项重新核对全部答案
          </label>
          <button
            type="button"
            class="btn primary"
            disabled={busy || uncertain || repairError || !reviewed || !!exclusion || !!missingItems.length}
            onClick={save}
          >
            保存本次筛查
          </button>
        </>
      )}
      {error && (
        <div {...taskFocus(form ? undefined : task, "notice danger")} role="alert">
          {error}
          <div>
            <button type="button" class="btn small" disabled={busy} onClick={uncertain ? onReload : () => void open()}>
              {uncertain ? "重新读取原档案" : "重新读取筛查"}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
