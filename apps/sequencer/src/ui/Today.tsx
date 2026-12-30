// 今天的课：这节课的概要、"这节课怎么走"、每个动作（点开看原文）、开始按钮；没课程时是导入页。
import type { ComponentChildren } from "preact";
import { coursePreview } from "../figure/guide.ts";
import { GuidePreview } from "./GuidePreview.tsx";
import { FollowItems } from "./FollowItems.tsx";
import { itemSpec, usableClip, type Course, type CourseItem, type Issue, type MotionClip, type Timeline } from "@yangxia/course-core";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { exportedLabel } from "../live/embedded.ts";
import { ADJUSTED_MEDIA, courseDisplay, followNotice } from "../live/course-display.ts";
import type { FigurePlayer } from "../figure/player.ts";
import { Chevron, Clock, Download, File, Info, Play } from "./icons.tsx";
import { hasBalance, SENIOR_MEDIA } from "./SeniorCheck.tsx";
import { ManualInstructions } from "./ManualAlternate.tsx";
import { StandInstructions } from "./ManualStand.tsx";
import { BreathingLesson } from "./BreathingLesson.tsx";
import { SafetyNotice } from "./SafetyNotice.tsx";

interface Props {
  course: Course | null;
  timeline: Timeline | null;
  clips: Record<string, MotionClip>;
  figures: FigurePlayer;
  /** 当前课程这一轮动图预载是否已结束。单项仍可能没有可用画面。 */
  figuresReady: boolean;
  issues: Issue[];
  notice: string;
  alternateVoiceHint: string;
  breathWarning: string;
  speechNotice?: ComponentChildren;
  figureIssue: string;
  edited: boolean;
  dragOver: boolean;
  busy: boolean;
  /** 课程包打开的：导出日期（没写是 ""）；不是课程包是 null */
  packagedOn: string | null;
  previewVersion: string | null;
  onStart: () => void;
  onExport: () => void;
  onReadFile: (f: File | null) => void;
  onSample: () => void;
  onLibrary: () => void;
}

/** 打开选择框时就放弃未读完的文件。取消选择保留当前已显示的课程。 */
function CourseFile({ onReadFile }: Pick<Props, "onReadFile">) {
  return <input type="file" accept=".json,.html,application/json,text/html" style={{ display: "none" }} data-input="course"
    onClick={() => onReadFile(null)} onCancel={() => onReadFile(null)}
    onChange={e => {
      const file = e.currentTarget.files?.[0];
      e.currentTarget.value = "";
      onReadFile(file ?? null);
    }} />;
}

const minutes = (s: number) => Math.max(1, Math.round(s / 60));

/** 动作的节奏标签：下放吸气、发力呼气（成品的通用规矩），停顿另标；计时动作照时间轴的口令"呼 2 秒、吸 2 秒"。 */
function tempoTags(it: CourseItem): { text: string; cls: string }[] {
  if (it.mode === "timed" || !it.tempo) return [{ text: "呼 2 秒", cls: "exhale" }, { text: "吸 2 秒", cls: "inhale" }];
  const t = it.tempo;
  if (it.mode === "alternating") return [{ text: `伸 ${t.up} 秒 · 呼`, cls: "exhale" }, { text: `收 ${t.down} 秒 · 吸`, cls: "inhale" }];
  const down = { text: `下 ${t.down} 秒 · 吸`, cls: "inhale" };
  const up = { text: `起 ${t.up} 秒 · 呼`, cls: "exhale" };
  const hold = (n?: number) => (n ? [{ text: `停 ${n} 秒`, cls: "" }] : []);
  return t.start === "down" ? [down, ...hold(t.bottom), up] : [up, ...hold(t.top), down];
}

