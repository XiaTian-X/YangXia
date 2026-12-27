// 练完（或中途结束）：这次练了多久、几组，填整体感受、每个动作的感受、有没有不适，存成练习记录文件交给 agent。
// 记录只存成使用者自己的文件；能分享的设备（手机）可以直接分享回电脑，不能就下载。
import type { useRecordDelivery } from "./useRecordDelivery.ts";
import { FollowItems } from "./FollowItems.tsx";
import { FEELS, playbackText, type Course, type ItemNote } from "@yangxia/course-core";
import { useEffect, useRef, useState } from "preact/hooks";
import { unitsOf } from "../live/view.ts";
import { courseDisplay, followNotice } from "../live/course-display.ts";
import { sessionRecord, type Feeling } from "../export/exporters.ts";
import { changedDay, hasBalance, SeniorCheck, type Supervision } from "./SeniorCheck.tsx";
import { ManualCounter } from "./ManualAlternate.tsx";
import { Check, Share } from "./icons.tsx";
import { SafetyNotice } from "./SafetyNotice.tsx";

/** 一次跟练：练的是哪份课程（开始时的快照）、开始结束时间、有没有练完、每个动作实际完成了几组（核心库 setsDoneFromPlayed 算）。 */
export type Session = { course: Course; edited: boolean; startedAt: Date; endedAt: Date; completed: boolean; setsDone: Record<number, number>; stopReason?: string; manualOnly?: boolean };

