// 时间轴：课程 → 一串带时间的事件（打点、报数、领呼、字幕、画面文字）。
// 计时规则照原版编排器的 buildTimeline 移植（开头倒数、组间休息、换项、最后三次、计时动作的 4 秒呼吸循环），
// 不读页面，只吃课程数据和播放设置。新增：每侧、循环、按人群的提示语、以秒为单位的节奏。
import type { MotionSpan } from "./figure-motion.ts";
import { separateGroupEndings, speechMode, type SpeechMode } from "./speech.ts";
import { settingsOf } from "./settings.ts";
import { explainSeconds, explainText } from "./explain.ts";
import { repBeats } from "./tempo.ts";
import type { Age, Course, CourseItem, PlaybackSettings } from "./types.ts";
import { estimateVoiceSeconds } from "./voice.ts";

/**
 * 跟练画面要用的结构化字段（v2 第一轮审查 P1-10）：网页、安卓的跟练页只读这些字段，
 * 不再从显示文字（display、label、breathText、tag）里用正则判断吸呼、左右侧、数到第几、倒数几秒。
 */
export interface EventView {
  /** 这一拍按呼吸提示文字是吸还是呼（领呼按引号里的字）；"均匀呼吸""自然呼吸"这类不分的为 null。 */
  breath: "inhale" | "exhale" | null;
  /** 这一拍是领呼（说"吸""呼"）。 */
  lead: boolean;
  /** 按次动作：这一拍在一次动作里是哪一段（下放、发力、顶点停、底部停）；报数那一拍为 null。 */
  tempo: "down" | "up" | "top" | "bottom" | null;
  /** 按次动作：画面上的"第几次 / 一共几次"。 */
  rep: { n: number; of: number } | null;
  /** 计时动作还剩几秒（做完那一拍是 0）；休息还剩几秒（最后 3 秒的倒数除外）。 */
  secLeft: number | null;
  /** 这段休息一共几秒（4 秒以上的休息；更短的为 null）。 */
  restTotal: number | null;
  /** 准备、休息末尾的倒数 3、2、1。 */
  count: number | null;
  /** 每侧动作做的是哪一侧；换边那一拍是换到的那一侧。 */
  side: "左侧" | "右侧" | "左腿配右手" | "右腿配左手" | null;
  /** 换边那一拍（不休息）。 */
  sideSwitch: boolean;
  /** 计时动作做完那一拍。 */
  done: boolean;
  /** 阶段 9：开头的呼吸练习——这一口是吸还是呼、第几次、一共几次、这一口还剩几秒。 */
  practice: { phase: "inhale" | "exhale"; n: number; of: number; secLeft: number } | null;
  /** 阶段 9：讲解——讲的是第几个动作（要领卡从课程里按下标读）、这一段还剩几秒、一共几秒。 */
  explain: { itemIndex: number; secLeft: number; total: number } | null;
}

/**
 * 呼吸提示文字里是吸还是呼。领呼写成 `🗣️ 领呼"吸"`，按引号里的字算（"领呼"本身带"呼"）；
 * "均匀呼吸""自然呼吸""别把气停住"这类不分。只在生成时间轴时用一次，写进 view.breath。
 */
export function breathOf(text: string): "inhale" | "exhale" | null {
  const lead = /领呼"(吸|呼)"/.exec(text);
  if (lead) return lead[1] === "吸" ? "inhale" : "exhale";
  if (/均匀|自然|别把气停住/.test(text)) return null;
  const inhale = text.includes("吸");
  const exhale = text.includes("呼");
  return inhale && !exhale ? "inhale" : exhale && !inhale ? "exhale" : null;
}

const NO_VIEW: Omit<EventView, "breath"> = { lead: false, tempo: null, rep: null, secLeft: null, restTotal: null, count: null, side: null, sideSwitch: false, done: false, practice: null, explain: null };

export type CueType = "intro-cue" | "count-321" | "count-go" | "up" | "sub" | "hold" | "rep" | "rest-tick" | "side-switch" | "none";

export interface TimelineEvent {
  time: number;
  beatDur: number;
  bpm: number;
  cueType: CueType;
  style: PlaybackSettings["sound"];
  state: "prep" | "action" | "rest" | "breathing" | "explain";
  display: string;
  tag: string;
  label: string;
  breathText: string;
  srtText: string | null;
  voice: string | null;
  voiceVolScale: number;
  voiceOffset: number;
  /** 组间完成词与末次数字同属一个事件，delay 从第一声起点算秒。 */
  voice2?: { text: string; tokens: string[]; delay: number };
  /** 领呼时的原计数拍，只显示所属次数，不念数字。 */
  screenCount?: number;
  breathPluck: { direction: "inhale" | "exhale"; isRestPhase: boolean } | null;
  isLastThree: boolean;
  isSetFinalRep: boolean;
  isCountJumpBeat: boolean;
  isTimedMode?: boolean;
  timedProgressRatio?: number;
  timedNextRatio?: number;
  dotIdx: number;
  totalDots: number;
  barProgress: number;
  setProgress: number;
  actionBeatIdx?: number;
  phaseGroup: string;
  itemIndex: number;
  /** 跟练画面用的结构化字段。 */
  view: EventView;
  /**
   * 阶段 9：有系统语音时念的原文（呼吸练习开头念模板原文、讲解开头念要领卡）；不进 voice（离线词表说不出）。
   * 只在一段的第一拍有。
   */
  narration?: string | null;
}

