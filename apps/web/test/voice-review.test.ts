import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { SCRIPT, SECTIONS, SECONDS, WAV_BYTES, readReviewAudio } from "../src/pages/voice-review/t022.ts";
import { SCRIPT as EDITOR, TRIAL_SECONDS, WINDOWS, trialWav, wavPart } from "../../sequencer/src/audio/trial.ts";
import { t022Wav } from "./t022-fixture.ts";

const input = (buf = t022Wav()) => new Blob([new Uint8Array(buf)], { type: "application/octet-stream" });
const read = (buf: Buffer) => readReviewAudio(input(buf));
const example = (key: string) => JSON.parse(readFileSync(new URL("../../../contracts/fixtures/data/" + key + ".json", import.meta.url), "utf8"));

describe("T022 校对稿只接受已核定的录制输入", () => {
  it("七段口播、恢复点、五栏与编排器对齐，原文单独与四款匿名样例核对", () => {
    expect(SCRIPT).toBe(EDITOR);
    expect(SECONDS).toBe(TRIAL_SECONDS);
    expect(SECTIONS.map(({ start, end, label, script }) => ({ start, end, label, text: script }))).toEqual(WINDOWS);
    expect(SECTIONS.map(p => p.column)).toEqual([0, 0, 1, 2, 3, 4, 4]);
    expect(SECTIONS.filter(p => p.independent && p.start > 0).map(p => p.start)).toEqual([18, 30, 35, 40, 43]);
    const plans = example("plans"), rules = example("rules");
    for (const age of ["18-39", "40-64"]) for (const venue of ["居家", "纯徒手"]) {
      const p = plans.products[age + "岁-" + venue + "版"];
      const row = p.rows.find((r: { day: string; weeks: number[]; moves: string[] }) =>
        r.day === "A" && r.weeks.includes(1) && r.moves.includes("squat"));
      const c = p.cues.squat;
      const lines = SECTIONS.map(s => s.original);
      expect([lines[0] + lines[1], ...lines.slice(2, 6)]).toEqual([row.breathing, c.how, c.points, c.errors, c.force]);
      expect(rules.training.byProduct[p.code].explain.reminders).toEqual([{ id: "dizzy", at: "end", text: lines[6] }]);
    }
  });
  it("直接读取编排器导出的 /00，交出的副本与复听内容来自同一文件，分段导入器仍拒绝整段", async () => {
    const pcm = new Float32Array(44100 * 50);
    for (const { start } of WINDOWS) pcm.fill(.18, start * 44100, start * 44100 + 4410);
    const mix = trialWav({ length: pcm.length, numberOfChannels: 1, sampleRate: 44100, getChannelData: () => pcm } as AudioBuffer, "mix");
    expect(mix.size).toBe(WAV_BYTES);
    const result = await readReviewAudio(mix);
    const bytes = Buffer.from(await result.wav.arrayBuffer());
    expect(bytes.equals(Buffer.from(await mix.arrayBuffer()))).toBe(true);
    expect(bytes.toString("ascii", 44, 54)).toBe("T022-r1/00");
    expect(result.samples[43 * 44100]).toBeCloseTo(.18);
    expect(result.samples[49 * 44100]).toBe(0);
    expect(() => wavPart(bytes.buffer as ArrayBuffer)).toThrow("试听稿只能复听");
  });
  it.each([1, 2, 3, 4, 5, 6, 7])("定位第 %i 段无声", async i => {
    await expect(read(t022Wav({ silentPart: i }))).rejects.toThrow("第 " + i + " 段");
  });
  it("原门槛能通过的单次点击与破音只提示本人复听，录音和预览不变", async () => {
    const b = t022Wav({ silentPart: 5 });
    const point = 35 * 44100;
    b.writeInt16LE(3200, 62 + 2 * (point + 4410));
    for (let i = 0; i < 3; i++) b.writeInt16LE(-32768, 62 + 2 * (43 * 44100 + 200 + i));
    const result = await read(b);
    expect(result.quality).toEqual([
      { part: 5, notes: [expect.stringContaining("声音太短")] },
      { part: 7, notes: [expect.stringContaining("破音")] },
    ]);
    expect(result.samples[point + 4410]).toBe(3200 / 32768);
    expect(Buffer.from(await result.wav.arrayBuffer()).equals(b)).toBe(true);
    expect((await read(t022Wav())).quality).toEqual([]);
  });
  it("按每段的 100 ms 均方门槛检查，不能把相邻窗合成一窗", async () => {
    const b = t022Wav({ silentPart: 5 });
    const start = 62 + 35 * 88200;
    b.writeInt16LE(100, start);
    await expect(read(b)).rejects.toThrow("第 5 段");
    // 归一化 10 / 32768 略低于门槛，11 / 32768 略高。
    for (let i = 0; i < 4410; i++) b.writeInt16LE(10, start + 2 * i);
    await expect(read(b)).rejects.toThrow("第 5 段");
    for (let i = 2205; i < 6615; i++) b.writeInt16LE(11, start + 2 * i);
    b.fill(0, start, start + 4410);
    await expect(read(b)).rejects.toThrow("第 5 段");
    for (let i = 0; i < 4410; i++) b.writeInt16LE(11, start + 2 * i);
    await expect(read(b)).resolves.toBeDefined();
  });
  it("分段、旧标、错号、静音尾被填充、截断、额外块都不能通过", async () => {
    await expect(read(t022Wav({ tag: "T022-r1/05" }))).rejects.toThrow("分段录音");
    await expect(read(t022Wav({ tag: "T022-r2/00" }))).rejects.toThrow("稿本");
    await expect(read(t022Wav({ tag: "T022-r1/08" }))).rejects.toThrow("段号");
    await expect(read(t022Wav({ badTail: true }))).rejects.toThrow("留白");
    const b = t022Wav();
    await expect(read(b.subarray(0, b.length - 2))).rejects.toThrow();
    const extra = Buffer.concat([b, Buffer.from("LIST\0\0\0\0")]);
    extra.writeUInt32LE(extra.length - 8, 4);
    await expect(read(extra)).rejects.toThrow();
    await expect(read(Buffer.from("T022-r1/00"))).rejects.toThrow();
  });
  it("校验全部块边界、格式、标识和精确帧数，不能被文件名或扩展名替代", async () => {
    const b = t022Wav();
    for (const offset of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40, 44, 54, 58]) {
      b[offset] ^= 1;
      await expect(read(b), "offset " + offset).rejects.toThrow();
      b[offset] ^= 1;
    }
    const shorter = b.subarray(0, b.length - 2);
    shorter.writeUInt32LE(shorter.length - 8, 4);
    shorter.writeUInt32LE(shorter.length - 62, 58);
    await expect(read(shorter)).rejects.toThrow("50 秒");
  });
});
