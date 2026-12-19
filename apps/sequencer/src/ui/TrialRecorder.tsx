import { useLayoutEffect, useRef, useState, type Dispatch, type StateUpdater } from "preact/hooks";
import { startMic } from "../audio/trial-mic.ts";
import {
  assemble, decodeTrial, fits, importParts, partNumber, SCRIPT, secondsFor, trialWav, TRIAL_SECONDS, WINDOWS, type TrialPart,
} from "../audio/trial.ts";
import { download } from "../export/exporters.ts";
import { Download, Info, Pause, Play } from "./icons.tsx";
import { useAudition } from "./useAudition.ts";

type Work = "等待麦克风" | "录音中" | "正在导入";
export type TrialProps = { parts: TrialPart[]; onChange: Dispatch<StateUpdater<TrialPart[]>> };
const seconds = (v: number) => (Math.ceil(v * 100) / 100).toString();
const partStatus = (p: TrialPart, i: number) => p.pending ? "正在处理" : p.failure ? "录音失败" :
  p.take ? (fits(i, p.take) ? "待复听" : "超时") : p.saved ? "已采用" : "未录";

export function TrialRecorder({ parts, onChange, onBack }: TrialProps & { onBack: () => void }) {
  const [index, setIndex] = useState(() => Math.max(0, parts.findIndex(p => p.take || p.pending || p.failure || p.saved)));
  const [work, setWork] = useState<Work | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const mic = useRef<ReturnType<typeof startMic> | null>(null);
  const generation = useRef(0);
  const timer = useRef<number>();
  const player = useAudition();

  function invalidate() {
    generation.current++;
    window.clearInterval(timer.current);
    mic.current?.cancel();
    mic.current = null;
  }

  function clearWork() {
    invalidate();
    setWork(null);
    setMessage("");
    setError("");
  }

  useLayoutEffect(() => {
    const interrupt = () => {
      if (mic.current) {
        clearWork();
        setError("已离开录音页，这次录音已取消。");
      }
    };
    const visibility = () => { if (document.hidden) interrupt(); };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", interrupt);
    return () => {
      invalidate();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", interrupt);
    };
  }, []);

  const { saved, take, failure } = parts[index];
  const processing = parts.findIndex(p => p.pending);
  const pending = parts[processing]?.pending;
  const item = WINDOWS[index];
  const total = parts.filter(p => p.saved).length;
  const complete = total === WINDOWS.length;
  const tooLong = take && !fits(index, take);
  const status = work ?? partStatus(parts[index], index);
  const mixing = player.key === "mix";
  const current = WINDOWS.findIndex(w => player.position >= w.start && player.position < w.end);

  function update(value: TrialPart) {
    player.reset();
    clearWork();
    onChange(prev => prev.map((p, i) => i === index ? value : p));
  }

  function record() {
    update({ saved, take });
    const id = generation.current;
    setWork("等待麦克风");
    setElapsed(0);
    const capture = startMic({
      onStart() {
        const start = performance.now();
        setWork("录音中");
        timer.current = window.setInterval(() => setElapsed((performance.now() - start) / 1000), 100);
      },
      async onAudio(blob) {
        try {
          finish({ saved, take: await decodeTrial(await blob.arrayBuffer()) });
        } catch {
          finish({ saved, take, failure: "没能读到清楚的录音，请重录或导入 WAV。" });
        }
      },
      onError(text) {
        if (mic.current === capture && generation.current === id) {
          clearWork();
          setError(text);
        } else {
          finish({ ...parts[index], failure: text });
        }
      },
    });
    mic.current = capture;

    // 点停后麦克风已关闭。最后的音频和解码结果归原段，离开试录页也能处理完。
    function finish(value: TrialPart) {
      onChange(prev => prev.map((p, i) => i === index && p.pending === capture ? value : p));
    }
  }

  function stopRecording() {
    const capture = mic.current;
    if (!capture) return;
    mic.current = null;
    window.clearInterval(timer.current);
    setWork(null);
    onChange(prev => prev.map((p, i) => i === index ? { saved, take, pending: capture } : p));
    capture.stop();
  }

  async function restore(files: File[]) {
    if (!files.length || work || pending) return;
    player.reset();
    clearWork();
    setWork("正在导入");
    const id = generation.current;
    try {
      const batch = await importParts(files, index);
      if (generation.current !== id) return;
      for (const i of batch.keys()) {
        if (parts[i].take) throw Error("请先处理第 " + (i + 1) + " 段待复听的录音，再导入。");
      }
      onChange(prev => prev.map((p, i) => batch.has(i) ? { saved: p.saved, take: batch.get(i) } : p));
      setIndex(Math.min(...batch.keys()));
      setMessage("已导入 " + batch.size + " 段。请逐段对照台词复听，再决定是否采用。");
    } catch (e) {
      if (generation.current === id) setError(e instanceof Error && e.name === "Error" ? e.message : "无法读取录音，请检查文件。");
    } finally {
      if (generation.current === id) setWork(null);
    }
  }

  function save(kind: "part" | "mix") {
    setError("");
    setMessage("");
    try {
      const mix = kind === "mix";
      const suffix = mix ? "试听稿" : partNumber(index);
      download(trialWav(mix ? assemble(parts) : saved!, mix ? "mix" : index), SCRIPT + "-" + suffix + ".wav");
      setMessage("已发起下载，请在浏览器下载记录中查看。" + (mix ? "试听稿不能恢复分段。" : ""));
    } catch { setError("未能下载，录音仍在本页，请重试。"); }
  }

  function listen(key: string, label: string, source: () => AudioBuffer) {
    const same = player.key === key;
    const active = same && player.playing;
    return <button class={key === "mix" ? "btn primary" : "btn"} onClick={() => void player.toggle(key, source)}>
      {active ? <Pause size={16} /> : <Play size={16} />}
      {active ? "暂停" : same ? "继续" : label}
    </button>;
  }

  return <div class="studio">
    <div class="studio-line">
      <div><h2 class="h2">徒手深蹲</h2><small>讲解试录 · T022</small></div>
      <button class="btn" onClick={onBack}>返回节奏试听</button>
    </div>
    <p class="note">只在本机试读，不会替换正式课的声音，也不会上传。</p>
    <div class="studio-line"><b>已采用 {total} / 7</b><small>共 50 秒 · 可单独重录</small></div>
    <div class="trial-parts" role="group" aria-label="讲解分段">
      {parts.map((p, i) => {
        const state = i === index ? status : partStatus(p, i);
        return <button key={i} aria-pressed={i === index} data-state={state}
          aria-label={`第 ${i + 1} 段，${WINDOWS[i].label}，${state}`}
          onClick={() => {
            if (index === i) return;
            if (!mixing) player.reset();
            clearWork();
            setIndex(i);
          }}>{i + 1}<small>{state === "超时" ? "!" : p.take ? "听" : p.saved ? "✓" : ""}</small></button>;
      })}
    </div>
    <div class="trial-card">
      <div class="studio-line">
        <strong>{partNumber(index)}　{item.label}</strong>
        <span class="trial-status" data-state={status} role="status">{status}</span>
      </div>
      <p class="trial-text">{item.text}</p>
      {index < 2 && <small>标准版和另外两个级别分开讲，不用一起做。</small>}
      <small>{item.start}–{item.end} 秒　·　{WINDOWS[index + 1] ? "接下来 · " + WINDOWS[index + 1].label : "最后留白 1 秒"}</small>
      {pending ? <div class="trial-actions">
        <span role="status">第 {processing + 1} 段正在处理…</span>
        <button class="btn" onClick={() => {
          pending.cancel();
          onChange(prev => prev.map(p => p.pending === pending ? { saved: p.saved, take: p.take } : p));
        }}>取消处理</button>
      </div> : work ? <>
        {work === "等待麦克风" && <p class="note">切段或离开会取消这次录音请求。</p>}
        {work === "录音中" && <p class="note">请先点「停止录音」再切段。直接切段或离开会取消本次录音。</p>}
        {work === "录音中" && <div class="studio-line">
          <b class="trial-clock num">● {elapsed.toFixed(1)} 秒</b>
          <span>{elapsed > secondsFor(index) ? "已超过" : "可用 "}{secondsFor(index)} 秒</span>
        </div>}
        <div class="trial-actions">
          {work === "录音中" && <button class="btn trial-stop" onClick={stopRecording}>停止录音</button>}
          <button class="btn" onClick={clearWork}>取消</button>
        </div>
      </> : <>
        {take && <>
          <p class={tooLong ? "issue warning" : "note"} role="status">
            本次 {seconds(take.duration)} 秒，可用 {secondsFor(index)} 秒。
            {tooLong ? "超时了，请重录这一段。" : "请听清整句后再采用。"}
            {saved && "原来的录音已保留。"}
          </p>
          <div class="trial-actions">
            {listen("take", "听本次", () => take)}
            <button class="btn" onClick={() => update({ saved })}>放弃本次</button>
            {!tooLong && <button class="btn primary" onClick={() => update({ saved: take })}>{saved ? "替换原段" : "采用这段"}</button>}
          </div>
        </>}
        {saved && <div class="trial-actions">
          {listen("saved", take ? "听原段" : "听本段", () => saved)}
          <button class="btn" onClick={() => save("part")}><Download size={16} />下载{take ? "原段" : "本段"}</button>
          {!take && <button class="btn danger" onClick={() => update({ take: saved })}>撤销采用</button>}
        </div>}
        {(!take || tooLong) && <div class="trial-actions">
          <button class={take || saved ? "btn" : "btn primary"} onClick={record}>{take || saved ? "重录" : "录这一段"}</button>
          {!take && <button class="btn" onClick={() => { player.reset(); file.current?.click(); }}>导入 WAV</button>}
        </div>}
      </>}
      <input hidden ref={file} type="file" multiple accept=".wav,audio/wav" aria-label="导入分段 WAV" onChange={e => {
        const files = Array.from(e.currentTarget.files ?? []);
        e.currentTarget.value = "";
        void restore(files);
      }} />
      {(error || player.error || (!work && failure)) && <p role="alert" class="issue warning">
        {error || player.error || failure}
        {!error && !player.error && failure && saved && !take && "原来的录音已保留。"}
        {tooLong && !player.error && "要导入 WAV，请先点「放弃本次」移除超时片段。"}
      </p>}
      {message && <p role="status" class="note">{message}</p>}
    </div>
    {index !== 6 && <p class="trial-warning"><Info size={18} />{WINDOWS[6].text}</p>}
    {complete && !work && !pending && <div class="trial-card">
      <div class="studio-line"><b>已采用的七段</b><small>{mixing ? Math.floor(player.position) + " / " : ""}{TRIAL_SECONDS} 秒</small></div>
      {mixing && <p class="trial-text">{current >= 0 ? WINDOWS[current].text : "留白 1 秒"}</p>}
      <div class="trial-actions">
        {listen("mix", "连听 50 秒", () => assemble(parts))}
        <button class="btn" onClick={() => save("mix")}>下载试听稿</button>
      </div>
      <small>试听稿仅供复听。下次要继续编辑，请分别下载七段。</small>
    </div>}
    <p class="note">录音仅在本页，刷新或关闭前请下载已采用的分段。重开后可多选分段 WAV 导入。外录请先选段，再逐个导入 16 位 PCM WAV。</p>
    <p class="disclaimer">未经专业审核，不是医学建议，不能替代医生的判断。</p>
  </div>;
}