export interface Stage {
  id: string;
  label: string;
  isRest: boolean;
  firstEventIdx: number;
}

export interface Timeline {
  events: TimelineEvent[];
  stages: Stage[];
  totalDuration: number;
  /** 动作示意动图：每段时间显示什么，从 0 秒连到结束，不影响 events。 */
  motion: MotionSpan[];
}

export interface TimelineOptions {
  settings?: Partial<PlaybackSettings>;
  /** 只允许在带新版标记的普通课上切换，培训仍锁定。 */
  speech?: SpeechMode;
  /** 分开播时本机各独立片段的实际时长。与原时钟、旧合读的估长分开。 */
  speechDuration?: (text: string) => number;
  /** 一句语音的真实时长（秒）；编排器传合成波形的长度，不传就估算。 */
  voiceDuration?: (text: string) => number;
  /** 只给和原版比对的测试用：保留旧结束词，报数那一拍不拼呼吸口令。 */
  legacy?: boolean;
}

interface Segment {
  item: CourseItem;
  itemIndex: number;
  set: number;
  setTotal: number;
  circuit: boolean;
  restAfter: number;
  /** 这一段之前要讲解的动作（下标）：逐个动作的第 1 组前讲它自己；循环第 1 轮第一个动作前把整块讲一遍。 */
  explainBefore: number[];
}

function alternatingSide(item: CourseItem, n: number): EventView["side"] {
  if (!item.alternate) return null;
  return (item.alternate.first === "leftLeg") === (n % 2 === 1) ? "左腿配右手" : "右腿配左手";
}

const totalReps = (item: CourseItem) => (item.reps ?? 1) * (item.mode === "alternating" ? 2 : 1);

export function itemSpec(item: CourseItem, setTotal: number): string {
  if (item.mode === "alternating") {
    return `${setTotal}组 · 每组左右交替，每侧 ${item.reps} 次，共 ${totalReps(item)} 次 · 先${alternatingSide(item, 1)}`;
  }
  const side = item.perSide ? "每侧" : "";
  return item.mode === "timed" ? `${setTotal}组×${side}${item.duration}秒` : `${setTotal}组×${side}${item.reps}次`;
}

function segmentsOf(course: Course): { segments: Segment[]; items: CourseItem[] } {
  const items: CourseItem[] = [];
  const segments: Segment[] = [];
  for (const block of course.blocks) {
    if (block.kind === "sets") {
      for (const item of block.items) {
        const itemIndex = items.push(item) - 1;
        const total = item.sets ?? 1;
        for (let s = 1; s <= total; s++) segments.push({ item, itemIndex, set: s, setTotal: total, circuit: false, restAfter: item.rest, explainBefore: s === 1 ? [itemIndex] : [] });
      }
    } else {
      const base = items.length;
      items.push(...block.items);
      for (let r = 1; r <= block.rounds; r++) {
        block.items.forEach((item, k) => {
          const lastOfRound = k === block.items.length - 1;
          const restAfter = lastOfRound && r < block.rounds ? (block.restBetweenRounds ?? item.rest) : item.rest;
          segments.push({ item, itemIndex: base + k, set: r, setTotal: block.rounds, circuit: true, restAfter,
            explainBefore: r === 1 && k === 0 ? block.items.map((_, j) => base + j) : [] });
        });
      }
    }
  }
  if (segments.length) segments[segments.length - 1] = { ...segments[segments.length - 1], restAfter: 0 };
  return { segments, items };
}

