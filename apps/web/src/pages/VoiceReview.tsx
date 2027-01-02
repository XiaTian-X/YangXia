import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { readReviewAudio, SCRIPT, SECTIONS, SECONDS, type ReviewAudio } from "./voice-review/t022.ts";
import { needsLeadIn, useReviewPlayer, type Selection } from "./voice-review/useReviewPlayer.ts";
import "./voice-review/review.css";

type Props = { onReady: (wav: Blob | null) => void; disabled?: boolean };
const allParts = SECTIONS.map((_, i) => i);
const time = (s: number) => "00:" + String(Math.floor(s)).padStart(2, "0");
const hints = [
  "听清本次是标准版，下一段介绍的其他级别不叠加。",
  "其他级别仅作说明，听清各自的条件和「别憋气」。",
  "脚、膝盖和臀部的方向要读清楚。",
  "脚掌、胸口和背部三处要点都要听清。",
  "三处「别」都不能漏，不能听成要做这些动作。",
  "听清发力位置。不要挤占下一段的时间。",
  "结束提醒要完整，最后一秒留白。",
];

// 只向父组件交付已校对的本地副本，不提供上传、授权或改变课程的入口。
export function VoiceReview({ onReady, disabled = false }: Props) {
  const callback = useRef(onReady);
  callback.current = onReady;
  const input = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const [audio, setAudio] = useState<ReviewAudio | null>(null);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState("");
  const [heard, setHeard] = useState<number[]>([]);
  const [checked, setChecked] = useState<number[]>([]);
  const [blindDone, setBlindDone] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const player = useReviewPlayer();
  const { progress } = player;
  const blind = progress?.selected === "blind";
  const reviewed = checked.length === SECTIONS.length;

  function revoke() {
    callback.current(null);
    setConfirmed(false);
  }

  function clear() {
    generation.current++;
    player.stop();
    revoke();
    setAudio(null);
    setProblem("");
    setLoading(false);
    setHeard([]);
    setChecked([]);
    setBlindDone(false);
  }

  // 身份或权限变化时由上层卸载或禁用。页面返回缓存不能重用上次的校对结论。
  useLayoutEffect(() => {
    if (disabled) clear();
  }, [disabled]);

  useLayoutEffect(() => {
    if (!disabled) callback.current(null);
    window.addEventListener("pagehide", clear);
    return () => {
      window.removeEventListener("pagehide", clear);
      generation.current++;
      callback.current(null);
    };
  }, []);

  async function select(file?: File) {
    clear();
    if (!file || disabled) return;
    const id = generation.current;
    setLoading(true);
    try {
      const next = await readReviewAudio(file);
      if (generation.current === id) setAudio(next);
    } catch (e) {
      if (generation.current === id) {
        setProblem(e instanceof Error && e.name === "Error" ? e.message : "读取失败，请重新选择本机文件。");
      }
    } finally {
      if (generation.current === id) setLoading(false);
    }
  }

  function listen(which: Selection) {
    if (!audio || disabled) return;
    if (progress?.selected === which && !progress.paused) return player.pause();
    revoke();
    if (which === "blind") setBlindDone(false);
    const id = generation.current;
    void player.play(audio, which, item => {
      if (generation.current !== id) return;
      if (item === "blind") setBlindDone(true);
      else if (item === "full") setHeard(allParts);
      else setHeard(list => [...new Set([...list, ...(SECTIONS[item].independent ? [item] : [0, item])])]);
    });
  }

  function toggle(i: number) {
    if (disabled || !heard.includes(i)) return;
    revoke();
    setBlindDone(false);
    setChecked(prev => prev.includes(i) ? prev.filter(n => i !== n) : [...prev, i]);
  }

  const elapsed = progress?.seconds ?? 0;
  const live = progress ? SECTIONS.findIndex(p => p.start <= elapsed && elapsed < p.end) : -1;
  const canConfirm = reviewed && blindDone && !progress && !disabled;
  function playing(item: Selection, title: string) {
    if (progress?.selected !== item) return title;
    if (!progress.paused) return "暂停试听";
    return needsLeadIn(progress.seconds) ? "从第 1 段重新连听" : "继续试听";
  }
  const peak = Math.max(0.001, ...(audio?.peaks ?? []));

  return <section class="voice-review" aria-label="本机校对" data-testid="voice-review">
    <div class="row-between">
      <h3 class="h2">核对整段录音</h3>
      <span class="tag">仅在本机</span>
    </div>
    <p class="muted">请选择从编排器「自己录讲解」下载的 50 秒完整试听稿。校对期间不会上传，请留存七段原件。</p>
    <p class="vr-focus">合成语音不能声明为本人录音。请点「取消并返回」，选择「检查本地文件」试听。</p>
    <div class="row">
      <input hidden type="file" accept=".wav,audio/wav" disabled={disabled} ref={input}
        aria-label="选择完整试听稿" data-testid="voice-review-file"
        onChange={e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          void select(file);
        }} />
      <button type="button" class={audio ? "btn" : "btn primary"} disabled={disabled} onClick={() => input.current?.click()}>
        {audio ? "换一份录音" : "选择完整 WAV"}
      </button>
      {(audio || loading || problem) && <button type="button" class="btn" disabled={disabled}
        data-testid="voice-review-clear" onClick={clear}>移除本机预览</button>}
    </div>
    {loading && <p role="status">正在检查这份录音…</p>}
    {problem && <div role="alert" class="banner warn"><strong>这份录音还不能发布</strong><span>{problem}</span></div>}
    {audio && <>
      <div class="vr-player">
        <div class="row-between">
          <strong>徒手深蹲 · 动作讲解</strong>
          <span class="vr-clock">{time(elapsed)} / {time(SECONDS)}</span>
        </div>
        <div class="vr-peaks" aria-hidden="true">
          {audio.peaks.map((v, i) => <span key={i} class={i < 2 * elapsed ? "played" : ""}
            style={{ height: Math.max(5, Math.sqrt(v / peak) * 100) + "%" }} />)}
        </div>
        <div class="row-between">
          <span>{blind ? "不看文字，听清每一句" : progress ? live < 0 ? "最后 1 秒留白" : SECTIONS[live].label : SCRIPT + " · 七段"}</span>
          <button type="button" class="btn" disabled={disabled}
            data-testid={blind ? "voice-review-blind" : "voice-review-full"}
            onClick={() => listen(blind ? "blind" : "full")}>
            {playing(blind ? "blind" : "full", "连听 50 秒")}
          </button>
          {progress && <button type="button" class="btn" disabled={disabled} onClick={player.stop}>停止</button>}
        </div>
      </div>
      {player.error && <p role="alert" class="banner warn">{player.error}</p>}
      {!blind && <>
        {audio.quality === null ? <p class="vr-focus">本机暂时无法检查音质，请逐段听清内容和停顿。</p> :
          audio.quality.length > 0 && <details class="entry-help" data-testid="voice-quality">
            <summary>有 {audio.quality.length} 段建议重点复听</summary>
            <p class="muted">本机只检查了声音，读法和内容仍需本人核对。请用下方各段的试听按钮复听。</p>
            {audio.quality.map(({ part, notes }) => <p key={part}><b>第 {part} 段</b>　{notes.join("")}</p>)}
          </details>}
        <div class="row-between">
          <h4 class="h3">对照原文和口播</h4>
          <span class="tag ok" role="status">已核对 {checked.length} / 7</span>
        </div>
        <p class="muted">可连听一次或分段试听。听完后，逐段核对实际说法和停顿。若听错或漏读，请回编排器重录对应段。</p>
        <ol class="vr-parts">
          {SECTIONS.map((s, i) => <li key={i} aria-current={live === i ? "step" : undefined}>
            <div class="row-between">
              <strong>{i + 1}　{s.label}</strong><span class="vr-clock muted">{s.start}–{s.end} 秒</span>
            </div>
            <p class="muted">{i === 4 ? "原文列出的常见错误，请避免" : "原文"}　{s.original}</p>
            <p><b>口播</b>　{s.script}</p>
            <p class="vr-focus">{hints[i]}</p>
            <div class="row-between">
              <button class="btn" type="button" data-testid={"voice-review-play-" + (i + 1)}
                disabled={disabled} onClick={() => listen(i)}>{playing(i, s.independent ? "听第 " + (i + 1) + " 段" : "连听第 1、2 段")}</button>
              <label>
                <input type="checkbox" data-testid={"voice-review-check-" + (i + 1)}
                  disabled={disabled || !heard.includes(i)} checked={checked.includes(i)} onChange={() => toggle(i)} />
                第 {i + 1} 段已核对
              </label>
            </div>
          </li>)}
        </ol>
        <div class="vr-blind">
          <h4 class="h3">不看文字再听一次</h4>
          <p class="muted">核对完七段后，连听时会隐藏台词。听不清级别、否定词或结束提醒，请先修正录音。</p>
          <button type="button" class="btn primary" data-testid="voice-review-blind" disabled={disabled || !reviewed}
            onClick={() => listen("blind")}>不看文字连听 50 秒</button>
          <label>
            <input type="checkbox" checked={confirmed} disabled={!canConfirm} data-testid="voice-review-confirm"
              onChange={e => {
                if (!e.currentTarget.checked || !canConfirm) return revoke();
                setConfirmed(true);
                callback.current(audio.wav);
              }} />
            <span>这是我本人的录音。我已不看文字听完，能分清不同级别，听清了「别」和结束提醒。</span>
          </label>
          {confirmed && <p role="status">本机校对完成。请核对使用范围，授权并发布后才会上传。</p>}
        </div>
      </>}
    </>}
  </section>;
}