/** 本地日期 YYYY-MM-DD（toISOString 是 UTC，北京时间凌晨会差一天）。 */
const localDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
/** 本地时分 HHMM：一天练两次，文件名也不会重名。 */
const localTime = (d: Date) => `${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;
export const recordName = (s: Session) => `养夏_练习记录_${localDate(s.startedAt)}_${localTime(s.startedAt)}.json`;

const SYMPTOMS = [["pain", "关节疼"], ["dizzy", "头晕、眼前发黑"], ["chest", "胸痛、胸闷、心慌"]] as const;

/** 练完页填的内容。放在 App 里：去"设置"看一眼再回来，填的不丢。 */
export interface DoneForm {
  feeling: Feeling;
  symptoms: { pain: boolean; dizzy: boolean; chest: boolean };
  note: string;
  perItem: Record<number, ItemNote>;
}
export const emptyDoneForm = (): DoneForm => ({ feeling: "正好", symptoms: { pain: false, dizzy: false, chest: false }, note: "", perItem: {} });

interface Props {
  session: Session;
  dayChanged: boolean;
  company: Supervision | null;
  onCompany: (mode: Supervision) => void;
  form: DoneForm;
  onForm: (f: DoneForm) => void;
  onDone: () => void;
  delivery: ReturnType<typeof useRecordDelivery>;
  loadBlocked: boolean;
}

/** 练后仍能随时记录不适。换页、离开前台或陪护变化后，不能沿用刚才的现场确认。 */
function Balance({ session, company, onCompany }: Pick<Props, "session" | "company" | "onCompany">) {
  const [step, setStep] = useState<"closed" | "check" | "show">("closed");
  const close = () => setStep("closed");
  useEffect(() => {
    const verify = () => {
      if (document.hidden) close();
    };
    document.addEventListener("visibilitychange", verify);
    window.addEventListener("pagehide", close);
    return () => {
      document.removeEventListener("visibilitychange", verify);
      window.removeEventListener("pagehide", close);
    };
  }, [session.startedAt]);
  if (step === "show") return <section class="card">
    <strong>平衡练习只做一次，做过的不用重复</strong>
    <p>喝了酒的当天不做平衡练习。不适立即停下，安全后再记录。陪护人离开或情况有变化时先停下，收起后重新核对。吃力按成品退回。</p>
    {company !== "family" && <p>没有家人在旁，本次跳过上下台阶。</p>}
    <button class="btn" onClick={close}>收起平衡练习</button>
    {session.course.coaching!.seniorGuide!.balance!.map(line => <p key={line}>{line}</p>)}
  </section>;
  return <>
    <p class="issue warning">喝了酒的当天不做平衡练习。</p>
    <button class="btn" onClick={() => setStep("check")}>平衡练习前核对</button>
    {step === "check" && <SeniorCheck course={session.course} stage="balance" previous={company} onCancel={close}
      onReady={mode => {
        if (document.hidden || changedDay(session.startedAt)) return close();
        onCompany(mode);
        setStep("show");
      }} />}
  </>;
}

export function DoneView({ session, dayChanged, company, onCompany, form, onForm, onDone, delivery, loadBlocked }: Props) {
  const { feeling, symptoms, note, perItem } = form;
  const setFeeling = (f: Feeling) => onForm({ ...form, feeling: f });
  const setSymptoms = (x: DoneForm["symptoms"]) => onForm({ ...form, symptoms: x });
  const setNote = (x: string) => onForm({ ...form, note: x });
  const setPerItem = (x: Record<number, ItemNote>) => onForm({ ...form, perItem: x });
  const anySymptom = symptoms.pain || symptoms.dizzy || symptoms.chest;
  const units = unitsOf(session.course);
  // 跟练页关掉以后焦点落到标题上（读屏从这里接着读）
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [session]);
  // 动作顺序和时间轴的 itemIndex 一致：按 blocks、items 的先后展开
  const rows = session.course.blocks.flatMap((b) => b.items.map((it) => ({ it, planned: b.kind === "circuit" ? b.rounds : it.sets ?? 1 })));
  const gym = /健身房/.test(session.course.source.product);
  const set = (i: number, patch: Partial<ItemNote>) => setPerItem({ ...perItem, [i]: { ...perItem[i], ...patch } });
  const secs = Math.max(0, Math.round((session.endedAt.getTime() - session.startedAt.getTime()) / 1000));
  const allCircuit = units.length > 0 && units.every((u) => u === "轮");
  const setsDone = rows.reduce((n, r, i) => n + Math.min(r.planned, session.setsDone[i] ?? 0), 0);
  const setsPlanned = rows.reduce((n, r) => n + r.planned, 0);
  const src = session.course.source;
  // 只算开播时冻结的课程。旧浏览器没有 Web Crypto 时仍可带回不适，按已调整导入。
  const [hash, setHash] = useState<string | null>(null);
  useEffect(() => {
    if (!session.course.source.offlineId) return;
    let active = true;
    void (async () => {
      try {
        const bytes = new TextEncoder().encode(playbackText(session.course));
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        if (active) setHash(Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join(""));
      } catch {
        if (active) setHash("");
      }
    })();
    return () => { active = false; };
  }, [session.course]);
  const pending = !!src.offlineId && hash === null;
  const blob = () => sessionRecord(session.course, { ...session, playbackHash: hash || undefined,
    edited: session.edited || hash === "", feeling, symptoms, note, perItem });
  const part = session.course.coaching?.part;
  const expired = dayChanged && session.course.age === "a65";
  const allSets = !session.manualOnly && setsDone === setsPlanned;
  const canReviewNext = session.completed && !anySymptom && !expired && !session.stopReason;
  const follow = session.course.offlineFollow;
  const followWarning = followNotice(session.course);
  const manual = session.course.coaching?.manualAlternate || session.course.coaching?.manualStand || session.course.coaching?.seniorGuide;
  const title = !session.completed ? "这次先练到这里"
    : part && part.of > 1 ? `第 ${part.n}／${part.of} 部分播放结束`
    : manual || follow?.length || followWarning ? "自动播放结束" : "播放结束，请核对本次练习";
  const { sending, checking } = delivery;
  const discard = useRef<HTMLDialogElement>(null);
  const deliver = (share: boolean) => {
    if (!pending) void delivery.send(share, blob, recordName(session));
  };

  return (
    <div class="page with-dock" data-done>
      {loadBlocked && <p role="alert" class="issue warning">请先处理本次练习记录，再载入其他课程。</p>}
      {hash === "" && <p class="issue warning">浏览器无法核对课程内容。仍可保存，不作加量依据。</p>}
      <section style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ width: 52, height: 52, borderRadius: 18, background: "var(--accent-soft)", display: "flex", alignItems: "center", justifyContent: "center" }}>
          <Check size={28} color="var(--accent)" />
        </div>
        <div>
          <h1 class="h1" style={{ fontSize: 30, outline: "none" }} ref={heading} tabIndex={-1}>{title}</h1>
          {!anySymptom && session.course.age === "a65" && <SafetyNotice age={session.course.age} />}
          {session.stopReason && <p class="issue warning" role="status">{session.stopReason}</p>}
          {expired && !session.stopReason && <p class="issue warning" role="status">设备日期已变，原课不再继续。仍可下载本次记录。</p>}
          {canReviewNext && !allSets && <p>还有未计入的组或轮，请按实际练习情况核对记录。</p>}
          {canReviewNext && allSets && part && part.of > 1 &&
            (part.n < part.of && dayChanged
              ? <p class="issue warning">原训练日已过。请核对并下载本次记录，不再接着练前一天的课。</p>
              : <p>各部分需当天按顺序练完，合计算一次训练。{part.n < part.of && "请先核对本部分记录和余项，再按原安排打开下一部分。"}</p>)}
          {!!follow?.length && <>
            <p>这里只统计自动跟练。另做项目已做过的不用重复。</p>
            <details class="card" data-follow key={canReviewNext ? "next" : "history"}>
              <summary>{canReviewNext ? "查看另做项目的顺序和用量" : "原安排，仅供核对"}（{follow.length} 项）</summary>
              <FollowItems course={session.course} edited={session.edited} />
            </details>
          </>}
          {followWarning && <p data-follow-notice>{followWarning}</p>}
          {canReviewNext && hasBalance(session.course) &&
            <Balance session={session} company={company} onCompany={onCompany} />}
          {session.course.coaching?.manualStand && <p>这里只统计自动跟练。坐站起按实际情况告诉复盘的人，已做过的不用重复。</p>}
          {session.course.coaching?.manualAlternate && <p>这里只统计自动跟练部分。手动肩点不写进记录，做过的不用重复。</p>}
          {canReviewNext && session.course.coaching?.manualAlternate?.at === rows.length &&
            <ManualCounter course={session.course} paused={false} finished />}
          <div class="eyebrow" data-record-course style={{ fontSize: 14, marginTop: 2, overflowWrap: "anywhere" }}>
            {courseDisplay(session.course).label}{src.plan && ` · 第 ${src.week} 周`}
          </div>
        </div>
        <div class="stats">
          <div><b>{`${String(Math.floor(secs / 60)).padStart(2, "0")}:${String(secs % 60).padStart(2, "0")}`}</b><span>用时</span></div>
          <div><b>{setsDone}<small style={{ fontSize: 14, color: "var(--ink-2)" }}> / {setsPlanned}</small></b><span>{allCircuit ? "轮" : "组"}</span></div>
          <div><b>{session.manualOnly ? 0 : rows.length}</b><span>{session.manualOnly ? "个已播放动作" : "个动作"}</span></div>
        </div>
      </section>

      <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <h2 class="h2">整体感受</h2>
        <div class="choice" role="group" aria-label="整体感受" data-feeling>
          {(["轻松", "正好", "吃力"] as Feeling[]).map((f) => <button key={f} type="button" aria-pressed={feeling === f} onClick={() => setFeeling(f)}>{f}</button>)}
        </div>
      </section>

      <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <h2 class="h2">练的时候有没有这些情况</h2>
        <div class="choice symptom" role="group" aria-label="不适">
          {SYMPTOMS.map(([k, t]) => (
            <button key={k} type="button" data-symptom={k} aria-pressed={symptoms[k]} onClick={() => setSymptoms({ ...symptoms, [k]: !symptoms[k] })}>{t}</button>
          ))}
        </div>
        {anySymptom && <SafetyNotice age={session.course.age} report />}
      </section>

      {!session.manualOnly && <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div>
          <h2 class="h2">每个动作（可不填）</h2>
          <div class="note" style={{ marginTop: 2 }}>第 1–2 周找级：照计划原话选最接近的一句，下次训练按它调一级；升级后做不到下限，勾"当场退回"，下次用原来那一级。</div>
        </div>
        {rows.map(({ it }, i) => (
          <div class="card" key={i} data-item={i} style={{ display: "flex", flexDirection: "column", gap: 8, padding: 12, borderRadius: 18 }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <b style={{ fontSize: 16 }}>{it.name}</b>
              <span class="note num">{Math.min(rows[i].planned, session.setsDone[i] ?? 0)} / {rows[i].planned} {units[i] ?? "组"}</span>
            </div>
            <div class="options" role="group" aria-label={`${it.name} 的感受`}>
              {FEELS.map((f) => {
                const on = perItem[i]?.feel === f;
                return <button key={f} type="button" aria-pressed={on} onClick={() => set(i, { feel: on ? undefined : f })}><i />{f}</button>;
              })}
            </div>
            <div class="row">
              {gym && (
                <label class="field" style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>还能做几下
                  <input aria-label={`${it.name} 还能做几下`} type="number" min={0} max={30} style={{ width: 90 }} value={perItem[i]?.spare ?? ""}
                    onInput={(e) => set(i, { spare: e.currentTarget.value === "" ? undefined : Math.max(0, Math.min(30, Math.round(Number(e.currentTarget.value)))) })} />
                </label>
              )}
              <label class="check" style={{ justifyContent: "flex-start", minHeight: 44 }}>
                <input type="checkbox" aria-label={`${it.name} 当场退回`} checked={!!perItem[i]?.reverted} onChange={(e) => set(i, { reverted: e.currentTarget.checked })} />当场退回
              </label>
            </div>
          </div>
        ))}
      </section>}

      <label class="field"><span>备注（可不填）</span>
        <textarea rows={2} maxLength={500} value={note} onInput={(e) => setNote(e.currentTarget.value)} aria-describedby="note-hint" />
        <span class="note" id="note-hint">不写病名、用药、血压体重数字。</span>
      </label>

      <div class="dock done-dock">
        {delivery.message && <div role="status" class="note">{delivery.message}</div>}
        <div class="row" style={{ flexWrap: "nowrap", width: "100%" }}>
          <button class="btn primary big" data-save-record disabled={pending || sending} onClick={(e) => { if (e.detail < 2) deliver(false); }}>{checking ? "重新下载" : "下载练习记录"}</button>
          <button class="icon-btn big" aria-label="分享练习记录" data-share-record disabled={pending || sending} onClick={(e) => { if (e.detail < 2) deliver(true); }}><Share size={22} /></button>
        </div>
        <div class="row" style={{ justifyContent: "space-between", width: "100%", flexWrap: "nowrap" }}>
          {sending ? <button class="btn" onClick={delivery.stopWaiting}>停止等待</button> : checking
            ? <button class="btn" data-close-record onClick={onDone}>已核对，返回今天</button>
            : <span class="note">记录只发给自己，不要发到群里。关闭本页前请先下载或分享。</span>}
          <button class="btn danger" style={{ flex: "none" }} disabled={sending} onClick={() => discard.current?.showModal()}>不记录</button>
        </div>
      </div>
      <dialog class="discard-record" ref={discard} aria-labelledby="discard-title" aria-describedby="discard-warning">
        <h2 class="h2" id="discard-title">放弃本次练习记录？</h2>
        <p id="discard-warning">将清除本页的练习记录和填写内容，无法找回。已下载或分享的文件不受影响。</p>
        <div class="row">
          <button class="btn primary" onClick={() => discard.current?.close()}>继续填写</button>
          <button class="btn danger" onClick={onDone}>确认放弃</button>
        </div>
      </dialog>
    </div>
  );
}
