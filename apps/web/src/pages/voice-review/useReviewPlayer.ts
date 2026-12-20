import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { SAMPLE_RATE, SECTIONS, SECONDS, type ReviewAudio } from "./t022.ts";

export type Selection = number | "full" | "blind";
type Progress = { selected: Selection; seconds: number; paused: boolean };
type Playback = { ctx: AudioContext; source?: AudioBufferSourceNode; tick?: number };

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

  useLayoutEffect(() => release, []);

  async function play(audio: ReviewAudio, selected: Selection, onHeard: (item: Selection) => void) {
    const part = typeof selected === "number" ? SECTIONS[selected] : { start: 0, end: SECONDS };
    const resume = progress?.selected === selected && progress.paused;
    const from = resume && progress.seconds < part.end ? progress.seconds : part.start;
    stop();
    let run: Playback | undefined;
    try {
      const ctx = new AudioContext();
      const current: Playback = { ctx };
      session.current = run = current;
      setProgress({ selected, seconds: from, paused: false });
      await ctx.resume();
      if (session.current !== current) return;
      const buffer = ctx.createBuffer(1, audio.samples.length, SAMPLE_RATE);
      buffer.getChannelData(0).set(audio.samples);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      const start = ctx.currentTime;
      const offset = () => Math.min(part.end, from + ctx.currentTime - start);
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
        if (offset() + 128 / ctx.sampleRate < part.end) {
          stop();
          setError("这次没有播放到末尾，请重新听完。");
          return;
        }
        stop();
        onHeard(selected);
      };
      source.start(start, from, part.end - from);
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
    // 退回到上次实际显示的进度，最多重听一个显示刷新间隔，不跳过未听内容。
    setProgress({ ...progress, paused: true });
  }

  return { progress, error, play, pause, stop };
}
