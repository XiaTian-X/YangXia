import { afterEach, describe, expect, it, vi } from "vitest";
import { startMic } from "../src/audio/trial-mic.ts";

// 只用合成片段和手动派发事件。停止录音与返回末尾数据是两步。
function setup() {
  vi.useFakeTimers();
  const track = {
    readyState: "live", muted: false, stop: vi.fn(),
    onended: null as (() => void) | null,
    onmute: null as (() => void) | null,
  };
  const stream = { getTracks: () => [track] };
  const getUserMedia = vi.fn(async () => stream);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  const recorder = {
    state: "inactive", mimeType: "audio/webm",
    ondataavailable: null as ((e: { data: Blob }) => void) | null,
    onstop: null as (() => void) | null,
    onerror: null as (() => void) | null,
    onpause: null as (() => void) | null,
    start: vi.fn(() => { recorder.state = "recording"; }),
    stop: vi.fn(() => { recorder.state = "inactive"; }),
  };
  vi.stubGlobal("MediaRecorder", function () { return recorder; });
  const handlers = { onStart: vi.fn(), onAudio: vi.fn<(blob: Blob) => void>(), onError: vi.fn() };
  const send = (text: string) => recorder.ondataavailable?.({ data: new Blob([text]) });
  return { track, stream, getUserMedia, recorder, handlers, send };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("讲解试录", () => {
  it("主动停止先关麦克风，等待末尾数据，只交一次完整音频", async () => {
    const { handlers, getUserMedia, recorder, track, send } = setup();
    const session = startMic(handlers);
    expect(handlers.onStart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(handlers.onStart).toHaveBeenCalledTimes(1);
    send("前");
    vi.advanceTimersByTime(29_999);
    session.stop();
    session.stop();
    expect(recorder.stop).toHaveBeenCalledTimes(1);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(handlers.onAudio).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    send("后");
    recorder.onstop!();
    session.cancel();
    expect(handlers.onAudio).toHaveBeenCalledTimes(1);
    const [audio] = handlers.onAudio.mock.calls[0];
    expect(audio.type).toBe("audio/webm");
    expect(await audio.text()).toBe("前后");
    expect(handlers.onError).not.toHaveBeenCalled();
  });

  it("等待授权期间取消，权限晚到就关掉新拿到的轨道", async () => {
    const { handlers, recorder, track, getUserMedia, stream } = setup();
    let grant!: () => void;
    getUserMedia.mockImplementation(() => new Promise((resolve) => { grant = () => resolve(stream); }));
    const session = startMic(handlers);
    vi.advanceTimersByTime(40_000);
    session.cancel();
    grant();
    await vi.advanceTimersByTimeAsync(0);
    expect(recorder.start).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    for (const handler of Object.values(handlers)) expect(handler).not.toHaveBeenCalled();
  });

  it.each(["拒绝权限", "浏览器不支持", "构造失败", "启动失败"])("%s 不进入录音状态", async (reason) => {
    const { handlers, getUserMedia, recorder, track } = setup();
    const fail = () => { throw new Error("模拟异常"); };
    if (reason === "拒绝权限") getUserMedia.mockRejectedValue(new Error("模拟拒绝"));
    if (reason === "浏览器不支持") vi.stubGlobal("MediaRecorder", undefined);
    if (reason === "构造失败") vi.stubGlobal("MediaRecorder", class { constructor() { fail(); } });
    if (reason === "启动失败") recorder.start.mockImplementation(fail);
    startMic(handlers);
    await vi.advanceTimersByTimeAsync(0);
    if (reason === "浏览器不支持") expect(getUserMedia).not.toHaveBeenCalled();
    if (reason === "构造失败" || reason === "启动失败") expect(track.stop).toHaveBeenCalledTimes(1);
    expect(handlers.onError).toHaveBeenCalledTimes(1);
    expect(handlers.onStart).not.toHaveBeenCalled();
    expect(handlers.onAudio).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["取消", "停录后取消", "超时", "意外停止", "轨道结束", "轨道静音", "系统暂停", "录音出错", "停止失败", "空录音"])(
    "%s 时清理资源，迟到事件不能交出残片",
    async (reason) => {
      const { handlers, recorder, track, send } = setup();
      const session = startMic(handlers);
      await vi.advanceTimersByTimeAsync(0);
      const lateData = recorder.ondataavailable!;
      const lateStop = recorder.onstop!;
      const lateError = recorder.onerror!;
      send(reason === "空录音" ? "" : "残片");
      switch (reason) {
        case "取消": session.cancel(); break;
        case "停录后取消": session.stop(); session.cancel(); break;
        case "超时": vi.advanceTimersByTime(30_000); break;
        case "意外停止": recorder.state = "inactive"; recorder.onstop!(); break;
        case "轨道结束": track.onended!(); break;
        case "轨道静音": track.onmute!(); break;
        case "系统暂停": recorder.onpause!(); break;
        case "录音出错": recorder.onerror!(); break;
        case "停止失败":
          recorder.stop.mockImplementation(() => { throw new Error("模拟停止失败"); });
          session.stop();
          break;
        case "空录音": session.stop(); recorder.onstop!(); break;
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(track.stop).toHaveBeenCalledTimes(1);
      expect(track.onended).toBeNull();
      lateData({ data: new Blob(["迟到"]) });
      lateStop();
      lateError();
      session.stop();
      session.cancel();
      expect(handlers.onAudio).not.toHaveBeenCalled();
      expect(handlers.onError).toHaveBeenCalledTimes(reason.includes("取消") ? 0 : 1);
      if (reason === "超时") expect(handlers.onError).toHaveBeenCalledWith(expect.stringContaining("30 秒"));
    },
  );
});
