import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decode, directionCues, mix, pcmWav } from "../relaxation/audio.ts";
import { blindTrack, comparisonCues, cueLevel } from "../relaxation/blind.ts";
import { checksums } from "../relaxation/pack.ts";
import { prepare } from "../relaxation/render.ts";
import { breathMarks, notice, parts, scores, type Score } from "../relaxation/score.ts";

const rate = 44100;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sound(seconds: number, channels: 1 | 2, frequency = 200) {
  const wav = pcmWav(seconds, channels);
  for (let i = 0; i < (wav.length - 44) / 2; i++) {
    wav.writeInt16LE(Math.round(3000 * Math.sin(2 * Math.PI * frequency * Math.floor(i / channels) / rate)), 44 + 2 * i);
  }
  return wav;
}

function fixture() {
  const score: Score = { ...scores[1], seconds: 6, lines: [[1, 1, "第一句。"], [3, 2, "第二句。"]] };
  const root = mkdtempSync(join(tmpdir(), "yangxia-preview-"));
  roots.push(root);
  const recordings = join(root, "recordings", score.id);
  const tts = join(root, "tts", String(score.rate));
  for (const dir of [recordings, tts]) mkdirSync(dir, { recursive: true });
  for (const { file } of parts(score)) writeFileSync(join(tts, file), sound(0.94, 1));
  const path = join(recordings, parts(score)[0].file);
  return { score, root, path };
}

describe("冥想与放松编辑试听", () => {
  it("每份开头有完整声明，录音窗口互不挤占，分段名随文案改变", () => {
    for (const score of scores) {
      const lines = parts(score);
      expect(lines[0].text).toBe(notice + "。");
      expect(new Set(lines.map(x => x.file)).size).toBe(lines.length);
      for (const [i, line] of lines.entries()) {
        expect(line.start).toBeGreaterThanOrEqual(0);
        expect(line.limit).toBeGreaterThan(0);
        expect(line.start + line.limit).toBeLessThanOrEqual(lines[i + 1]?.start ?? score.seconds);
      }
      expect(parts({ ...score, lines: [[1, 9, "改稿。"]] })[0].file).not.toBe(lines[0].file);
    }
  });

  it("晨间另留准备和收尾，完整三分钟只响四吸六呼提示", () => {
    expect(breathMarks).toHaveLength(36);
    breathMarks.forEach(({ start, direction }, i) => {
      expect(start).toBe(50 + 10 * Math.floor(i / 2) + 4 * (i % 2));
      expect(direction).toBe(i % 2 ? "exhale" : "inhale");
    });
    expect(scores[0].seconds).toBe(240);
    expect(parts(scores[0]).every(x => x.start + x.limit <= 50 || x.start >= 230)).toBe(true);
  });

  it("睡前三行日记顺序与留白，身体扫描从左到右再到头顶，各停 20 秒", () => {
    const [, journal, scan] = scores;
    expect(journal.seconds).toBe(180);
    expect(parts(journal).slice(2).map(x => x.text)).toEqual([
      expect.stringMatching(/第一行.*顺利/), expect.stringMatching(/第二行.*不太顺利/),
      expect.stringMatching(/第三行.*明天最重要/), expect.stringContaining("合上本子"),
    ]);
    const body = ["左脚趾", "左脚掌", "左脚踝", "左边的小腿", "左膝盖", "左边的大腿",
      "右脚趾", "右脚掌", "右脚踝", "右边的小腿", "右膝盖", "右边的大腿",
      "臀部", "腰", "后背", "胸口", "手指", "手臂", "肩膀", "脖子", "下巴", "脸", "头顶"];
    expect(scan.seconds).toBe(600);
    expect(parts(scan).filter(x => x.start >= 60).map(x => [x.start, x.text])).toEqual(
      body.map((name, i) => [60 + i * 20, expect.stringContaining(name)]));
  });

  it("整句同名录音优先，保留原件、余句和总长，音乐与下一句不挪位", () => {
    const { root, path, score } = fixture();
    const bed = decode(sound(6, 2), 2, 6);
    const old = mix(score, prepare(root, score), bed);
    const take = sound(0.75, 1, 320);
    writeFileSync(path, take);
    const lines = prepare(root, score);
    expect(lines.map(x => [x.source, x.start, x.end])).toEqual([["录音", 1, 1.75], ["TTS", 3, 4]]);
    const next = mix(score, lines, bed);
    expect(next.length).toBe(44 + 6 * 4 * rate);
    expect(next.equals(old)).toBe(false);
    expect(next.subarray(44 + 3 * 4 * rate).equals(old.subarray(44 + 3 * 4 * rate))).toBe(true);
    expect(readFileSync(path).equals(take)).toBe(true);
    expect(() => mix(score, lines, decode(sound(5, 2), 2, 6))).toThrow(/配乐须/);
  });

  it("错稿、超窗、静音、过短和损坏录音不得退回缓存掩盖错误", () => {
    const { root, path, score } = fixture();
    const load = () => prepare(root, score);
    writeFileSync(path, sound(1, 1));
    expect(load()[0].end).toBe(2);
    for (const [wav, message] of [
      [sound(1.1, 1), /超过/], [sound(1, 1, 0), /静音/], [sound(0.2, 1), /过短/],
      [sound(1, 2), /PCM/], [sound(1, 1).subarray(0, 120), /PCM/],
    ] as const) {
      writeFileSync(path, wav);
      expect(load).toThrow(message);
    }
    writeFileSync(path + ".old.wav", sound(1, 1));
    expect(load).toThrow(/不匹配/);
  });
});

