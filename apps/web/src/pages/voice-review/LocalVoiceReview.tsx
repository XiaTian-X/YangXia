import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { checkLocalVoices, type LocalResult, type LocalVoice } from "./candidate.ts";
import { useReviewPlayer } from "./useReviewPlayer.ts";
import type { VoiceIssue } from "../../../../../scripts/voice-candidate-schema.ts";
import { SCRIPT, SECTIONS } from "./t022.ts";
import "./review.css";

const issueAction = (code: string, severity: string) => {
  if (code === "MISSING") return "待补交";
  if (code === "NEED_PREVIOUS") return "待补前段";
  return severity === "error" || code === "RETRY" ? "需返工" : "请核听";
};
const titles = { short: "短口令", explanation: "动作讲解" };
const seconds = (ms: number) => (ms / 1000).toLocaleString("zh-CN", { maximumFractionDigits: 3 }) + " 秒";

// 问题位置总是相对于单条干声。01 + 02 卡的第二段要再加上第一段完整的窗口。
function position({ id, atMs }: VoiceIssue, ids: string[]) {
  const part = Number(id.slice(-2)) - 1;
  if (!id.startsWith(SCRIPT + "/") || !SECTIONS[part]) return atMs == null ? "" : seconds(atMs) + " · ";
  const start = SECTIONS[part].start - SECTIONS[Number(ids[0].slice(-2)) - 1].start;
  return "第 " + (part + 1) + " 段 · " + (atMs == null ? "" : "段内 " + seconds(atMs) + " · " +
    (start > 0 ? "本卡连听 " + seconds(start * 1000 + atMs) + " · " : ""));
}

