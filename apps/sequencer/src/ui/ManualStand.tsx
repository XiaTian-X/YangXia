import { explainText, type Course } from "@yangxia/course-core";
import { useEffect, useRef, useState } from "preact/hooks";
import { chineseVoices, stopSpeaking } from "../audio/tts.ts";
import { scheduleBreathRhythmPluck } from "../audio/sounds.ts";

type Practice = NonNullable<NonNullable<Course["coaching"]>["breathing"]>;

function PracticeText({ b }: { b: Practice }) {
  return <>
    <h2>热身后先做呼吸练习</h2>
    <p>{b.posture}</p><p>{b.text}</p>
    {b.reminders?.map(r => <p class="issue warning" key={r.id}>{r.text}</p>)}
  </>;
}

// 只引导有明确时长的课前练习。没有可用声音时可照原文和画面做。
function Breathing({ b, onDone, onCancel }: { b: Practice; onDone: () => void; onCancel: () => void }) {
  const [second, setSecond] = useState<number | null>(null);
  const audio = useRef<AudioContext | null>(null);
  const cycle = b.inhale + b.exhale;
  const total = b.count * cycle;
  const running = second !== null && second < total;
  useEffect(() => {
    if (!running) return;
    const start = performance.now();
    const timer = setInterval(() => setSecond(Math.min(total, Math.floor((performance.now() - start) / 1000))), 100);
    return () => {
      clearInterval(timer);
      void audio.current?.close();
      audio.current = null;
    };
  }, [running, total]);
  const at = (second ?? 0) % cycle;
  const inhale = at < b.inhale;
  useEffect(() => {
    const ctx = audio.current;
    if (running && ctx) scheduleBreathRhythmPluck(ctx, ctx.destination, ctx.currentTime, inhale ? "inhale" : "exhale");
  }, [running, inhale]);
  return <>
    <PracticeText b={b} />
    {running && <h2 role="status">第 {Math.floor(second! / cycle) + 1} / {b.count} 次 · {inhale ? "吸气" : "呼气"} {(inhale ? b.inhale : cycle) - at} 秒</h2>}
    {second === total && <p role="status">呼吸练习引导已结束。先确认自己没有不适。</p>}
    {second === null && <button class="btn" onClick={() => {
      try { audio.current = new AudioContext(); } catch { /* 本机无声音时仍显示节奏和原文 */ }
      setSecond(0);
    }}>跟提示练习</button>}
    {running && <button class="btn" onClick={() => setSecond(null)}>停止提示，恢复自然呼吸</button>}
    <p>也可按原文自己做。做过的不用重复。出现不适立即停，坐稳后结束并记录。</p>
    <div class="row">
      <button class="btn" onClick={onCancel}>结束并记录</button>
      <button class="btn primary" disabled={running} onClick={onDone}>已完成呼吸练习，查看讲解</button>
    </div>
  </>;
}

export function StandInstructions({ course, preview = true }: { course: Course; preview?: boolean }) {
  const { manualStand: m, breathing, explain } = course.coaching ?? {};
  if (!m) return null;
  const reminders = explain?.reminders ?? [];
  return <>
    {preview && breathing && <PracticeText b={breathing} />}
    {preview && <p>播放时长不含这张手动卡和卡上的练习。自然换气和操作不限定时间。</p>}
    <h2>{m.name} · 自己掌握节奏</h2>
    <p>先完成热身。后面的自动播放不含这一项。做过的不用重复。</p>
    <p>{m.sets} 组，每组 {m.reps} 次。本次坐下约 {m.down} 秒。每组后坐下歇 {m.rest} 秒。</p>
    {reminders.filter(r => r.at === "start").map(r => <p key={r.id}>{r.text}</p>)}
    <p>{m.cues.breath}</p><p>{m.cues.how}</p>
    <p>{m.cues.points}</p><p>避免{m.cues.errors}</p><p>{m.cues.force}</p>
    {reminders.filter(r => r.at === "end").map(r => <p class="issue warning" key={r.id}>{r.text}</p>)}
    <p>站直后自然换一口气。坐稳再操作，有不适立即停。陪护者优先照看。</p>
  </>;
}

export function ManualStand({ course, onContinue, onCancel }: {
  course: Course; onContinue: () => void; onCancel: () => void;
}) {
  const { manualStand: m, breathing, explain } = course.coaching ?? {};
  const [practiced, setPracticed] = useState(false);
  const [count, setCount] = useState(false);
  const [done, setDone] = useState(0);
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => { card.current?.closest("dialog")?.scrollTo(0, 0); }, [practiced]);
  useEffect(() => () => stopSpeaking(), []);
  if (!m) return null;
  if (breathing && !practiced) return <div ref={card}><Breathing b={breathing} onDone={() => setPracticed(true)} onCancel={onCancel} /></div>;
  const voice = chineseVoices().find(v => v.localService);
  return <>
    <div ref={card}><StandInstructions course={course} preview={false} /></div>
    {explain && (voice ? <div class="row">
      <button class="btn" onClick={() => {
        stopSpeaking();
        const u = new SpeechSynthesisUtterance(explainText(m.cues, explain.reminders));
        u.voice = voice;
        u.lang = voice.lang;
        speechSynthesis.speak(u);
      }}>本机朗读讲解</button>
      <button class="btn" onClick={stopSpeaking}>停止朗读</button>
    </div> : <p>没有可用的本机中文语音，请坐稳看完讲解。</p>)}
    <p>可只看提示，或逐组确认。计数只在此处显示，不自动打卡。</p>
    <button class="btn" onClick={() => setCount(!count)}>{count ? "切回只看提示" : "改用逐组确认"}</button>
    {count && <>
      <p role="status">已确认 {done} / {m.sets} 组</p>
      <button class="btn" disabled={done >= m.sets} onClick={() => setDone(n => Math.min(m.sets, n + 1))}>已坐稳，确认一组</button>
      {done > 0 && <button class="btn" onClick={() => setDone(n => Math.max(0, n - 1))}>撤销上一组</button>}
    </>}
    <p>最后一组后也坐下歇 {m.rest} 秒。确认仍适合继续再开始播放。</p>
    <div class="row">
      <button class="btn" onClick={onCancel}>结束并记录</button>
      <button class="btn primary" onClick={onContinue}>已坐稳，开始后续播放</button>
    </div>
  </>;
}
