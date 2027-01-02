import { describe, expect, it } from "vitest";
import { analyzeVoice, checkTranscript } from "../voice-quality.ts";

// 所有波形由本测试构造，时间单位为毫秒，不读取录音、音源或识别服务。
const rate = 44100;
const shortRate = 22050;
const samples = (ms: number) => Math.floor(rate * ms / 1000);
function segment(ms: number, ...ranges: [number, number][]) {
  const data = new Int16Array(samples(ms));
  for (const [start, end] of ranges) data.fill(8192, samples(start), samples(end));
  return data;
}
const analyze = (pcm: Int16Array, window?: number) => analyzeVoice(pcm, rate, "explanation", window);
const short = (pcm: Int16Array) => analyzeVoice(pcm, shortRate, "short");
const codes = (pcm: Int16Array, window?: number) => analyze(pcm, window).issues.map(x => x.code);

describe("本地干声能量与复听位置", () => {
  it("拒绝静音、单脉冲、相邻点击和不足三帧的残片，不将静音分贝写成无穷", () => {
    const silent = segment(500);
    expect(analyze(silent).metrics).toMatchObject({
      firstMs: null, endMs: null, activeMs: 0, peakDbfs: null, activeRmsDbfs: null, activeRanges: [],
    });
    const impulse = silent.slice();
    impulse[17] = 3200;
    const clicks = silent.slice();
    for (const ms of [10, 20, 30, 110, 200]) clicks[samples(ms)] = 32767;
    for (const pcm of [new Int16Array(), silent, impulse, clicks, segment(29, [0, 29]), segment(90, [20, 40], [50, 70])]) {
      expect(analyze(pcm).issues).toContainEqual(expect.objectContaining({ severity: "error", code: "NO_SPEECH" }));
    }
    expect(analyze(segment(100, [10, 40])).issues).toEqual([]);
  });
  it("以实际有声样本计算 RMS，保留独立区间、首尾和句中最长停顿", () => {
    const data = segment(6000, [20, 100], [900, 950], [1760, 1890]);
    const { metrics, issues } = analyze(data);
    expect(metrics).toMatchObject({
      activeMs: 260, firstMs: 20, endMs: 1890, longestPauseMs: 810,
      activeRanges: [
        { startSample: 882, endSample: 4410 },
        { startSample: 39690, endSample: 41895 },
        { startSample: 77616, endSample: 83349 },
      ],
    });
    expect(metrics.peakDbfs).toBeCloseTo(-12.0412);
    expect(metrics.activeRmsDbfs).toBeCloseTo(-12.0412);
    expect(issues).toEqual([expect.objectContaining({ code: "INNER_PAUSE", atMs: 950, severity: "review" })]);
    expect(analyze(data.subarray(0, samples(1900)), data.length)).toEqual({ metrics, issues });
  });
  it("不按峰值判有声，−50 dBFS 帧按满幅 32768 计", () => {
    const pcm = segment(100);
    pcm.fill(103);
    expect(analyze(pcm).metrics.activeMs).toBe(0);
    pcm.fill(104);
    expect(analyze(pcm).metrics.activeMs).toBe(100);
  });
  it("迟起声严格超过 300 毫秒，尾部对齐原窗口，超额一帧也拦", () => {
    const n = samples(6000);
    const early = segment(5990, [300, 5970]);
    expect(codes(early, n)).toEqual([]);
    expect(codes(early)).toEqual(["WINDOW_TAIL"]);
    expect(codes(segment(6000, [310, 5980]))).toEqual(["LATE_START", "WINDOW_TAIL"]);
    expect(analyze(early, early.length - 1).issues).toContainEqual(expect.objectContaining({ code: "OVER_WINDOW", severity: "error" }));
    for (const invalid of [NaN, -1, Infinity, 1.5]) {
      expect(() => analyzeVoice(early, invalid, "short")).toThrow(/采样率/);
      expect(() => analyze(early, invalid)).toThrow(/窗口/);
    }
  });
  it("保留原件边缘突变、连续满幅和正负边界的复听点，检测不改 PCM", () => {
    const data = segment(300, [0, 300]);
    data.fill(32767, 400, 402);
    data.fill(-32768, samples(100), samples(100) + 3);
    const source = data.slice();
    const { metrics, issues } = analyze(data, samples(400));
    expect(metrics.maxFullScaleRun).toBe(3);
    expect(metrics.peakDbfs).toBe(0);
    expect(issues.map(x => x.code)).toEqual(["CLIPPING", "ABRUPT_START", "ABRUPT_END"]);
    expect(issues.every(x => x.severity === "review")).toBe(true);
    expect(issues[0].atMs).toBe(100);
    expect(data).toEqual(source);
    data[samples(100) + 1] = 32766;
    expect(codes(data)).not.toContain("CLIPPING");
    data[402] = 32767;
    expect(codes(data)).toContain("CLIPPING");
  });
  it("标出未对齐 10 毫秒的相邻拷贝，不把恒值或仅几处相同样点当重复", () => {
    const data = segment(1400);
    const audio = Int16Array.from({ length: samples(410) + 13 }, (_, i) => Math.round(5000 * Math.sin(i * i / 230)));
    const start = samples(110);
    data.set(audio, start);
    data.set(audio, start + audio.length);
    const repeat = analyze(data).issues.find(x => x.code === "REPEATED_PCM");
    expect(repeat?.severity).toBe("review");
    expect(repeat?.atMs).toBeCloseTo(1000 * (start + audio.length) / rate, 1);
    data[start + audio.length + 800] += 1;
    expect(codes(data)).not.toContain("REPEATED_PCM");
    expect(codes(segment(1000, [100, 900]))).not.toContain("REPEATED_PCM");
  });
});

