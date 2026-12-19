import { useLayoutEffect, useRef, useState } from "preact/hooks";

interface Session {
  ctx: AudioContext;
  source?: AudioBufferSourceNode;
  start: number;
  timer?: number;
}
const idle = { key: "", position: 0, playing: false, error: "" };

// 一次只播一个片段。进度取音频时钟，定时器只负责刷新显示。
export function useAudition() {
  const active = useRef<Session | null>(null);
  const [state, setState] = useState(idle);

  function release() {
    const run = active.current;
    active.current = null;
    if (!run) return;
    window.clearInterval(run.timer);
    if (run.source) {
      run.source.onended = null;
      run.source.stop();
    }
    void run.ctx.close().catch(() => {});
  }
  function reset() {
    release();
    setState(idle);
  }
  useLayoutEffect(() => {
    const hide = () => { if (document.hidden) reset(); };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", reset);
    return () => {
      release();
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", reset);
    };
  }, []);

  async function toggle(key: string, getAudio: () => AudioBuffer | Promise<AudioBuffer>) {
    const prev = active.current;
    if (prev && state.key === key) {
      const position = prev.source ? prev.ctx.currentTime - prev.start : state.position;
      release();
      setState({ ...idle, key, position });
      return;
    }
    release();
    const position = state.key === key ? state.position : 0;
    let run: Session | undefined;
    try {
      const ctx = new AudioContext();
      const current: Session = { ctx, start: 0 };
      run = active.current = current;
      setState({ ...idle, key, position, playing: true });
      const [, audio] = await Promise.all([ctx.resume(), getAudio()]);
      if (active.current !== current) return;
      const source = ctx.createBufferSource();
      source.buffer = audio;
      source.connect(ctx.destination);
      source.onended = () => { if (active.current === current) reset(); };
      const offset = position < audio.duration ? position : 0;
      current.start = ctx.currentTime - offset;
      source.start(0, offset);
      current.source = source;
      current.timer = window.setInterval(() => {
        if (active.current === current) setState({ ...idle, key, position: ctx.currentTime - current.start, playing: true });
      }, 80);
    } catch {
      if (run && active.current !== run) return;
      release();
      setState({ ...idle, error: "暂时无法试听，请检查声音输出后重试。" });
    }
  }
  return { ...state, reset, toggle };
}
