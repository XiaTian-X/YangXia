import { addDays, cleanText } from "@yangxia/course-core";
import type { ReviewFormResponse } from "../types.ts";
import { taskFocus, type ScheduleTask } from "../components/ScheduleTask.tsx";

type Saved = Pick<NonNullable<ReviewFormResponse["saved"]>, "record" | "md">;

const names: Record<string, string> = {
  trainings: "训练次数", symptoms: "有不适", minimumTrainings: "最低可行次数", half: "练过半量", habits: "打卡天数",
  falls: "摔倒", nearFalls: "差点摔倒", dizzy: "头晕", sickDays: "生病天数", weightDrop: "体重明显下降", sickOrMeds: "生病或换药",
  checkinDays: "打卡天数", weight: "体重", tired: "没力气", cardioMinutes: "有氧分钟", steadyCheck: "稳态自查通过",
  note: "备注", moves: "动作表现", move: "动作", allAtTop: "每组达到上限", spare: "余力次数", allDone: "每组做满",
};
function valueText(value: unknown): string {
  if (Array.isArray(value)) return value.map(valueText).join(" / ") || "未记";
  if (value && typeof value === "object") return Object.entries(value).map(([k,v]) => `${names[k] ?? k} ${valueText(v)}`).join("，");
  return value === true ? "是" : value === false ? "否" : String(value ?? "未记");
}

function Original({ item }: { item: Saved }) {
  return <>
    <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.md}</p>
    <ul>{Object.entries(item.record).filter(([k]) => !["schema", "start", "week"].includes(k)).map(([k, v]) =>
      <li key={k}>{names[k] ?? k} · {valueText(v)}</li>)}</ul>
  </>;
}

export function masteryMismatch(x: { path: string; message: string }) {
  // 复盘表中的位置是可读标题，更正预览仍可能带有原评估文件名。
  return /(?:培训评估|-培训(?:-[a-zA-Z0-9]+)?\.json) conclusion$/.test(x.path) &&
    x.message.includes("结论和按规则重算的不一致");
}

/** 旧版冲突可能带有命令行重算或重交提示。只替换段末失配这一条，其余限制仍逐项显示。 */
export function reviewIssue(x: { path: string; message: string }, hasEnd?: boolean, weeks?: ReviewFormResponse["weeks"]) {
  if (hasEnd && x.path.includes("段末") && x.path.endsWith(" conclusion") && x.message.includes("结论和按规则重算的不一致")) {
    const date = x.path.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    return (date ? date + " 的" : "") + "段末结论与复盘不一致，核对前不能用来开段。";
  }
  // segments 的下标是训练周在整份档案中的位置，可能已经重练，绝不能当成段号或周次。
  const describe = (value: string) => cleanText(value).replace(/(?:segments|段)\[(\d+)\]/g, (_, index) => {
    const week = weeks?.[Number(index)];
    return week ? `第 ${week.n} 段第 ${week.week} 周（${week.start} 起）` : "后续训练安排";
  });
  return describe(x.path) + " · " + describe(x.message);
}

