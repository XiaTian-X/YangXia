import { useState } from "preact/hooks";
import type { EntryGateResult, EntryMatter, IntakeForm } from "@yangxia/course-core";
import type { EntryFields } from "../lib/preparation.ts";
import { Pills } from "./Pills.tsx";

export const matters: Record<EntryMatter, string> = {
  screening: "安全筛查中的相关事项",
  bone: "已知骨量低或骨质疏松",
  neverChecked: "从未体检",
  bp: "已量血压，仍需核实",
};
const yesNo = [
  { value: "是", label: "是" },
  { value: "否", label: "否" },
];
const answer = (value?: boolean) => (value === undefined ? "" : value ? "是" : "否");

// 两道原题不再在后面的实测表中重复。未量与已量但需询问不能共用旧意见。
export function EntryPrerequisites({
  form,
  value,
  onChange,
}: {
  form: IntakeForm;
  value: EntryFields;
  onChange: (next: EntryFields) => void;
}) {
  const checkup = form.entryPrereqs?.find((p) => p.id === "checkup");
  const bp = form.entryPrereqs?.find((p) => p.id === "bpOk");
  if (!checkup || !bp) return <p class="notice warn">未取到本计划的两项开工前提，请重新读取计划。</p>;
  const p = value.prereqs ?? {};
  const checkupAnswer =
    p.checkup === false ? "否" : p.checkup && value.checkupReady !== undefined ? (value.checkupReady ? "是" : "等") : "";
  const previousAnswer = answer(value.neverChecked === undefined ? undefined : !value.neverChecked);
  // 按实际选中项比较，尤其要区分尚未作答和首次选“否”。重复点击不作废已有评估和意见。
  const change = (patch: Partial<EntryFields>, clear?: EntryMatter) => {
    const opinions = { ...value.opinions };
    if (clear) delete opinions[clear];
    onChange({ ...value, ...patch, opinions });
  };
  return (
    <section class="stack">
      <div>
        <h3>入门前要核对的两件事</h3>
        <p class="muted">在这里核对一次。只记是否满足和核对日期，不填写体检结果或血压数值。</p>
      </div>
      <div class="qrow" id="entry-checkup" tabIndex={-1}>
        <span class="q">
          {checkup.ask}
          <span class="note">{checkup.note}</span>
        </span>
        <Pills
          label={checkup.ask}
          value={checkupAnswer}
          options={[{ value: "是", label: "是，已拿到结果" }, { value: "等", label: "是，等结果" }, yesNo[1]]}
          onChange={(v) => {
            if (v !== checkupAnswer) change({ prereqs: { ...p, checkup: v !== "否" }, checkupReady: v === "是" });
          }}
        />
      </div>
      {p.checkup === false && (
        <div class="qrow">
          <span class="q">以前做过体检吗？</span>
          <Pills
            label="以前做过体检吗"
            value={previousAnswer}
            options={yesNo}
            onChange={(v) => {
              if (v !== previousAnswer) change({ neverChecked: v === "否" }, "neverChecked");
            }}
          />
        </div>
      )}
      <div class="qrow" id="entry-pressure" tabIndex={-1}>
        <span class="q">
          {bp.ask}
          <span class="note">{bp.note}</span>
        </span>
        <Pills
          label={bp.ask}
          value={answer(p.bpOk)}
          options={yesNo}
          onChange={(v) => {
            if (v !== answer(p.bpOk))
              change({ prereqs: { ...p, bpOk: v === "是" }, bpMeasured: v === "是" ? true : undefined }, "bp");
          }}
        />
      </div>
      {p.bpOk === false && (
        <div class="qrow">
          <span class="q">已经量过了吗？</span>
          <Pills
            label="已经量过了吗"
            value={answer(value.bpMeasured)}
            options={yesNo}
            onChange={(v) => {
              if (v !== answer(value.bpMeasured)) change({ bpMeasured: v === "是" }, "bp");
            }}
          />
        </div>
      )}
    </section>
  );
}

function OpinionRow({
  item,
  date,
  today,
  onChange,
}: {
  item: EntryGateResult["matters"][number];
  date?: string;
  today: string;
  // 主动选择“尚未取得”是一次明确改答。编辑日期时浏览器也会短暂给出空值，不能据此报告变化。
  onChange: (date?: string, declined?: EntryMatter) => void;
}) {
  const [chosen, setChosen] = useState(date ? "是" : "");
  const name = matters[item.id];
  return (
    <section class="entry-opinion" id={"entry-opinion-" + item.id} tabIndex={-1}>
      <strong>{name}</strong>
      <p class="muted">本次核对从 {item.since} 起。医生是否明确同意按这份计划练习，并涵盖这一项？</p>
      <Pills
        label={name + "的医生意见"}
        value={chosen}
        tone={{ 否: "warn" }}
        options={[
          { value: "是", label: "已明确同意按这份计划练习" },
          { value: "否", label: "尚未取得这项同意" },
        ]}
        onChange={(v) => {
          if (v === chosen) return;
          setChosen(v);
          if (v === "否") onChange(undefined, item.id);
        }}
      />
      {chosen === "是" && (
        <label class="field2">
          医生同意的日期
          <span class="hint">
            请填写实际日期，不早于 {item.since}，不晚于 {today}。
          </span>
          <input
            type="date"
            min={item.since}
            max={today}
            value={date ?? ""}
            onInput={(e) => {
              const next = e.currentTarget.value || undefined;
              if (next !== date) onChange(next);
            }}
          />
        </label>
      )}
      {chosen === "否" && (
        <div class="notice warn">还没问过请先问医生。已有暂缓或限制意见时照原意见处理，不在这里填病名或药名。</div>
      )}
    </section>
  );
}

export function DoctorOpinions({
  gate,
  today,
  value,
  onChange,
}: {
  gate: EntryGateResult;
  today: string;
  value: EntryFields;
  onChange: (next: EntryFields, declined?: EntryMatter) => void;
}) {
  if (!gate.matters.length) return null;
  return (
    <div class="stack">
      <div>
        <h3>本次意见</h3>
        <p class="muted">分别核对每一项。若一次意见明确覆盖多项，可以填写同一天。不能以一般运动意见代替减重或特定加量的同意。</p>
      </div>
      {gate.matters.map((item) => (
        <OpinionRow
          key={item.id + item.since}
          item={item}
          today={today}
          date={value.opinions?.[item.id]}
          onChange={(date, declined) => onChange({ ...value, opinions: { ...value.opinions, [item.id]: date } }, declined)}
        />
      ))}
    </div>
  );
}
