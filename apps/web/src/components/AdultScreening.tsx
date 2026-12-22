import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { IntakeAnswers, IntakeForm } from "@yangxia/course-core";
import { Pills } from "./Pills.tsx";
import { BmiCheck } from "./BmiCheck.tsx";

const opts = ["否", "是", "拿不准"].map((value) => ({ value, label: value }));
const locate = (i: number) => {
  const item = document.getElementById("entry-item-" + i);
  item?.focus({ preventScroll: true });
  item?.scrollIntoView({ block: "center" });
};

export function AdultScreening({
  guided,
  questions,
  values,
  uncertain,
  blocked,
  onExit,
  onChange,
}: {
  guided?: boolean;
  questions: NonNullable<IntakeForm["screening"]>;
  values: IntakeAnswers["screening"];
  uncertain: ReadonlySet<string>;
  blocked: string | null;
  onExit: () => void;
  onChange: (item: string, answer: "是" | "否" | undefined) => void;
}) {
  const { items, bmi, blockedItem } = questions;
  const [computed, setComputed] = useState<boolean>();
  const [conflict, setConflict] = useState(false);
  const warning = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    warning.current?.scrollIntoView({ block: "nearest" });
  }, [blocked, blockedItem]);
  const exclusion = blocked && (
    <div class="notice danger" role="alert" ref={warning}>
      <strong>这份计划不适用。</strong>
      <p>{blocked}</p>
      <p>无需继续答题。如有误选，请在本题更正。退出会清空本次未保存的内容。</p>
      <button type="button" class="btn" onClick={onExit}>退出筛查，返回家庭与档案</button>
    </div>
  );
  const waiting = items.filter((i) => uncertain.has(i));
  const blank = items.filter((i) => !uncertain.has(i) && !values?.[i]);
  const answered = items.length - waiting.length - blank.length;
  const firstMissing = items.findIndex((item) => !values?.[item]);
  const links = !blocked && (
    <div class="row">
      {blank.length > 0 && (
        <button type="button" class="btn small" onClick={() => locate(items.indexOf(blank[0]))}>
          找到未答题（{blank.length}）
        </button>
      )}
      {waiting.length > 0 && (
        <button type="button" class="btn small" onClick={() => locate(items.indexOf(waiting[0]))}>
          定位待核实项（{waiting.length}）
        </button>
      )}
    </div>
  );
  const pick = (item: string, v: string) => {
    const mismatch = bmi?.item === item && v !== "拿不准" && computed !== undefined && computed !== (v === "是");
    if (bmi?.item === item) setConflict(mismatch);
    onChange(item, mismatch || v === "拿不准" ? undefined : v === "是" ? "是" : "否");
  };

  return (
    <>
      <div hidden={!!blocked}>
        <div class="row-between">
          <strong aria-live="polite">
            已答 {answered} / {items.length}{guided && firstMissing >= 0 && " · 还有 " + (items.length - answered) + " 项"}
          </strong>
          {!guided && links}
        </div>
        <div class="entry-progress" aria-hidden="true">
          {items.map((i) => (
            <span key={i} class={values?.[i] ? "done" : uncertain.has(i) ? "waiting" : ""} />
          ))}
        </div>
        <p class="muted">{guided
          ? "拿不准可以先标在本页，核实后再答。原题未答齐不能保存，退出会清空本次未保存的填写。不用写病名或药名。"
          : "拿不准可以先标出来，回来再核对。仍拿不准请先问医生。不用写病名或药名。"}</p>
      </div>
      {(!blockedItem || !items.includes(blockedItem)) && exclusion}
      <div class="qbox entry-questions">
        {items.map((item, i) => {
          const next = blank.find((b) => items.indexOf(b) > i) ?? blank[0];
          return (
            <section key={item} id={"entry-item-" + i} tabIndex={-1} hidden={!!blocked && !!blockedItem && item !== blockedItem}>
              <div class="qrow">
                <span class="q">
                  <span class="who">第 {i + 1} 题</span>
                  {item}
                </span>
                <Pills
                  label={item}
                  options={opts}
                  tone={{ 是: "warn", 拿不准: "warn" }}
                  value={uncertain.has(item) ? "拿不准" : (values?.[item] ?? "")}
                  onChange={(v) => pick(item, v)}
                />
              </div>
              {item === blockedItem && exclusion}
              {uncertain.has(item) && (
                <div class="notice warn">
                  {bmi?.item === item && conflict
                    ? "答案和计算结果不一致，请先核对输入和答案。"
                    : guided ? "这项还没核实，不能按“否”处理。仍拿不准请先问医生。" : "这题还没答清。拿不准请先问医生。"}
                  {!blocked && next && (
                    <button type="button" class="btn small" onClick={() => locate(items.indexOf(next))}>
                      先答其他题
                    </button>
                  )}
                </div>
              )}
              {bmi?.item === item && (
                <details class="entry-help">
                  <summary>帮我算一下 BMI</summary>
                  <BmiCheck
                    idPrefix="entry-bmi"
                    line={bmi.line}
                    preview
                    onReset={() => {
                      setComputed(undefined);
                      setConflict(false);
                      if (values?.[item]) onChange(item, undefined);
                    }}
                    onResult={(result) => {
                      setComputed(result);
                      if (values?.[item] && result !== (values[item] === "是")) {
                        setConflict(true);
                        onChange(item, undefined);
                      }
                    }}
                  />
                </details>
              )}
            </section>
          );
        })}
      </div>
      {guided ? !blocked && firstMissing >= 0 && (
        <div class="row">
          <span class="hint">还有 {items.length - answered} 项未核对，暂不能保存。</span>
          <button type="button" class="btn small" onClick={() => locate(firstMissing)}>去第一项未答</button>
        </div>
      ) : links}
    </>
  );
}