export function LocalVoiceReview({ close }: { close: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const [busy, setBusy] = useState(false);
  const [entries, setEntries] = useState<LocalResult[]>([]);
  const [selected, setSelected] = useState(0);

  function reset() {
    generation.current++;
    setEntries([]);
    setSelected(0);
    setBusy(false);
  }
  useLayoutEffect(() => {
    window.addEventListener("pagehide", reset);
    return () => {
      generation.current++;
      window.removeEventListener("pagehide", reset);
    };
  }, []);

  async function check(files: File[]) {
    reset();
    const id = generation.current;
    setBusy(true);
    const next = await checkLocalVoices(files);
    if (id !== generation.current) return;
    setEntries(next);
    setSelected(Math.max(0, next.findIndex(r => "voice" in r)));
    setBusy(false);
  }

  return <section class="voice-review" aria-label="检查本地文件">
    <div class="row-between">
      <h3 class="h2">检查本地文件</h3>
      <button class="btn" type="button" onClick={close}>返回当前讲解</button>
    </div>
    <p>请选择打包工具生成的候选文件夹，里面应有 candidate.json。也可选择只放了短口令和讲解两份候选的上级文件夹。</p>
    <p>复用旧口令时，请直接打开本机复听文件夹中的「听辨.html」，无需在这里选文件。</p>
    <p class="muted">只在本机核对清单和试听文件，不上传、不发布。更换目录或离开会清除本页核听进度。请勿选择原件库。</p>
    <div class="row">
      <input type="file" hidden multiple aria-label="选择候选文件夹" ref={el => {
        input.current = el;
        el?.setAttribute("webkitdirectory", "");
      }} onChange={e => {
        const files = Array.from(e.currentTarget.files ?? []);
        e.currentTarget.value = "";
        if (files.length) void check(files);
      }} />
      <button type="button" class="btn primary" onClick={() => {
        if (input.current && "webkitdirectory" in input.current) input.current.click();
        else { reset(); setEntries([{ problem: "此浏览器不能选择文件夹，请使用本机终端检查。" }]); }
      }}>{entries.length || busy ? "更换文件夹" : "选择文件夹"}</button>
      {(busy || !!entries.length) && <button class="btn" type="button" onClick={reset}>移除预览</button>}
    </div>
    {busy && <p role="status">正在本机核对文件…</p>}
    {entries.map((r, i) => "problem" in r && <div key={i} role="alert" class="banner warn">
      <strong>{entries.length > 1 ? "第 " + (i + 1) + " 份未能打开" : "未能打开候选"}</strong>
      <span>{r.problem}</span>
    </div>)}
    <details>
      <summary>怎样准备文件或重新检测？</summary>
      <p>在项目根目录打开终端，核准音色来源和用途后，将下列目录换成实际路径。打包请用新目录。已有候选只需运行第二行。</p>
      <code>npm run voice:prepare -- pack --request "任务/request.json" --result "回件/result.json" --out "候选目录"</code>
      <br />
      <code>npm run voice:prepare -- inspect "候选目录" --offline</code>
      <p>网页只检查清单及所列文件是否一致，显示打包时的检测报告。原有的本人录音请返回「添加跟练讲解」。</p>
    </details>
    {entries.filter(r => "voice" in r).length > 1 && <div class="row" role="group" aria-label="切换候选">
      {entries.map((r, i) => "voice" in r && <button key={i} type="button" class={i === selected ? "btn primary" : "btn"}
        aria-pressed={i === selected} onClick={() => setSelected(i)}>
        {titles[r.voice.candidate.kind]} · {r.voice.candidate.timbre} · {r.voice.candidate.manifestDigest.slice(0, 6)}
      </button>)}
    </div>}
    {entries.map((r, i) => "voice" in r && <Listening key={generation.current + "-" + i}
      voice={r.voice} active={i === selected} />)}
  </section>;
}

function Listening({ voice, active }: { voice: LocalVoice; active: boolean }) {
  const { candidate: c, clips } = voice;
  const player = useReviewPlayer();
  const [heard, setHeard] = useState<number[]>([]);
  const [redo, setRedo] = useState<number[]>([]);
  const [compared, setCompared] = useState(false);
  const [blindDone, setBlindDone] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  useLayoutEffect(() => { if (!active) player.stop(); }, [active]);
  if (!active) return null;

  const full = clips.findIndex(x => x.unit.kind === "full" || x.unit.id === "sequence");
  const reference = (i: number) => clips[i].unit.id.startsWith("base-");
  const targets = clips.flatMap((_, i) => i !== full && !reference(i) ? [i] : []);
  const contexts = targets.filter(i => clips[i].unit.kind === "context");
  const notices = c.issues.filter(p => p.code !== "TRANSCRIPT_UNAVAILABLE");
  const noTranscript = notices.length !== c.issues.length;
  const blind = player.progress?.selected === "blind";
  const blocked = c.status === "blocked" || c.issues.some(i => i.severity === "error");
  const missing = c.readyCount < c.requestedCount;
  const allHeard = targets.length > 0 && targets.every(i => heard.includes(i));
  const eligible = !blocked && !missing && !redo.length && (c.complete || c.proofOnly) && full >= 0 && targets.length > 0;
  const tag = blocked ? "要返工" : missing ? "缺少文件" : c.proofOnly ? "首批试样" : c.complete ? "整套候选" : "部分候选";
  function cancelCheck() {
    setCompared(false);
    setBlindDone(false);
    setConfirmed(false);
  }

  function play(index: number, hideText = false) {
    const clip = clips[index];
    if (hideText) { setBlindDone(false); setConfirmed(false); }
    else cancelCheck();
    void player.play(clip, hideText ? "blind" : index, () => {
      if (hideText) setBlindDone(true);
      else {
        // 一遍听齐条目后仍须听拼接场景。场景中出现某个字不能替代该字的单独核对。
        const included = clips.flatMap(({ unit }, i) => i === index ||
          (index === full && unit.kind === "item" && unit.itemIds.every(id => clip.unit.itemIds.includes(id))) ? [i] : []);
        setHeard(prev => [...new Set([...prev, ...included])]);
      }
    }, { start: 0, end: clip.samples.length / clip.rate, rate: clip.rate });
  }
  // 原拍组合只在各自片段之间加 1 秒分隔。内置对照可选，不替候选取得核听进度。
  function hearContexts() {
    cancelCheck();
    const rate = clips[contexts[0]].rate;
    const samples = new Float32Array(contexts.reduce((n, i) => n + clips[i].samples.length + rate, -rate));
    let offset = 0;
    for (const i of contexts) {
      samples.set(clips[i].samples, offset);
      offset += clips[i].samples.length + rate;
    }
    void player.play({ samples }, "full", () => {
      setHeard(prev => [...new Set([...prev, ...contexts])]);
    }, { start: 0, end: samples.length / rate, rate });
  }
  function listenButton(i: number) {
    return <button type="button" class="btn" onClick={() => player.progress?.selected === i ? player.stop() : play(i)}>
      {player.progress?.selected === i ? "停止试听" : i === full ? "按顺序连听" : reference(i) ? "听内置对照" : heard.includes(i) ? "再听" : "试听"}
    </button>;
  }

  return <div class="stack" aria-label={titles[c.kind] + "本机候选"}>
    <div class="vr-player">
      <div class="row-between">
        <strong>{titles[c.kind]} · {c.timbre}</strong>
        <span>{tag} · {c.readyCount} / {c.requestedCount} 项</span>
      </div>
      <span>合成语音 · 仅供本机试听{c.proofOnly ? " · 完整版需 " + c.requiredCount + " 项" : ""}</span>
      {blind ? <div class="row-between">
        <span role="status">不看文字，听清每一句 · {seconds(player.progress!.seconds * 1000)}</span>
        <button type="button" class="btn" onClick={player.stop}>停止连听</button>
      </div> : full >= 0 && <div class="row-between">
        <span>{player.progress?.selected === "full" ? "口令组合" : clips[full].unit.label} · {
          player.progress?.selected === "full" || player.progress?.selected === full
            ? "已播放 " + seconds(Math.floor(player.progress.seconds * 10) * 100) : seconds(clips[full].unit.durationMs)}</span>
        <div class="row">
          {listenButton(full)}
          {!!contexts.length && <button type="button" class="btn" onClick={player.progress?.selected === "full" ? player.stop : hearContexts}>
            {player.progress?.selected === "full" ? "停止组合" : "连听口令组合"}
          </button>}
        </div>
      </div>}
    </div>
    {player.error && <div class="banner warn" role="alert">{player.error}</div>}
    {!blind && <>
      <p class="muted">音色基准 {c.anchorRevision} · 检测版 {c.rulesVersion} · 文件核对码 {c.manifestDigest.slice(0, 12)}</p>
      {blocked || missing ? <div class="banner warn" role="alert">
        {blocked ? "有项目未通过检查，请按下方原因返工。" : "本次交件尚未齐备。"}
        {clips.length ? "可先听已核对的片段，补齐后重新打包。" : "当前没有可听片段，请按下方提示补件后重新打包。"}
      </div> : <p>请对照原文听清数字、方向和否定词。自动检测无法确认每个字都读对。</p>}
      {noTranscript && <p class="muted">缺少可核对的本地识别结果，请逐条听辨。程序未判定读音正确。</p>}
      {notices.length > 0 && <details open={blocked || missing}>
        <summary>查看检测报告 · {notices.length} 条提示</summary>
        <ul>{notices.map((issue, i) => <li key={i}>
          <strong>{issueAction(issue.code, issue.severity)} · {issue.id}</strong>
          {issue.take != null && " · 第 " + issue.take + " 版"}{issue.atMs != null && " · " + seconds(issue.atMs)}　{issue.message}
        </li>)}</ul>
      </details>}
      {clips.length > 0 && <div class="row-between">
        <h4 class="h3">对照听</h4>
        <span class="tag" role="status">已播放 {targets.filter(i => heard.includes(i)).length} / {targets.length}</span>
      </div>}
      {!!redo.length && <div class="banner warn" role="status">
        <strong>需要重听或返工</strong>
        <span>{redo.map(i => clips[i].unit.label + "（" + clips[i].unit.itemIds.join("、") + "）").join("、")}</span>
        <span>仅在本页标记。请核对涉及的编号，只重做有问题的条目，再打包核听。</span>
      </div>}
      {eligible && <div class="vr-blind">
        <label><input type="checkbox" checked={compared} disabled={!allHeard || !!player.progress} onChange={() => {
          cancelCheck(); setCompared(!compared);
        }} />我已逐项对照原文，核清提示中的疑点</label>
        {!allHeard && <p class="muted">{contexts.length ? "可先按顺序连听，再听口令组合。内置对照可选。" : "可先按顺序连听，也可逐段试听。"}</p>}
        <button type="button" class="btn" disabled={!compared || !!player.progress} onClick={() => play(full, true)}>不看文字再听一遍</button>
        <label><input type="checkbox" checked={confirmed} disabled={!compared || !blindDone || !!player.progress}
          onChange={() => setConfirmed(!confirmed)} />我已听完整段，能听清口令和停顿</label>
        {confirmed && <p role="status">{c.proofOnly ? "本次试样已核听，完整版仍需另行核对。" : "本机核听完成。"}未授权，也未发布。</p>}
      </div>}
      <ol class="vr-parts">
        {clips.map(({ unit: u }, i) => {
          if (i === full || reference(i)) return null;
          const original = clips.findIndex(x => x.unit.id === "base-" + u.id);
          const problems = u.kind === "item" ? notices.filter(issue => u.itemIds.includes(issue.id)) : [];
          const lines = u.itemIds.map(id => SECTIONS.find((_, j) => id === SCRIPT + "/0" + (j + 1))?.script);
          return <li key={u.id} aria-current={player.progress?.selected === i ? "step" : undefined}>
            <div class="row-between">
              <strong>{u.label}</strong><span class="vr-clock muted">{player.progress?.selected === i && seconds(player.progress.seconds * 1000) + " / "}{seconds(u.durationMs)}</span>
            </div>
            <p>{c.kind === "explanation" ? lines.join(" ") : u.text}</p>
            {u.itemIds.includes(SCRIPT + "/05") && <p class="vr-focus">核对三处“别”，不能听成要做这些动作。</p>}
            {u.itemIds.includes(SCRIPT + "/02") && <p class="vr-focus">第 1、2 段连听。其他级别只作对照，不追加动作。</p>}
            {problems.map((p, k) => <p key={k} class="vr-focus">{position(p, u.itemIds)}{p.message}</p>)}
            <div class="row-between">
              {listenButton(i)}
              {original >= 0 && listenButton(original)}
              <button type="button" disabled={!heard.includes(i)} aria-pressed={redo.includes(i)}
                class={redo.includes(i) ? "btn danger" : "btn"} onClick={() => {
                  cancelCheck();
                  setRedo(prev => prev.includes(i) ? prev.filter(n => n !== i) : [...prev, i]);
                }}>{redo.includes(i) ? "取消返工标记" : "标记返工"}</button>
            </div>
          </li>;
        })}
      </ol>
    </>}
  </div>;
}
