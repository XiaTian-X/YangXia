// 一次讲解试录。只交回浏览器生成的完整音频，是否采用由试听页决定。
const LIMIT_MS = 30_000;
const INTERRUPTED = "录音中断，未保留这次试录。请重新录制。";
const TOO_LONG = "录音已达 30 秒上限，这次试录已取消。请重新录制。";

export function startMic(handlers: {
  onStart: () => void;
  onAudio: (blob: Blob) => void;
  onError: (message: string) => void;
}): { stop: () => void; cancel: () => void } {
  let phase: "waiting" | "recording" | "stopping" | "done" = "waiting";
  let tracks: MediaStreamTrack[] = [];
  let recorder: MediaRecorder | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = 0;
  const chunks: Blob[] = [];

  function releaseMic() {
    clearTimeout(timer);
    for (const track of tracks) {
      track.onended = track.onmute = null;
      track.stop();
    }
    tracks = [];
  }

  // 先封住回调，再停录。出错、超时或取消后到来的末尾数据不能交给试听页。
  function finish(result?: Blob | string) {
    if (phase === "done") return;
    phase = "done";
    if (recorder) {
      recorder.ondataavailable = recorder.onstop = recorder.onerror = recorder.onpause = null;
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch { /* 即使录制器已失效，仍要关闭输入轨道。 */ }
      recorder = undefined;
    }
    releaseMic();
    chunks.length = 0;
    if (typeof result === "string") handlers.onError(result);
    else if (result) handlers.onAudio(result);
  }

  const interrupted = () => finish(INTERRUPTED);
  const lostInput = () => !tracks.length || tracks.some((t) => t.readyState === "ended" || t.muted);

  function stop() {
    if (phase === "waiting") return finish();
    if (phase !== "recording" || !recorder) return;
    // 定时器可能因主线程繁忙而延后，用户点停时也要核对实际耗时。
    if (performance.now() >= deadline) return finish(TOO_LONG);
    if (lostInput() || recorder.state !== "recording") return interrupted();
    phase = "stopping";
    try {
      recorder.stop();
      releaseMic();
    } catch {
      interrupted();
    }
  }

  async function open() {
    if (typeof MediaRecorder !== "function" || !navigator.mediaDevices?.getUserMedia) {
      throw new Error();
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    tracks = stream.getTracks();
    if (phase === "done") return releaseMic(); // 等权限时用户已离开
    if (lostInput()) return interrupted();
    for (const track of tracks) track.onended = track.onmute = interrupted;
    const r = recorder = new MediaRecorder(stream);
    r.onpause = r.onerror = interrupted;
    r.ondataavailable = ({ data }) => {
      if (phase !== "done" && data.size) chunks.push(data);
    };
    r.onstop = () => {
      if (phase !== "stopping" || !chunks.length) return interrupted();
      finish(new Blob(chunks, { type: chunks[0].type || r.mimeType }));
    };
    phase = "recording";
    deadline = performance.now() + LIMIT_MS;
    timer = setTimeout(() => finish(TOO_LONG), LIMIT_MS);
    r.start();
    if (phase === "recording") handlers.onStart();
  }

  void open().catch(() => finish("无法开始录音。请检查麦克风和权限，或导入 WAV 文件。"));
  return { stop, cancel: () => finish() };
}
