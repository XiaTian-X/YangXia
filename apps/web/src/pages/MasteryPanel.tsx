import type { ReviewDraft } from "./review-draft.ts";
// 掌握评估（阶段 9，设计稿"养夏 · 培训期与开下一段设计"的"掌握评估"）：四项逐项答是或否、65 岁以上家人在场；
// 练习记录里有动作最后一次是"做不到下限或后面几下变形"的，"要领"那一项锁成否并写原因；下面实时写照规则会算成什么，
// 保存时照旧由服务端重算。右边对照这一周讲过的要领卡（成品原文）。
import type { MasteryView } from "@yangxia/course-core";
import { useEffect, useRef } from "preact/hooks";
import { focusWeekTarget } from "./week-planning.ts";
import type { FormValues } from "../components/FormRenderer.tsx";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";

/** 四项的短名（界面用，不是模板原文；原文在每项的正文）。 */
function itemTitle(id: string, senior: boolean): string {
  return id === "covered" ? (senior ? "练够了" : "练习与讲解") : id === "breath" ? "呼吸" : id === "form" ? "要领" : id === "force" ? (senior ? "用力" : "发力") : id;
}

export function MasteryPanel({ m, segment, age, values, onChange, date, onDate, busy, review, onSubmit, result, changedLock, onGoReview, task }: {
  review?: ReviewDraft;
  changedLock?: boolean;
  m: MasteryView;
  task?: ScheduleTask;
  segment: number | null;
  age: string;
  values: FormValues;
  onChange: (key: string, v: unknown) => void;
  date: string;
  onDate: (d: string) => void;
  busy: boolean;
  onSubmit: () => void;
  /** 服务端重算的结论（人话），保存以后才有。 */
  result: string[] | null;
  onGoReview?: () => void;
}) {
  const senior = age === "a65";
  const frozen = busy || !!result;
  const summary = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (result && summary.current) focusWeekTarget(summary.current);
  }, [result]);
  // 锁成否的那一项：一进来就记成否（是那个按钮灰掉）
  useEffect(() => {
    if (!result && m.locked && values[m.locked.key] !== false) onChange(m.locked.key, false);
  }, [result, m.locked?.key, values[m.locked?.key ?? ""]]);

  const answered = m.items.every((x) => values[x.key] === true || values[x.key] === false);
  const needCompanion = m.companion && values.companion !== true && values.companion !== false;
  const notReady = !answered || needCompanion || !date;
  const allYes = m.items.every((x) => values[x.key] === true);
  const noCompanion = m.companion && values.companion === false;
  const last = m.attempt >= 1 + m.maxRepeats;
  const hold = "这一周有不适，先按成品处理。回原周核对记录，不推进。";
  const stopped = m.symptoms || review?.symptoms === "有" ||
    ["falls", "nearFalls", "dizzy"].some(k => Number(review?.values[k]) > 0);
  const repeatText = stopped ? hold : last || !review || review.data.calendar?.paused || review.data.form.pauseGap
    ? "回原周核对记录后再确定下一步。" : `第 1 周再练一遍（第 ${m.attempt + 1} 遍）`;
  const verdict = notReady
    ? { tone: "wait", head: "还差几项没答", t: `答完四项${m.companion ? "、家人在场" : ""}才能保存`, s: "" }
    : noCompanion
      ? { tone: "no", head: "照规则会算成", t: "按没做评估算", s: repeatText }
      : allYes
        ? { tone: stopped ? "no" : "ok", head: "照规则会算成", t: "掌握", s: stopped ? hold : "由周复盘核对能否推到第 2 周" }
        : { tone: "no", head: "照规则会算成", t: "没掌握", s: repeatText };

  return (
    <div class="two-col">
      <div class="main">
        <section class="section">
          <div {...taskFocus(task, "row-between")} style={{ alignItems: "flex-end" }}>
            <div class="field2">
              被评的那一周
              <span class="ms-week">
                <strong>第 {segment ?? "?"} 段第 1 周 · 第 {m.attempt} 遍</strong>
                <span class="num muted" style={{ fontSize: "15px" }}>{m.start.slice(5)} — {m.end.slice(5)}</span>
              </span>
            </div>
            <label class="field2" for="ms-date" style={{ width: "200px" }}>
              哪天做的
              <input id="ms-date" type="date" disabled={frozen} value={date} onInput={(e) => onDate((e.target as HTMLInputElement).value)} />
            </label>
          </div>
          <div class="muted">按这一周的开始日期认是哪一遍，复盘晚一天做也认得对</div>

          {m.companion && (
            <div class="ms-companion">
              <span><strong>家人在场</strong>：65 岁以上的评估要家人在旁边一起看；没有家人在场的按没做评估算</span>
              <div class="pills" role="group" aria-label="评估时有家人在旁边">
                <button type="button" class="pill" disabled={frozen} aria-pressed={values.companion === true} onClick={() => onChange("companion", true)}>有家人在</button>
                <button type="button" class="pill" disabled={frozen} aria-pressed={values.companion === false} onClick={() => onChange("companion", false)}>没有</button>
              </div>
            </div>
          )}

          <div class="stack" style={{ gap: "4px" }}>
            <h2 style={{ margin: 0, fontSize: "19px" }}>{result ? "本次评估保存时的回答" : "四项逐项答是或否"}</h2>
            {!result && <div class="muted" style={{ fontSize: "14px" }}>四项都是"是"才算掌握；拿不准的答否</div>}
          </div>
          <ol class="ms-items">
            {m.items.map((x, i) => {
              const locked = !changedLock && m.locked?.key === x.key;
              const v = values[x.key];
              return (
                <li key={x.key} class={`ms-item${locked ? " locked" : ""}`}>
                  <div class="ms-item-text">
                    <span class="ms-n num">{i + 1}</span>
                    <div class="stack" style={{ gap: "4px", minWidth: 0 }}>
                      <span class="ms-title">{itemTitle(x.id, senior)}</span>
                      <span class="ms-body">{x.text}</span>
                      {locked && <span class="ms-lock">{m.locked!.reason}</span>}
                    </div>
                  </div>
                  <div class="ms-yn" role="group" aria-label={x.text}>
                    <button type="button" class="yes" aria-pressed={v === true} disabled={frozen || locked} onClick={() => onChange(x.key, true)}>是</button>
                    <button type="button" class="no" aria-pressed={v === false} disabled={frozen} onClick={() => onChange(x.key, false)}>否</button>
                  </div>
                </li>
              );
            })}
          </ol>

          <div class={`ms-verdict ${changedLock ? "wait" : result ? "ok" : verdict.tone}`} aria-live="polite" ref={summary} tabIndex={-1}>
            {result ? (
              <>
                <span class="h">保存时服务端重算的结论</span>
                {result.map((l, i) => <span key={i} class={i === 0 ? "t" : "s"}>{l}</span>)}
                {changedLock && <strong>补传的新记录改变了动作要领的判定。原回答已保留。{stopped ?
                  "请先按成品要求处理不适，再回原周核对。" : "请回原周重新做掌握评估，暂不推进。"}</strong>}
                {onGoReview && <div><button type="button" class="btn small primary" onClick={onGoReview}>{changedLock ? "回原周核对" : "回到复盘定下一周"}</button></div>}
              </>
            ) : (
              <>
                <span class="h">{verdict.head}</span>
                <span class="t">{verdict.t}</span>
                {verdict.s && <span class="s">{verdict.s}</span>}
              </>
            )}
          </div>

          {!result && <div class="row ns-submit">
            <button type="button" class="btn primary big" disabled={busy || notReady} onClick={onSubmit}>{busy ? "正在保存…" : "保存掌握评估"}</button>
            {onGoReview && <button type="button" class="btn" disabled={busy} onClick={onGoReview}>不保存评估，回原周复盘</button>}
            <span class="muted" style={{ flex: "1 1 280px" }}>只记每项是 / 否和日期，不录像、不拍照。保存时服务端照规则重算结论，再回复盘页定下一周</span>
          </div>}
        </section>
      </div>

      <aside class="side">
        {m.cards.length > 0 && (
          <section class="section" style={{ gap: "12px" }}>
            <h2 style={{ fontSize: "16px" }}>对照要领卡</h2>
            <div class="muted" style={{ marginTop: "-6px" }}>按当前档案列出本周课程和手动卡。实际练过的内容请对照成品核对。</div>
            {m.cards.map((c, i) => (
              <details key={c.exercise} class="ms-card" open={m.locked ? m.locked.reason.includes(`「${c.name}」`) : i === 0}>
                <summary>{c.name}</summary>
                <div class="stack" style={{ gap: "8px", marginTop: "10px" }}>
                  <div><span class="ms-tag ok">要点</span> {c.points}</div>
                  <div><span class="ms-tag danger">常见错误</span> {c.errors}</div>
                  <div><span class="ms-tag warn">{senior ? "用力" : "发力"}</span> {c.force}</div>
                </div>
              </details>
            ))}
          </section>
        )}
        <div class="notice plain" style={{ background: "var(--surface-2)" }}>只在培训期那一周结束以后给这一种；这一遍没做评估，也按没掌握算。</div>
      </aside>
    </div>
  );
}