describe("本机 Debug 媒体包", () => {
  it("单声和双声分别对齐吸呼的完整能量，保留双声之间的 200 毫秒空档", () => {
    const [rising, beeps] = comparisonCues();
    expect(beeps.inhale.length).toBe(0.04 * rate);
    expect(beeps.exhale.length).toBe(Math.round(0.28 * rate));
    const pulse = beeps.exhale.slice(0, 0.04 * rate);
    expect(pulse.some(x => x !== 0)).toBe(true);
    expect(beeps.exhale.slice(0.04 * rate, 0.24 * rate).every(x => x === 0)).toBe(true);
    expect(beeps.exhale.slice(0.24 * rate)).toEqual(pulse);
    for (const key of ["inhale", "exhale"] as const) {
      expect(Math.abs(cueLevel(rising[key]) - cueLevel(beeps[key]))).toBeLessThan(0.001);
    }
    expect(() => cueLevel(new Int16Array(4))).toThrow(/静音/);
  });

  it("两版均只取晨间同一段原配乐，无旁白、无末拍，36 处提示按原时钟进入左右声道", () => {
    const samples = new Int16Array(240 * rate * 2);
    samples.fill(-19, 0, 50 * rate * 2);
    samples.fill(233, 50 * rate * 2, 230 * rate * 2);
    samples.fill(-17, 230 * rate * 2);
    const music = { samples, gain: 1 };
    for (const cues of comparisonCues()) {
      const wav = blindTrack(music, cues);
      expect(wav.length).toBe(44 + rate * 180 * 4);
      for (const mark of breathMarks) {
        const start = (mark.start - 50) * rate;
        const cue = cues[mark.direction];
        const i = cue.findIndex((x, k) => k >= 441 && Math.abs(x) > 100);
        expect(i).toBeGreaterThanOrEqual(441);
        expect(wav.readInt16LE(44 + (start + i) * 4)).toBe(233 + cue[i]);
        expect(wav.readInt16LE(46 + (start + i) * 4)).toBe(233 + cue[i]);
        expect(wav.readInt16LE(44 + (start + rate) * 4)).toBe(233);
      }
      expect(wav.readInt16LE(wav.length - 2)).toBe(0);
    }
    expect(() => blindTrack({ samples: samples.subarray(0, rate), gain: 1 }, directionCues())).toThrow(/未覆盖/);
  });

  it("防止真人录音进入调试包，普通混音仍能采用，原件校验不受影响", () => {
    const { root, path, score } = fixture();
    const take = sound(1, 1);
    writeFileSync(path, take);
    expect(() => prepare(root, score, true)).toThrow(/只用 TTS/);
    expect(prepare(root, score)[0].source).toBe("录音");
    expect(readFileSync(path).equals(take)).toBe(true);
  });

  it("固定八个中文名称和摘要格式，拒绝额外文件、缺失、空文件和链接", () => {
    const { root } = fixture();
    const dir = join(root, "android");
    mkdirSync(dir);
    const names = ["睡前三行日记.mp3", "睡前三行日记.srt", "睡前身体扫描.mp3", "睡前身体扫描.srt",
      "晨间呼吸锚定.mp3", "晨间呼吸锚定.srt", "试听甲.mp3", "试听乙.mp3"];
    for (const name of names) writeFileSync(join(dir, name), "abc");
    const hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(checksums(dir).trimEnd().split("\n").sort()).toEqual(names.map(name => hash + "  " + name).sort());
    const extra = join(dir, "试听甲.srt"), target = join(dir, names[0]);
    writeFileSync(extra, "方向");
    expect(() => checksums(dir)).toThrow(/五份 MP3/);
    rmSync(extra);
    writeFileSync(target, "");
    expect(() => checksums(dir)).toThrow(/为空/);
    rmSync(target);
    expect(() => checksums(dir)).toThrow(/五份 MP3/);
    symlinkSync(join(dir, names[1]), target);
    expect(() => checksums(dir)).toThrow(/五份 MP3/);
  });
});
