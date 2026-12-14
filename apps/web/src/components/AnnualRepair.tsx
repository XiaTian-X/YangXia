import { useState } from "preact/hooks";
import type { EntryRepair } from "../lib/preparation.ts";
import { BmiCheck } from "./BmiCheck.tsx";
import { Pills } from "./Pills.tsx";
import { matters } from "./EntryPrerequisites.tsx";
import "./annual-repair.css";

const deviceChoices = ["从未开始", "使用过", "拿不准"].map((label) => ({ value: label, label }));
const answers = ["是", "否", "没确认"].map((label) => ({ value: label, label }));
export type AnnualAnswer = "是" | "否" | "没确认";

// 只有本人明确选择“从未开始”且看过年度核对与准备说明后，才开放后续步骤。
export function AnnualStart({
  repair,
  busy,
  failed,
  onContinue,
  onReport,
  onCancel,
}: {
  repair: EntryRepair;
  busy: boolean;
  failed: boolean;
  onContinue: (answer?: AnnualAnswer) => void;
  onReport: () => void;
  onCancel: () => void;
}) {
  const [device, setDevice] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [answer, setAnswer] = useState<AnnualAnswer>();
  const { input, today, screeningDate, annualCondition, gate } = repair;
  const canContinue = !failed && device === "从未开始" && reviewed && accepted && (!annualCondition || !!answer);
  const previousDates = Object.entries(gate.opinions ?? {});
  return (
    <section class="section stack annual-repair">
      <div>
        <h2>补办入门和年度复评</h2>
        <p>一次办理，两份记录。年度复评不用另做运动测试。请先在网页办完，再登录 App 或扫码，避免新增手机授权影响补办。</p>
      </div>
      <div class="notice plain">
        <strong>原第 1 周开始日　{input.startDate}</strong>
        {repair.repair && <p>办完后改为 {today}。先前的筛查和意见日期按实际记录保留。</p>}
      </div>
      <fieldset class="entry-dependents stack" disabled={busy}>
        <div>
          <h3>这份档案以前开始使用过吗？</h3>
          <p class="muted">请本人核对所有设备。已发布课程、用离线包练过、有练习或待传记录都算使用过。</p>
        </div>
        <Pills
          label="这份档案以前开始使用过吗？"
          options={deviceChoices}
          value={device}
          onChange={(v) => {
            if (device === v) return;
            setDevice(v);
            setReviewed(false);
            setAccepted(false);
            setAnswer(undefined);
          }}
        />
        {device && device !== "从未开始" && (
          <div class="notice warn stack" role="alert">
            <strong>{device === "使用过" ? "已有使用历史，不能更改首次开始日。" : "还没核清原记录，先暂停补办。"}</strong>
            <p>请保留原档，在原设备的“今天”页核对练习和当天记录，按待传提示同步。不要卸载、解绑或清除缓存。</p>
            <button type="button" class="btn" onClick={onCancel}>
              保留原档，退出补办
            </button>
          </div>
        )}
        {device === "从未开始" && (
          <>
            <div class="annual-screen">
              <h3>年度安全筛查</h3>
              <p>{screeningDate} 已重新核对。请查看原答案，按今天的情况确认。</p>
              <details>
                <summary>查看上次答案</summary>
                {Object.entries(input.answers.screening ?? {}).map(([item, value]) => (
                  <p key={item}>
                    {item}　<strong>{value}</strong>
                  </p>
                ))}
              </details>
              <p class="hint">有变化或拿不准请立即报告，之前的结果将暂停使用。</p>
              <button type="button" class="btn" onClick={onReport}>
                情况有变化或拿不准，重新核对
              </button>
            </div>
            {repair.needsProgressReview && (
              <div class="notice warn">
                上次的暂存已到期，或办理账号、档案资料有变。不能沿用旧的核对结果和意见日期。请本人重新核对，仍需处理的事项会在下一步列出。
              </div>
            )}
            {repair.hasProgress && (
              <div class="notice plain">
                已保存前面核实的资料，继续时只需补齐待办。
                {previousDates.map(([id, date]) => (
                  <p key={id}>
                    {id === "bp" ? "血压这一项" : matters[id as keyof typeof matters]} · 意见日期 {date}
                  </p>
                ))}
              </div>
            )}
            {annualCondition && (
              <div class="stack">
                <h3>本次还要核实一项训练条件</h3>
                <span>{annualCondition.ask}</span>
                <Pills
                  label={annualCondition.ask}
                  value={answer ?? ""}
                  options={answers}
                  onChange={(v) => {
                    if (v !== answer) setReviewed(false);
                    setAnswer(v as AnnualAnswer);
                  }}
                />
                {annualCondition.bmiAtLeast != null && (
                  <details>
                    <summary>帮我算一下 BMI</summary>
                    <BmiCheck
                      preview
                      line={annualCondition.bmiAtLeast}
                      idPrefix="annual-bmi"
                      onResult={() => {
                        setAnswer(undefined);
                        setReviewed(false);
                      }}
                      onReset={() => {
                        setAnswer(undefined);
                        setReviewed(false);
                      }}
                    />
                  </details>
                )}
                <p class="hint">这一项会单独保存到原档案。“没确认”按保守方式处理。保存后退出，原第 1 周开始日不变。</p>
              </div>
            )}
            <p class="muted" style={{ whiteSpace: "pre-line" }}>
              {repair.preparationNotice}
            </p>
            <label class="check">
              <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.currentTarget.checked)} />
              本人已阅读并同意本次准备说明
            </label>
            <label class="check">
              <input type="checkbox" checked={reviewed} onChange={(e) => setReviewed(e.currentTarget.checked)} />
              本人已核对年度事项，以上筛查答案仍符合今天的情况
            </label>
            {failed ? (
              <div class="notice warn">请先重读上方的档案日期。</div>
            ) : (
              annualCondition && !answer && <span class="hint">请先核对上面的训练条件，不能确定时选“没确认”。</span>
            )}
            <button type="button" class="btn primary big" disabled={!canContinue} onClick={() => canContinue && onContinue(answer)}>
              {annualCondition ? "保存这项条件并继续" : "继续核对前提"}
            </button>
          </>
        )}
      </fieldset>
    </section>
  );
}

export function AnnualSummary({ repair }: { repair: EntryRepair }) {
  return (
    <div class="notice plain annual-repair">
      <strong>这次将保存两份记录</strong>
      <p>
        年度复评　{repair.today}　依据 {repair.screeningDate} 的筛查
      </p>
      <p>入门评估　{repair.today}　按本次实际结果记录</p>
      <p>
        第 1 周开始日　{repair.repair ? repair.input.startDate + " → " : ""}
        {repair.today}
      </p>
      <p>
        本人选择　{repair.input.body ?? "不记"}体重和腰围{repair.input.wake && "　" + repair.input.wake + " 起床"}
      </p>
    </div>
  );
}
