import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { SAMPLE_RATE, SECTIONS, SECONDS } from "./t022.ts";

export type Selection = number | "full" | "blind";
type WindowSpec = { start: number; end: number; rate: number };
type Progress = { selected: Selection; seconds: number; paused: boolean };
type Playback = { ctx: AudioContext; source?: AudioBufferSourceNode; tick?: number };

export function needsLeadIn(seconds: number) {
  return SECTIONS.some(part => !part.independent && part.start <= seconds && seconds < part.end);
}

// 试听只读已核对的 PCM，不请求麦克风、不打开外部文件 URI。完成必须来自当前音源自然结束。
export function useReviewPlayer() {
  const session = useRef<Playback | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState("");

  function release() {
    const prev = session.current;
    session.current = null;
    if (!prev) return;
    window.clearInterval(prev.tick);
    prev.ctx.onstatechange = null;
    if (prev.source) {
      prev.source.onended = null;
      prev.source.stop();
      prev.source.disconnect();
    }
    void prev.ctx.close().catch(() => {});
  }

  function stop() {
    release();
    setProgress(null);
    setError("");
  }

  useLayoutEffect(() => {
    const hide = () => { if (document.hidden) stop(); };
    document.addEventListener("visibilitychange", hide);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      release();
    };
  }, []);

  async function play(audio: { samples: Float32Array }, selected: Selection, onHeard: (item: Selection) => void, windowSpec?: WindowSpec) {
    const part = typeof selected === "number" ? SECTIONS[selected] : undefined;
    // T022-r1 的第 2 段只能接在标准版之后。自定义试听窗口由调用方指定，每次从窗口起点播放。
    const { start, end, rate } = windowSpec ?? {
      start: part?.independent ? part.start : 0, end: part?.end ?? SECONDS, rate: SAMPLE_RATE,
    };
    const resume = !windowSpec && progress?.selected === selected && progress.paused && !needsLeadIn(progress.seconds);
    const from = resume && progress.seconds < end ? progress.seconds : start;
    stop();
    if ((!windowSpec && typeof selected === "number" && !part) ||
        !Number.isInteger(rate) || rate <= 0 || !(0 <= start && start < end && end <= audio.samples.length / rate)) {
      setError("试听范围与录音不符，请重新检查文件。");
      return;
    }
    let run: Playback | undefined;
    try {
      const ctx = new AudioContext();
      const current: Playback = { ctx };
      session.current = run = current;
      setProgress({ selected, seconds: from, paused: false });
      await ctx.resume();
      if (session.current !== current) return;
      const buffer = ctx.createBuffer(1, audio.samples.length, rate);
      buffer.getChannelData(0).set(audio.samples);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      const startedAt = ctx.currentTime;
      const offset = () => Math.min(end, from + ctx.currentTime - startedAt);
      const interrupt = () => {
        if (session.current !== current || ctx.state === "running") return;
        stop();
        setError("播放已中断，请重新听完这段录音。");
      };
      ctx.onstatechange = interrupt;
      source.onended = () => {
        if (session.current !== current) return;
        if (ctx.state !== "running") return interrupt();
        // 提前结束不算听完。允许一个音频渲染块的边界误差。
        if (offset() + 128 / ctx.sampleRate < end) {
          stop();
          setError("这次没有播放到末尾，请重新听完。");
          return;
        }
        stop();
        onHeard(selected);
      };
      source.start(startedAt, from, end - from);
      current.source = source;
      current.tick = window.setInterval(() => {
        if (session.current === current) setProgress({ selected, seconds: offset(), paused: false });
      }, 80);
    } catch {
      if (run && session.current !== run) return;
      stop();
      setError("无法播放录音。请检查声音输出后重试。");
    }
  }

  function pause() {
    if (!progress) return;
    release();
    // 记住实际显示的进度。恢复时按独立起播条件回退，不跳过未听内容。
    setProgress({ ...progress, paused: true });
  }

  return { progress, error, play, pause, stop };
}