describe("短词按原始样点门槛核验", () => {
  it("100 毫秒加 20 毫秒有效恰能通过，迟一个或少一个样点都拒绝", () => {
    const data = new Int16Array(3000);
    data.fill(8000, 2205, 2205 + 441);
    expect(short(data).issues).toEqual([]);
    data[2205] = 0;
    expect(short(data).issues.filter(x => x.severity === "error").map(x => x.code)).toEqual(["SHORT_SIGNAL", "SHORT_LATE"]);
    data[2205 + 441] = 8000;
    expect(short(data).issues.map(x => x.code)).toEqual(["SHORT_LATE"]);
    expect(short(data).metrics.firstMs).toBe(100);
  });
  it("继承 max(100, 峰值×1%)，微弱噪声和孤立爆音都不够", () => {
    const data = new Int16Array(1000).fill(99);
    expect(short(data).issues[0].code).toBe("SHORT_SIGNAL");
    data.fill(100);
    expect(short(data).issues.map(x => x.code)).toEqual(["LOW_SIGNAL"]);
    data[100] = 32767;
    expect(short(data).issues.map(x => x.code)).toEqual(["SHORT_SIGNAL"]);
  });
  it("半样点边界向下取整，起声后再次长停提醒，尾部静音不提醒", () => {
    const data = new Int16Array(shortRate);
    data.fill(6000, 220, 661);
    data.fill(6000, 2866, 3307);
    expect(short(data).metrics.activeRanges).toEqual([{ startSample: 220, endSample: 661 }, { startSample: 2866, endSample: 3307 }]);
    expect(short(data).issues).toEqual([]);
    data.fill(0, 2866, 3087);
    expect(short(data).issues.map(x => x.code)).toEqual(["INNER_PAUSE"]);
  });
});

describe("可选本地识别文本只供本人核对", () => {
  it("缺识别、空白或异常长都需核对，不虚构机器通过或时码", () => {
    for (const actual of [undefined, "", " 。 "]) {
      expect(checkTranscript("吸", actual)).toEqual([expect.objectContaining({ severity: "review", code: "TRANSCRIPT_UNAVAILABLE" })]);
    }
    expect(checkTranscript("吸", "吸".repeat(513))[0].code).toBe("TRANSCRIPT_LENGTH");
  });
  it("等值数词和标点可核对，不能抹掉数字差异、方向或条件", () => {
    expect(checkTranscript("吸气，约 2 秒；呼气，约１秒。", "吸气约两秒 呼气约一秒")).toEqual([]);
    expect(checkTranscript("第12组，第101次", "第十二组 第一百零一次")).toEqual([]);
    expect(checkTranscript("十", "10")).toEqual([]);
    expect(checkTranscript("十、二", "10， 2")).toEqual([]);
    for (const actual of ["十、二", "10 2", "1.2", "12%", "1，2", "-12"]) {
      expect(checkTranscript("十二", actual).length).toBeGreaterThan(0);
    }
    for (const [expected, actual] of [["1", "11"], ["1", "-1"], ["2秒", "02秒"], ["11", "1.1"],
      ["3秒", "2秒"], ["呼", "吸"], ["左", "右"], ["那一级", "这一级"], ["吸气后呼气", "呼气后吸气"]]) {
      expect(checkTranscript(expected, actual).length).toBeGreaterThan(0);
    }
    expect(checkTranscript("呼", "吸")[0].code).toBe("TRANSCRIPT_SUBSTITUTION");
  });
  it("分别定位漏字、句内与整句重复和插入，三次否定词都得保留", () => {
    const original = "别甲，别乙，别丙。";
    const missing = checkTranscript(original, "别甲乙别丙");
    expect(missing).toEqual([expect.objectContaining({ code: "TRANSCRIPT_OMISSION", message: expect.stringContaining("第 2 处") })]);
    expect(missing[0]).not.toHaveProperty("atMs");
    expect(checkTranscript(original, original)).toEqual([]);
    expect(checkTranscript(original, original + original)[0].code).toBe("TRANSCRIPT_REPEAT");
    expect(checkTranscript("准备下一项", "准备准备下一项")[0].code).toBe("TRANSCRIPT_REPEAT");
    expect(checkTranscript("准备", "请准备")[0].code).toBe("TRANSCRIPT_INSERTION");
  });
});