export function ReviewHistory({ data, select, busy, task, canReassess, compare, compact }: {
  compare?: Saved;
  canReassess?: boolean;
  compact?: boolean;
  task?: ScheduleTask;
  data: ReviewFormResponse; select: (start: string) => void; busy: boolean;
}) {
  const { form, saved, weeks, history, issues, evidence, endRepair } = data;
  const repairWeek = endRepair && weeks.find(w => w.start === endRepair.start);
  const latest = [evidence.symptoms.pain && "疼痛", evidence.symptoms.chest && "胸闷", evidence.symptoms.dizzy && "头晕",
    evidence.falls && `摔倒至少 ${evidence.falls} 次`, evidence.nearFalls && `差点摔倒至少 ${evidence.nearFalls} 次`,
    evidence.dizzy && `头晕至少 ${evidence.dizzy} 次`, evidence.minimumTrainings && `最低可行至少 ${evidence.minimumTrainings} 次`].filter(Boolean);
  const content = <>
    {compare && <div class="notice warn stack" role="status">
      <strong>原周当前记录与本次填写 · 只读</strong>
      <span>下面是刚取回的记录。你的填写保留在本页，未套用到新记录。</span>
      <details><summary>查看本次待核实的填写</summary><Original item={compare} /></details>
    </div>}
    <label {...taskFocus(task, "field2")}>核对哪一周
      <select disabled={busy} value={form.start} onChange={e => {
        const start = e.currentTarget.value;
        e.currentTarget.value = form.start;
        if (start !== form.start) select(start);
      }}>
        {[...weeks].reverse().map(s => <option key={s.start} value={s.start}>
          {s.start} · 第 {s.n} 段第 {s.week} 周 · {s.saved ? "已保存" : "未保存"}{s.start === data.focus || s.start === endRepair?.start ? " · 待核对" : ""}
        </option>)}
      </select>
    </label>
    {saved && <>
      <strong>{compare ? "刚取回第" : "已回填第"} {history.length + 1} 版。原复盘记录训练 {saved.record.trainings} 次，{saved.record.symptoms ? "有" : "没有"}不适。</strong>
      {saved.legacy && <p>旧稿保留原文。重新保存前请核对开头的完整声明。</p>}
      <details><summary>查看本版原文和数据</summary><Original item={saved} /></details>
    </>}
    {latest.length > 0 && <div class="notice warn">最新记录包含{latest.join("、")}。请核对训练次数、正文和后续安排。</div>}
    {endRepair && <div class="notice warn stack" role="status">
      <strong>段末结论待核对{repairWeek && ` · 第 ${repairWeek.n} 段第 ${repairWeek.week} 周 · ${repairWeek.start} 至 ${addDays(repairWeek.start, 6)}`}</strong>
      <span>{endRepair.message}</span>
      {repairWeek && repairWeek.start !== form.start && <div>
        <button type="button" class="btn" disabled={busy} onClick={() => select(repairWeek.start)}>查看待核对的原周</button>
      </div>}
    </div>}
    {(form.pauseGap?.restricted || form.pauseGap?.trained) && <div class="notice warn">
      <strong>{data.returnWeek ? "原周之后另有记录" : "暂停跨周后另有记录"}</strong>
      <p>第八天起另有{[form.pauseGap.trained && "练习", form.pauseGap.restricted && "安全限制"].filter(Boolean).join("和")}。
        请按原日期核对后续安排，不把这些记录填进前七天的复盘。</p>
    </div>}
    {history.map((r, i) => <details key={history.length - i}>
      <summary>第 {history.length - i} 版 · {new Date(r.changedAt).toLocaleString()} 已修订</summary>
      {r.replaced && <p>当时撤回了 {r.replaced.start} 开始的第 {r.replaced.week} 周安排。</p>}
      <Original item={r}/>
    </details>)}
    {issues.length > 0 && <div class="notice danger">
      <strong>暂停发课。按开始日期逐周核对补传、复盘、后续练习和进度。</strong>
      <ul>{issues.map(x => <li>{masteryMismatch(x)
        ? x.path.replace(/ conclusion$/, "") + "与最新练习记录不一致。请先核对原周的变化和限制。" + (canReassess ? "核对后点「重新做掌握评估」。" : "")
        : reviewIssue(x, data.hasEndAssessment || !!data.crossSegment, weeks)}</li>)}</ul>
    </div>}
    {data.historical && <>
      <strong>后续安排</strong>
      {weeks.filter(s => s.start > form.start).map(s => <div key={s.start}>
        <button type="button" class="btn small" disabled={busy} onClick={() => select(s.start)}>
          核对 {s.start} · 第 {s.n} 段第 {s.week} 周
        </button>
        <span> 练习记录 {s.sessions} 条。{s.assessments.length ? s.assessments.join("、") + "评估。" : ""}同段同周课程在用 {s.active}，作废 {s.retired}。{s.progress.length ? s.progress.join("、") : "未记进度调整"}</span>
      </div>)}
      <p>{data.crossSegment ? "后续已开新段，请先核对原周更正的影响" : data.hasEndAssessment ? "本段已保存段末评估。更正原周时一并核对段末结论" : data.repeatBlocked ?? (form.retainedAttempt ? "已保存原周零练记录。请到“下一周怎么走”核对是否要撤回未练的推周安排" : data.calendar?.paused ? "当前计划已暂停" : "本周有不适或暂停跨周后另有记录时，若后续确实未练，可预览撤回错误安排并重练")}。更正不删除已发生的练习、评估或进度。规则无法确定下一步时继续停课。</p>
    </>}
  </>;
  return compact ? <details class="section cross-history">
    <summary>查看受影响记录 · 原周和后续安排</summary>
    {content}
  </details> : <section class="section">{content}</section>;
}