export function buildTimeline(course: Course, opts: TimelineOptions = {}): Timeline {
  const st = settingsOf(course, opts.settings);
  const speech = speechMode(course, opts);
  const voiceDur = opts.voiceDuration ?? estimateVoiceSeconds;
  const age: Age = course.age;
  const { segments, items } = segmentsOf(course);
  const totalItems = items.length;
  const style = st.sound;
  const bpm = st.bpm;
  const beatDur = 60 / bpm;
  const countdownStepDur = Math.max(beatDur, 1.08);
  const bVol = st.breathVolume / 100;
  const leadAll = st.breathLead === "all";
  const leadN = st.breathLead === "all" ? Infinity : st.breathLead;
  // 交替做完时报的是刚收回的那一侧，领呼与否以实际报数归属判断。
  const screenOnly = (n: number) => speech === "separate" && n > 0 &&
    (course.coaching?.training === true || n <= leadN);
  const afterPluck = st.breathAfter === "pluck";
  /** 报数和呼吸口令落在同一拍：拼成"十二，吸"；兼容开关、不是纯数字、这一拍放不下就不拼。 */
  const compose = (main: string, word: string, dur: number): string | null => {
    if (opts.legacy || speech || !/^\d+$/.test(main)) return null;
    const text = `${main}，${word}`;
    return voiceDur(text) <= dur - 0.05 ? text : null;
  };
  const unit = (seg: Segment) => (seg.circuit ? "轮" : "组");
  // 阶段 9：培训期的呼吸练习、讲解、按秒数的动作逐项下限
  const co = course.coaching;
  // 带手动坐站起的部分在卡上先完成呼吸练习。后续部分没有这张卡，仍由时间轴领做。
  const practice = co?.manualStand ? undefined : co?.breathing;
  const explain = co?.explain;
  const timedFloor = co?.timedFloor === "pluck";
  const explainable = (i: number) => !!explain && !!items[i]?.cues;

  const events: TimelineEvent[] = [];
  const stages: Stage[] = [];
  let t = 0.08;
  let actionBeatCounter = 0;

  const push = (ev: Omit<TimelineEvent, "setProgress" | "style" | "bpm" | "view"> & { bpm?: number; view?: Partial<EventView> }) => {
    const view: EventView = { ...NO_VIEW, breath: breathOf(ev.breathText), ...ev.view };
    events.push({ style, bpm, setProgress: 0, ...ev, view } as TimelineEvent);
  };
  const motion: MotionSpan[] = [];
  const addMotion = (span: MotionSpan) => {
    if (span.end <= span.start) return;
    const last = motion[motion.length - 1];
    if (last?.kind === "phase" && span.kind === "phase" && last.phase === span.phase && last.itemIndex === span.itemIndex && last.end === span.start) last.end = span.end;
    else motion.push(span);
  };

  /**
   * 开头的呼吸练习：按模板写的秒数走，不受"领几次"和下限影响；口令只用离线词表念得出的"吸""呼"，
   * 关了语音报数的改成每口开头响提示音；模板原文放在第一拍的 narration（有系统语音时念），
   * 模板发布的呼吸练习提醒（头晕就停）接在原文后面一起念（模板 r4："念不念跟原文一样"；不改呼吸练习的时长）。
   */
  const pushPractice = (itemIndex: number) => {
    if (!practice) return;
    const id = `ex-${itemIndex}-breath`;
    const from = t;
    stages.push({ id, label: "呼吸练习", isRest: false, firstEventIdx: events.length });
    for (let n = 1; n <= practice.count; n++) {
      for (const [phase, secs] of [["inhale", practice.inhale], ["exhale", practice.exhale]] as const) {
        const word = phase === "inhale" ? "吸" : "呼";
        const what = phase === "inhale" ? "吸气" : "呼气";
        for (let k = 0; k < secs; k++) {
          const head = k === 0;
          push({ time: t, beatDur: 1, cueType: head ? "up" : "sub", state: "breathing", display: `${secs - k}`,
            tag: `呼吸练习 · 第 ${n}/${practice.count} 次`, label: `${what} ${secs} 秒`,
            breathText: `${phase === "inhale" ? "🌬️" : "💨"} ${what} ${secs} 秒`,
            srtText: head ? `呼吸练习 · 第 ${n}/${practice.count} 次 · ${what} ${secs} 秒` : null,
            voice: head && st.voiceBake ? word : null, voiceVolScale: 1, voiceOffset: 0,
            breathPluck: head && !st.voiceBake ? { direction: phase, isRestPhase: false } : null,
            isLastThree: false, isSetFinalRep: false, isCountJumpBeat: head, dotIdx: k % 4, totalDots: 4,
            barProgress: Math.round(((k + 1) / secs) * 100), phaseGroup: id, itemIndex,
            view: { practice: { phase, n, of: practice.count, secLeft: secs - k } },
            ...(n === 1 && phase === "inhale" && head ? { narration: [practice.text, ...(practice.reminders ?? []).map((r) => r.text)].join("") } : {}) });
          t += 1;
        }
      }
    }
    addMotion({ kind: "pose", pose: "start", itemIndex, start: from, end: t, note: "ready" });
  };
  /** 讲解：每个动作一段，时长按字数（和拆分估算同一个算法）；要领卡从课程里读，念的原文放在第一拍的 narration。 */
  const pushExplain = (idxs: number[]) => {
    for (const i of idxs) {
      const it = items[i];
      if (!explain || !it?.cues) continue;
      const total = explainSeconds(it.cues, explain.charsPerSecond, explain.reminders);
      const text = explainText(it.cues, explain.reminders);
      const id = `ex-${i}-explain`;
      const from = t;
      stages.push({ id, label: `${i + 1}.讲解`, isRest: false, firstEventIdx: events.length });
      for (let k = 0; k < total; k++) {
        push({ time: t, beatDur: 1, cueType: k === 0 ? "intro-cue" : "none", state: "explain", display: `${total - k}s`,
          tag: `讲解 · ${it.name}`, label: `讲解：${it.name}`, breathText: "🌬️ 自然呼吸",
          srtText: k === 0 ? `【讲解 · ${it.name}】${text}` : null, voice: null, voiceVolScale: 1, voiceOffset: 0, breathPluck: null,
          isLastThree: false, isSetFinalRep: false, isCountJumpBeat: k === 0, dotIdx: k % 4, totalDots: 4,
          barProgress: Math.round(((k + 1) / total) * 100), phaseGroup: id, itemIndex: i,
          view: { explain: { itemIndex: i, secLeft: total - k, total } }, ...(k === 0 ? { narration: text } : {}) });
        t += 1;
      }
      addMotion({ kind: "preview", itemIndex: i, start: from, end: t, note: "explain" });
    }
  };

  segments.forEach((seg, segIdx) => {
    const { item, itemIndex } = seg;
    const exName = item.name;
    const exPrefix = totalItems > 1 ? `动作 ${itemIndex + 1}/${totalItems} · ${exName}` : exName;
    const isTimed = item.mode === "timed";
    const duration = item.duration ?? 30;
    const reps = totalReps(item);
    const alternate = item.mode === "alternating";
    const s = seg.set;
    const total = seg.setTotal;
    const u = unit(seg);
    const isVeryLast = segIdx === segments.length - 1;
    const playbackEnd = isVeryLast && !opts.legacy;
    const spec = itemSpec(item, total);

    // ---- 培训期：开头的呼吸练习、第一个动作（循环是整块）的讲解 ----
    if (segIdx === 0) {
      pushPractice(itemIndex);
      pushExplain(seg.explainBefore.filter(explainable));
    }

    // ---- 整套课程开头的预备倒计时 ----
    if (segIdx === 0 && st.preCountdown) {
      const group = `ex-${itemIndex}-prep`;
      const prepStart = t;
      stages.push({ id: group, label: "准备", isRest: false, firstEventIdx: events.length });
      push({ time: t, beatDur, cueType: "intro-cue", state: "prep", display: "PREP", tag: `${exPrefix} (第 1/${total} ${u}准备)`,
        label: `即将开始：${exName} (${spec})`, breathText: "🌬️ 自然呼吸", srtText: `【${exPrefix}】调整起始姿势 · 即将开始第 1/${total} ${u} (${spec})`,
        voice: "准备", voiceVolScale: 1, voiceOffset: 0.005, breathPluck: null, isLastThree: false, isSetFinalRep: false,
        isCountJumpBeat: true, dotIdx: 0, totalDots: 4, barProgress: 18, phaseGroup: group, itemIndex });
      t += 1.45;
      ["3", "2", "1"].forEach((num, idx) => {
        push({ time: t, beatDur, cueType: "count-321", state: "prep", display: num, tag: `${exPrefix} (倒计时)`,
          label: "收紧核心，倒计时准备", breathText: idx === 0 ? "🌬️ 吸气准备" : "⚡ 准备开始", srtText: `⏳ ${exName} · 倒计时 ${num}`,
          voice: num, voiceVolScale: 1, voiceOffset: -0.01, breathPluck: null, isLastThree: false, isSetFinalRep: false,
          isCountJumpBeat: true, dotIdx: idx, totalDots: 4, barProgress: (idx + 1) * 25, phaseGroup: group, itemIndex, view: { count: Number(num) } });
        t += countdownStepDur;
      });
      push({ time: t, beatDur, cueType: "count-go", state: "prep", display: "开始", tag: `${exPrefix} (开始)`,
        label: "开始", breathText: "🌬️ 吸气准备", srtText: `▶ ${exName} · 第 1 ${u}开始`, voice: "开始", voiceVolScale: 1, voiceOffset: 0,
        breathPluck: null, isLastThree: false, isSetFinalRep: false, isCountJumpBeat: true, dotIdx: 3, totalDots: 4, barProgress: 100,
        phaseGroup: group, itemIndex });
      t += 0.75;
      push({ time: t, beatDur, cueType: "none", state: "prep", display: isTimed ? `${duration}s` : `0 / ${reps}`, tag: `${exPrefix} (即将起拍)`,
        label: isTimed ? `马上开始 ${duration} 秒计时` : "马上开始第 1 次", breathText: "💨 准备呼气", srtText: null, voice: null,
        voiceVolScale: 1, voiceOffset: 0, breathPluck: null, isLastThree: false, isSetFinalRep: false, isCountJumpBeat: false,
        dotIdx: 3, totalDots: 4, barProgress: isTimed ? 100 : 0, phaseGroup: group, itemIndex });
      t += 0.85;
      addMotion({ kind: "pose", pose: "start", itemIndex, start: prepStart, end: t, note: "ready" });
    }

    const stageId = `ex-${itemIndex}-set-${s}`;
    stages.push({ id: stageId, label: totalItems > 1 ? `${itemIndex + 1}.${exName.slice(0, 2)}${isTimed ? "⏱" : "S"}${s}` : `第${s}${u}`,
      isRest: false, firstEventIdx: events.length });

    const sides: EventView["side"][] = item.perSide ? ["左侧", "右侧"] : [null];
    sides.forEach((side, sideIdx) => {
      const lastSide = sideIdx === sides.length - 1;
      const sideTxt = side ? ` · ${side}` : "";
      const setPrefix = `【${exPrefix} · 第${s}/${total}${u}${sideTxt}】`;
      if (sideIdx > 0) {
        push({ time: t, beatDur, cueType: "side-switch", state: "action", display: side!, tag: `${exPrefix} (换${side})`,
          label: `换${side}，不休息`, breathText: "🌬️ 自然呼吸", srtText: `${setPrefix}换${side}`, voice: null, voiceVolScale: 1, voiceOffset: 0,
          breathPluck: null, isLastThree: false, isSetFinalRep: false, isCountJumpBeat: true, dotIdx: 0, totalDots: 4, barProgress: 100,
          phaseGroup: stageId, itemIndex, view: { side: side as "左侧" | "右侧", sideSwitch: true } });
        addMotion({ kind: "pose", pose: "start", itemIndex, start: t, end: t + 2.0, note: "switch-side" });
        t += 2.0;
      }

      if (isTimed) {
        const halfSec = Math.floor(duration / 2);
        const timedStart = t;
        let holdPoint = 0;
        for (let secLeft = duration; secLeft >= 1; secLeft--) {
          const elapsed = duration - secLeft;
          const isLastFive = secLeft <= 5;
          const isLastThree = st.lastThreeBoost && secLeft <= 3;
          const isHalfway = duration >= 16 && secLeft === halfSec && secLeft > 5;
          const nearHalfway = duration >= 16 && Math.abs(secLeft - halfSec) <= 3 && halfSec > 5;
          const isTenMilestone = duration - secLeft >= 4 && secLeft >= 10 && secLeft % 10 === 0 && !isHalfway && !nearHalfway;
          const cueType: CueType = isLastThree ? "count-321" : isHalfway ? "rep" : elapsed === 0 || elapsed % 4 === 0 ? "up" : "sub";
          let mainVoice: string | null = null;
          if (secLeft === duration) mainVoice = `${duration}秒`;
          else if (isHalfway) mainVoice = `${halfSec}秒`;
          else if (isTenMilestone) mainVoice = `${secLeft}秒`;
          else if (isLastFive) mainVoice = `${secLeft}`;
          // 撑住时 4 秒一个呼吸循环：2 秒呼、2 秒吸（成品原文"吸约 2 秒、呼约 2 秒"）
          const cycle = elapsed % 4;
          const dir = cycle === 0 ? "exhale" : cycle === 2 ? "inhale" : "none";
          const breathLabel = cycle < 2 ? "💨 呼气 2 秒" : "🌬️ 吸气 2 秒";
          let breathVoice: string | null = null;
          let pluck: "inhale" | "exhale" | null = null;
          if (dir !== "none") {
            // 开始后的第几个换气点（开头报秒数那一拍不算）：领 2 次正好是第 2、4 秒
            if (elapsed > 0) holdPoint++;
            const spoken = leadAll || (elapsed > 0 && holdPoint <= leadN);
            const word = dir === "exhale" ? "呼" : "吸";
            const both = spoken && mainVoice ? compose(mainVoice, word, 1) : null;
            if (spoken && !mainVoice) breathVoice = word;
            else if (both) {
              mainVoice = both;
              breathVoice = word;
            } else if (spoken || afterPluck || timedFloor || (speech && isLastFive)) pluck = dir; // 按秒数的动作逐项下限（HOLD_FLOOR）
          }
          const voice = mainVoice ?? breathVoice;
          let srt: string;
          let label: string;
          if (secLeft === duration) {
            label = `⏱️ 计时开始 · ${exName}${sideTxt} (${secLeft}秒)`;
            srt = `${setPrefix}⏱️ ${duration}秒计时开始 (${breathLabel})`;
          } else if (isHalfway) {
            label = `🔔 已经过半，还剩 ${secLeft} 秒`;
            srt = `${setPrefix}🔔 已经过半，还剩 ${secLeft} 秒 (${breathLabel})`;
          } else if (isLastThree) {
            label = `最后 ${secLeft} 秒`;
            srt = `${setPrefix}最后 ${secLeft} 秒`;
          } else {
            label = `⏱️ ${exName}${sideTxt} · 还剩 ${secLeft} 秒`;
            srt = `${setPrefix}⏱️ ${secLeft}s / ${duration}s · ${breathLabel}`;
          }
          push({ time: t, beatDur: 1, cueType, state: "action", display: isLastThree ? `${secLeft}` : `${secLeft}s`,
            tag: `${exPrefix} (第 ${s}/${total} ${u}${sideTxt} · 计时)`, label, breathText: breathVoice ? `🗣️ 领呼"${breathVoice}"` : breathLabel,
            srtText: srt, voice, voiceVolScale: mainVoice ? 1 : Math.min(0.85, bVol * 0.95), voiceOffset: -0.01,
            breathPluck: pluck ? { direction: pluck, isRestPhase: false } : null, isLastThree, isSetFinalRep: false,
            isCountJumpBeat: secLeft === duration || isHalfway || isTenMilestone || isLastFive, isTimedMode: true,
            timedProgressRatio: secLeft / duration, timedNextRatio: (secLeft - 1) / duration, dotIdx: elapsed % 4, totalDots: 4,
            barProgress: Math.max(5, Math.round((secLeft / duration) * 100)), actionBeatIdx: actionBeatCounter++, phaseGroup: stageId, itemIndex,
            view: { secLeft, side: side as "左侧" | "右侧" | null, lead: !!breathVoice } });
          t += 1;
        }
        addMotion({ kind: "timed", itemIndex, start: timedStart, end: t, note: "doing" });
        if (lastSide) {
          const done = isVeryLast ? "全部完成" : "本组完成";
          push({ time: t, beatDur: 1, cueType: "rep", state: "action", display: "0s ✓",
            tag: `${exPrefix} (第 ${s}/${total} ${u}${playbackEnd ? "" : "完成"})`,
            label: playbackEnd ? `${exName} · 计时结束` : `🎉 ${exName} ${duration} 秒完成`, breathText: "💨 放松呼气",
            srtText: playbackEnd ? `${setPrefix}计时结束（${duration} 秒）` :
              isVeryLast ? `🏆 全部完成！(${exName} ${duration}秒)` : `🎉 ${exName} · 第 ${s}/${total} ${u} (${duration}秒) 完成`,
            voice: done, voiceVolScale: 1, voiceOffset: -0.01, breathPluck: null, isLastThree: false, isSetFinalRep: true, isCountJumpBeat: true,
            isTimedMode: true, timedProgressRatio: 1, timedNextRatio: 1, dotIdx: 3, totalDots: 4, barProgress: 100,
            actionBeatIdx: actionBeatCounter++, phaseGroup: stageId, itemIndex, view: { secLeft: 0, done: true } });
          addMotion({ kind: "pose", pose: "last", itemIndex, start: t, end: t + 1.85, note: "doing" });
          t += 1.85;
        }
      } else {
        const beats = repBeats(item.tempo!, age);
        for (let r = 1; r <= reps; r++) {
          const isLastThree = st.lastThreeBoost && reps - r < 3;
          const isThirdFromLast = st.lastThreeBoost && r === reps - 2;
          const isFinalRep = r === reps;
          const isSetFinalRep = !alternate && isFinalRep && lastSide;
          const currentSide = alternatingSide(item, r) ?? side;
          beats.forEach((beat, idx) => {
            let mainVoice: string | null = null;
            let display = `${r} / ${reps}`;
            let shown = r;
            let isCountJumpBeat = false;
            if (st.countTiming === "on-up") {
              if (idx === 0) {
                isCountJumpBeat = true;
                mainVoice = isThirdFromLast ? "最后三次" : `${r}`;
              } else if (beat.type === "rep" && isSetFinalRep) {
                mainVoice = isVeryLast ? "全部完成" : "本组完成";
              }
            } else if (alternate) {
              // 收回结束才报数，此时已到下一侧开始的那一拍。最后一次单独收尾。
              shown = r - 1;
              display = `${shown} / ${reps}`;
              if (idx === 0 && shown > 0) {
                mainVoice = String(shown);
                isCountJumpBeat = true;
              }
            } else if (beat.type === "rep") {
              isCountJumpBeat = true;
              if (isSetFinalRep) mainVoice = isVeryLast ? `${r}，全部完成` : `${r}，本组完成`;
              else if (isThirdFromLast) mainVoice = "最后三次";
              else mainVoice = `${r}`;
            } else {
              display = `${r - 1} / ${reps}`;
              shown = r - 1;
            }
            // 只有原计数拍带 screenCount。最后一次若与组末词同拍，保留组末词和对应方向音。
            const hideNumber = isCountJumpBeat && screenOnly(shown);
            if (hideNumber) {
              mainVoice = isSetFinalRep && beat.type === "rep" ? (isVeryLast ? "全部完成" : "本组完成") : null;
            } else if (speech && mainVoice === "最后三次") {
              mainVoice = String(shown);
            }
            let breathVoice: string | null = null;
            let pluck: "inhale" | "exhale" | null = null;
            if (beat.breath !== "none") {
              // 每组前 N 次在换气的拍说"呼、吸"；拍子太短、或者报数那一拍拼不下，就响提示音
              // 普通按次默认把前两次领呼改成方向音。计时、休息和本人明确的领读次数不受影响。
              const digitCue = speech === "digits" && r <= 2;
              const spoken = speech !== "digits" && r <= leadN;
              const word = beat.breath === "exhale" ? "呼" : "吸";
              const both = spoken && mainVoice ? compose(mainVoice, word, beat.dur) : null;
              if (spoken && !mainVoice && beat.dur >= 0.72) breathVoice = word;
              else if (both) {
                mainVoice = both;
                breathVoice = word;
              } else if (spoken || afterPluck || digitCue) pluck = beat.breath;
            }
            const voice = mainVoice ?? breathVoice;
            // 普通计次的末拍刚开始，须走完 beat.dur 才计组。保留方向和原来的报数位置。
            const lastRep = playbackEnd && isSetFinalRep && beat.type === "rep";
            let srt: string;
            const action = alternate ? (beat.phase === "up" ? "伸出" : "收回") : beat.label;
            if (alternate) {
              srt = `${setPrefix}第 ${r}/${reps} 次 · ${currentSide} · ${action}${beat.phase === "up" ? "呼气" : "吸气"}`;
            } else if (beat.type === "rep") {
              if (lastRep) srt = `${setPrefix}第 ${r}/${reps} 次`;
              else if (isSetFinalRep) srt = isVeryLast ? `🏆 全部完成！(${exName} ${r}/${reps})` : `🎉 ${exName} · 第 ${s}/${total} ${u}完成 (${r}/${reps})`;
              else if (isFinalRep) srt = `${setPrefix}完成 ${r}/${reps}`;
              else if (isThirdFromLast) srt = `${setPrefix}🔥 最后三次！完成第 ${r}/${reps} 次`;
              else srt = `${setPrefix}🔔 完成第 ${r}/${reps} 次`;
            } else if (beat.type === "hold") {
              srt = `${setPrefix}第 ${r} 次 · ${beat.label} (${beat.breathText})`;
            } else {
              srt = `${setPrefix}第 ${r} 次 · ${beat.label} (${beat.breathText})`;
            }
            const breathText = alternate ? (beat.phase === "up" ? "伸出呼气" : "收回吸气")
              : lastRep && beat.breath === "none" ? "最后一次" : beat.breathText;
            push({ time: t, beatDur: beat.dur, cueType: beat.type, state: "action", display, tag: `${exPrefix} (第 ${s}/${total} ${u}${alternate ? " · " + currentSide : sideTxt})`,
              label: lastRep ? `第 ${r} 次` : alternate ? action : beat.type === "rep" ? `🔔 第 ${r} 次完成` : `${isLastThree ? "🔥 " : ""}第 ${r} 次 · ${beat.label}`,
              breathText: breathVoice ? `🗣️ 领呼"${breathVoice}"` : breathText, srtText: srt, voice,
              voiceVolScale: mainVoice ? 1 : Math.min(0.85, bVol * 0.95), voiceOffset: -0.015,
              breathPluck: pluck ? { direction: pluck, isRestPhase: false } : null, isLastThree, isSetFinalRep, isCountJumpBeat,
              ...(hideNumber ? { screenCount: shown } : {}),
              dotIdx: idx, totalDots: beats.length, barProgress: beat.progress, actionBeatIdx: actionBeatCounter++, phaseGroup: stageId, itemIndex,
              view: { rep: { n: shown, of: reps }, tempo: !alternate && beat.type === "rep" ? null : beat.phase,
                side: currentSide, lead: !!breathVoice } });
            const step = beat.type === "rep" && isSetFinalRep ? Math.max(beat.dur, 1.95) : beat.dur;
            addMotion({ kind: "phase", phase: beat.phase, itemIndex, start: t, end: t + beat.dur, note: "doing" });
            // 每组最后一次报完数多等的时间：停在这一次结束的姿势
            addMotion({ kind: "pose", pose: "last", itemIndex, start: t + beat.dur, end: t + step, note: "doing" });
            t += step;
          });
        }
        if (alternate) {
          const label = isVeryLast ? "全部完成" : "本组完成";
          const original = st.countTiming === "on-rep" ? `${reps}，${label}` : label;
          const hideNumber = st.countTiming === "on-rep" && screenOnly(reps);
          const voice = hideNumber ? label : original;
          const dur = Math.max(1.95, voiceDur(original));
          push({ time: t, beatDur: dur, cueType: "rep", state: "action", display: `${reps} / ${reps}`,
            tag: setPrefix, label: playbackEnd ? `两侧各 ${item.reps} 次` : label, breathText: "自然呼吸",
            srtText: playbackEnd ? `${setPrefix}两侧各 ${item.reps} 次（共 ${reps} 次）` : `${setPrefix}两侧各 ${item.reps} 次，${label}`,
            voice, voiceVolScale: 1, voiceOffset: 0, breathPluck: null, isLastThree: false, isSetFinalRep: true,
            isCountJumpBeat: true, dotIdx: 0, totalDots: 1, barProgress: 100, phaseGroup: stageId, itemIndex,
            ...(hideNumber ? { screenCount: reps } : {}),
            view: { rep: { n: reps, of: reps }, done: true } });
          addMotion({ kind: "pose", pose: "last", itemIndex, start: t, end: t + dur, note: "doing" });
          t += dur;
        }
      }
    });

    // ---- 组间 / 换项 / 轮间休息 ----
    // 培训期：下一个动作要讲解的，讲解接在休息后面（休息照处方、一秒不少，讲解另算时长，决定 6 A）：
    // 休息的最后 3 秒倒数挪到讲解之后，成为下一组的准备
    const restSeconds = seg.restAfter;
    const nextSeg = isVeryLast ? null : segments[segIdx + 1];
    const nextExplain = nextSeg ? nextSeg.explainBefore.filter(explainable) : [];
    if (!isVeryLast && (restSeconds > 0 || nextExplain.length)) {
      const next = nextSeg!;
      const toNextItem = next.itemIndex !== itemIndex;
      const nextSpec = itemSpec(next.item, next.setTotal);
      const restId = `ex-${itemIndex}-rest-${s}`;
      const prepId = `ex-${next.itemIndex}-prep-${next.set}`;
      const restStart = t;
      const countFrom = Math.min(3, restSeconds);
      const preTicks = nextExplain.length ? restSeconds - countFrom : restSeconds;
      if (preTicks > 0) stages.push({ id: restId, label: toNextItem ? "换项休" : `休${s}`, isRest: true, firstEventIdx: events.length });
      const restNote = toNextItem ? "next-item" : "next-set";
      let explained = false;
      let poseFrom = restStart;
      const explainNow = () => {
        if (explained || !nextExplain.length) return;
        explained = true;
        addMotion({ kind: "preview", itemIndex: next.itemIndex, start: restStart, end: t, note: restNote });
        pushExplain(nextExplain);
        poseFrom = t;
        stages.push({ id: prepId, label: "准备", isRest: false, firstEventIdx: events.length });
      };
      const window = Math.max(0, restSeconds - 3 - 2);
      const maxBreathElapsed = 2 + Math.floor(window / 4) * 4;
      for (let secLeft = restSeconds; secLeft >= 1; secLeft--) {
        if (secLeft === countFrom) {
          if (nextExplain.length) explainNow();
          else {
            addMotion({ kind: "preview", itemIndex: next.itemIndex, start: restStart, end: t, note: restNote });
            poseFrom = t;
          }
        }
        const elapsed = restSeconds - secLeft;
        const last3 = secLeft <= 3;
        let mainVoice: string | null = null;
        if (secLeft === restSeconds) mainVoice = `休息 ${restSeconds} 秒`;
        else if (secLeft === 6 && restSeconds >= 10) mainVoice = toNextItem ? "准备下一项" : "准备下一组";
        else if (last3) mainVoice = `${secLeft}`;
        let restVoice: string | null = null;
        let pluck: TimelineEvent["breathPluck"] = null;
        let breathLabel = "🌬️ 均匀呼吸";
        if (elapsed >= 2 && elapsed < maxBreathElapsed) {
          const pos = (elapsed - 2) % 4;
          const inhale = pos < 2;
          breathLabel = inhale ? "🌬️ 深吸气 2 秒" : "💨 慢呼气 2 秒";
          // 休息时说不说先看"领几次"：0 次不说话；全程，或者领完以后响提示音的，说满整个休息；
          // 领完以后安静的，只说开头一个呼吸循环
          const spoken = st.breathLead !== 0 && (leadAll || afterPluck || elapsed < 6);
          if ((pos === 0 || pos === 2) && !mainVoice && (spoken || afterPluck)) {
            pluck = { direction: inhale ? "inhale" : "exhale", isRestPhase: true };
            if (spoken) restVoice = inhale ? "深吸气" : "慢呼气";
          }
        }
        const voice = mainVoice ?? restVoice;
        const nextNo = next.set;
        let srt = toNextItem ? `⏭ 换项休息 ${secLeft}s · 下一项：${next.item.name} (${nextSpec})` : `☕ ${u === "轮" ? "轮间" : "组间"}休息 ${secLeft}s · ${breathLabel}`;
        if (last3) srt = `⚡ 即将开始：${next.item.name} · 倒计时 ${secLeft}`;
        push({ time: t, beatDur, cueType: last3 ? "count-321" : "rest-tick", state: explained ? "prep" : "rest", display: last3 ? `${secLeft}` : `${secLeft}s`,
          tag: toNextItem ? `⏭ 换项休息 · 下一项：${next.item.name} (${nextSpec})` : `☕ 休息 · 接下来 ${exName} 第 ${nextNo}/${next.setTotal} ${unit(next)}`,
          label: toNextItem ? `⏭ 接下来：${next.item.name} (${secLeft}秒)` : last3 ? `⚡ 准备第 ${nextNo} ${unit(next)}` : `休息 (${secLeft}秒)`,
          breathText: last3 ? "⚡ 准备开始" : breathLabel, srtText: srt, voice, voiceVolScale: mainVoice ? 1 : Math.min(0.88, bVol),
          voiceOffset: -0.01, breathPluck: pluck, isLastThree: false, isSetFinalRep: false, isCountJumpBeat: last3,
          dotIdx: elapsed % 4, totalDots: 4, barProgress: Math.round((secLeft / restSeconds) * 100), phaseGroup: explained ? prepId : restId, itemIndex: explained ? next.itemIndex : itemIndex,
          view: last3 ? { count: secLeft } : { secLeft, restTotal: restSeconds > 3 ? restSeconds : null } });
        t += last3 ? countdownStepDur : 1;
      }
      explainNow();
      const nextPrefix = totalItems > 1 ? `动作 ${next.itemIndex + 1}/${totalItems} · ${next.item.name}` : next.item.name;
      const nextTimed = next.item.mode === "timed";
      const goGroup = explained ? prepId : restId;
      const goItem = explained ? next.itemIndex : itemIndex;
      push({ time: t, beatDur, cueType: "count-go", state: "prep", display: "开始", tag: `${nextPrefix} · 开始`, label: "开始",
        breathText: "🌬️ 吸气准备", srtText: `▶ ${next.item.name} · 开始`, voice: "开始", voiceVolScale: 1, voiceOffset: 0, breathPluck: null,
        isLastThree: false, isSetFinalRep: false, isCountJumpBeat: true, dotIdx: 3, totalDots: 4, barProgress: 100, phaseGroup: goGroup, itemIndex: goItem });
      t += 0.75;
      push({ time: t, beatDur, cueType: "none", state: "prep", display: nextTimed ? `${next.item.duration}s` : `0 / ${totalReps(next.item)}`,
        tag: `${nextPrefix} · 即将起拍`, label: nextTimed ? `马上开始 ${next.item.duration} 秒计时` : `马上开始 ${next.item.name}`,
        breathText: "💨 准备呼气", srtText: null, voice: null, voiceVolScale: 1, voiceOffset: 0, breathPluck: null, isLastThree: false,
        isSetFinalRep: false, isCountJumpBeat: false, dotIdx: 3, totalDots: 4, barProgress: nextTimed ? 100 : 0, phaseGroup: goGroup, itemIndex: goItem });
      t += 0.85;
      addMotion({ kind: "pose", pose: "start", itemIndex: next.itemIndex, start: poseFrom, end: t, note: restNote });
    }
  });

  let maxEnd = t;
  for (const ev of events) {
    const v = ev.voice ? voiceDur(ev.voice) : 0;
    const end = ev.time + Math.max(v, ev.isSetFinalRep ? 1.25 : 0.35);
    if (end > maxEnd) maxEnd = end;
  }
  const totalDuration = Math.max(t + 1.2, maxEnd + 0.9);
  // 先按原句确定合读、换气音、交替结束拍和尾部留白，再去掉末句的完成宣告。
  // 只改当前文件的最后一拍。播放器随后用实际发声文字生成离线词元。
  const end = events[events.length - 1];
  if (!opts.legacy && end?.state === "action" && end.cueType === "rep" && end.isSetFinalRep) {
    if (end.voice === "全部完成") end.voice = null;
    else if (end.voice) end.voice = end.voice.replace(/^(\d+)，全部完成$/, "$1");
  }
  if (speech) separateGroupEndings(events, opts.speechDuration ?? voiceDur);
  for (const ev of events) ev.setProgress = Math.min(100, Math.round((ev.time / t) * 100));
  if (motion.length) {
    const first = motion[0];
    if (first.kind === "pose") first.start = 0;
    else if (first.start > 0) motion.unshift({ kind: "pose", pose: "start", itemIndex: first.itemIndex, start: 0, end: first.start, note: "ready" });
    const last = motion[motion.length - 1];
    addMotion({ kind: "pose", pose: "last", itemIndex: last.itemIndex, start: last.end, end: totalDuration, note: "done" });
  }
  return { events, stages, totalDuration, motion };
}