/** 动作的小图：动图里这个动作的起始姿势；没有动图就是简笔图标。 */
function Thumb({ course, item, clips, figures, ready }: { course: Course; item: CourseItem; clips: Record<string, MotionClip>; figures: FigurePlayer; ready: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [painted, setPainted] = useState(false);
  const clip = ready ? usableClip(course, item, clips) : null;
  // 相同位置会复用组件。换课先撤下画布，实际画完本项起始姿势才替换占位图。
  useLayoutEffect(() => {
    const c = ref.current;
    if (!c || !clip || !item.figure) return setPainted(false);
    try {
      const g = c.getContext("2d");
      if (!g) return setPainted(false);
      g.clearRect(0, 0, c.width, c.height);
      const frame = item.mode === "timed" ? clip.hold ?? 0 : clip.phases?.[item.tempo!.start]?.[0] ?? 0;
      const img = figures.frame(item.figure, frame);
      if (!img) return setPainted(false);
      const k = Math.min(c.width / img.width, c.height / img.height);
      g.drawImage(img, (c.width - img.width * k) / 2, (c.height - img.height * k) / 2, img.width * k, img.height * k);
      setPainted(true);
    } catch {
      // 画布或图片暂不可用，保留动作名称和原文。
      setPainted(false);
    }
  }, [clip, item, figures]);
  return <>
    {clip && <canvas ref={ref} width={272} height={272} hidden={!painted} aria-hidden="true" />}
    {(!clip || !painted) && <svg width="44" height="44" viewBox="0 0 64 64" fill="none" stroke="var(--ink-2)" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <line x1="10" y1="56" x2="54" y2="56" stroke="#B5AE9F" stroke-width="2" /><circle cx="32" cy="12" r="5" /><polyline points="32,18 32,36 22,55" /><polyline points="32,36 42,55" /><polyline points="20,26 44,26" />
    </svg>}
  </>;
}

export function Today(p: Props) {
  const { course, timeline } = p;
  if (!course || !timeline) {
    return (
      <div class="page">
        <div>
          <div class="eyebrow">养夏 · 跟练</div>
          <h1 class="h1">今天练什么？</h1>
        </div>
        <div class={`drop ${p.dragOver ? "over" : ""}`}>
          <File size={36} color="var(--accent)" />
          <div style={{ fontSize: 16, color: "var(--ink)" }}>把 agent 给你的课程文件（.json 或课程包 .html）拖到这里</div>
          <div class="row" style={{ justifyContent: "center" }}>
            <label class="btn primary">选择课程文件
              <CourseFile onReadFile={p.onReadFile} />
            </label>
            <button class="btn" onClick={p.onSample}>载入样例课程</button>
            <button class="btn" onClick={p.onLibrary}>从方案库载入</button>
          </div>
        </div>
        {p.notice && <p class="status-line" role="status">{p.notice}</p>}
        {p.figureIssue && <p class="status-line" role="status" data-figure-issue>{p.figureIssue}</p>}
        <p class="disclaimer"><Info size={16} color="var(--warn)" /><span>课程按养夏计划模板生成，计划未经专业审核，不是医学建议，不能替代医生的判断。练的时候疼、头晕、胸闷，马上停下。</span></p>
      </div>
    );
  }

  const src = course.source;
  const preview = coursePreview(course, p.previewVersion);
  const items = course.blocks.flatMap((b) => b.items.map((it) => ({ it, total: b.kind === "circuit" ? b.rounds : it.sets ?? 1, circuit: b.kind === "circuit" })));
  const { title, details, needsReview, adjusted, phase } = courseDisplay(course);
  const followWarning = followNotice(course);
  const product = src.product.replace(/岁-/, " 岁");
  const eyebrow = [src.plan ? "今天" : "手写课程", phase && src.segment ? product.replace(/（稳定期）$/, "") : product,
    src.segment ? `${phase}第 ${src.segment} 段` : "", src.plan && `第 ${src.week} 周`].filter(Boolean).join(" · ");
  const comp = timeline.stages.map((s, i) => {
    const start = timeline.events[s.firstEventIdx]?.time ?? 0;
    const next = timeline.stages[i + 1];
    const end = next ? timeline.events[next.firstEventIdx]?.time ?? timeline.totalDuration : timeline.totalDuration;
    return { id: s.id, cls: s.id.endsWith("-prep") ? "prep" : s.isRest ? "rest" : "act", w: Math.max(0.5, end - start) };
  });

  return (
    <div class="page with-dock">
      <div class="today">
        <SafetyNotice age={course.age} compact />
        <div class="today-main">
          <section style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div class="eyebrow">{eyebrow}</div>
            <h1 class="h1" style={{ overflowWrap: "anywhere" }}>{title}</h1>
            {details && <div class="eyebrow" data-course-details>{details}</div>}
            {course.age === "a13" && <p class="issue warning">练前先核对当天状态。今天撞过头就不练，告诉家长，按成品核对就医和恢复要求。天热时别照整量练，请到新版安卓端「今天」核对能否少做一组。</p>}
            {needsReview && <details class="note" style={{ overflowWrap: "anywhere" }}>
              <summary>查看原资料</summary>原文件课名「{course.name}」。请先核对原安排。
            </details>}
            <div class="meta">
              <span><Clock size={16} />自动跟练约 {minutes(timeline.totalDuration)} 分钟</span>
              <span>{items.length} 个动作</span>
              {p.packagedOn !== null && <span data-packaged>课程包{p.packagedOn ? ` · ${exportedLabel(p.packagedOn)}导出` : ""}</span>}
            </div>
          </section>


          <section class="today-order" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {p.speechNotice}
            <div class="eyebrow">自动跟练顺序</div>
            <div class="compbar" aria-label="开头准备、每组和中间的休息，按时长排开">
              {comp.map((c) => <div key={c.id} class={c.cls} style={{ flex: c.w }} />)}
            </div>
            <div class="legend">
              <span><i style={{ background: "var(--accent)" }} />练</span>
              <span><i style={{ background: "var(--line)" }} />休息</span>
              <span><i style={{ background: "#B9CFC2" }} />准备</span>
            </div>
          </section>

          {items.some(({ it }) => it.alternate) && <p class="note">左右交替时，先看清从哪边开始，每做一次换一边。{p.alternateVoiceHint}</p>}
          {followWarning && <p class="note" data-follow-notice>{followWarning}{!course.offlineFollow &&
            "没有离线导出编号的记录须逐份核对归属，不作加量依据。"}</p>}
          {course.offlineFollow?.length ? <section class="card" data-follow>
            <h2 class="h2">照成品另做</h2>
            <p>以下项目不在自动跟练和计组里。先核对顺序和用量，需要时自行暂停，注明跳过的不用补做。</p>
            <FollowItems course={course} edited={p.edited} />
            {course.offlineFollow.some(f => f.name === "俯卧 YTW") &&
              <GuidePreview key={preview} name="ytw" accepted={preview} course={course} />}
          </section> : null}
          <BreathingLesson course={course} />
          {p.breathWarning && <p class="issue warning" data-breath-warning>{p.breathWarning}</p>}
          {course.coaching?.manualStand && <div class="card"><StandInstructions course={course} /></div>}
          {hasBalance(course) && <p class="note">力量之后的平衡练习只做一次。播放结束后先核对最新情况和陪护，再看本次做法。</p>}
          {course.coaching?.manualAlternate && <div class="card">
            <ManualInstructions course={course} />
            <GuidePreview key={preview} name="shoulder-tap" accepted={preview} course={course} />
          </div>}
          {course.age === "a65" && <p class="note">{SENIOR_MEDIA}</p>}
          {adjusted && <p class="note">{ADJUSTED_MEDIA}</p>}
          <div class="dock">
            <button class="btn primary big" data-start disabled={p.busy} onClick={p.onStart}><Play size={20} />开始跟练</button>
            {course.age !== "a65" && !adjusted && <button class="icon-btn big" aria-label="导出视频、音频、字幕" data-open-export onClick={p.onExport}><Download size={22} /></button>}
          </div>

          {p.notice && <p class="status-line" role="status">{p.notice}</p>}
          {p.figureIssue && <p class="status-line" role="status" data-figure-issue>{p.figureIssue}</p>}
          {p.edited && <p class="issue warning">已手动修改，记录不作加量依据。交给 agent 前请重新检查。</p>}
          {p.issues.filter((i) => i.level === "warning").map((i, k) => <p key={k} class="issue warning">{i.path || "课程"}：{i.message}</p>)}
          <p class="disclaimer"><Info size={16} color="var(--warn)" /><span>计划未经专业审核，不是医学建议，不能替代医生的判断。练的时候疼、头晕、胸闷，马上停下。</span></p>
          <div class="row">
            <label class="btn">换一节课
              <CourseFile onReadFile={p.onReadFile} />
            </label>
            <span class="note">也可以把课程文件拖进来</span>
          </div>
        </div>

        <section class="today-side">
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
            <h2 class="h2">今天练什么</h2>
            <span class="note">点开看原文</span>
          </div>
          <div class="moves">
            {items.map(({ it, total }, i) => (
              <details class="move" key={i} data-move={i}>
                <summary>
                  <div class="thumb"><Thumb course={course} item={it} clips={p.clips} figures={p.figures} ready={p.figuresReady} /></div>
                  <div class="body">
                    <div class="name">{it.name}</div>
                    <div class="spec">{itemSpec(it, total)}{it.rest ? ` · 休息 ${it.rest} 秒` : ""}</div>
                    <div class="tags">{tempoTags(it).map((t, k) => <span key={k} class={`tag ${t.cls}`}>{t.text}</span>)}</div>
                  </div>
                  <span class="chev"><Chevron size={18} /></span>
                </summary>
                <div class="quotes">
                  {it.quote.map((q, k) => <div class="quote" key={k}>{q}</div>)}
                  {it.exercise === "dead-bug" && <GuidePreview key={preview} name="dead-bug" accepted={preview} course={course} />}
                  {!src.plan && <div class="note">手写课程：原文不经检查。</div>}
                </div>
              </details>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

