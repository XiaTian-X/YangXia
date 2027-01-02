import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyAndroidOfflinePack } from "../android-voice-pack.ts";
import { stageDualVoice } from "../stage-dual-voice.ts";
import { analyzeAssembly, buildAssemblyAudio } from "../voice-assembly-audio.ts";
import { pretty, sha } from "../voice-io.ts";
import { syntheticRequest, syntheticWavs } from "./voice-assembly-fixture.ts";

const manifest = "audio_manifest.json", audio = "audio_pcm.gz";
function pack(timbre: "female" | "male") {
  const req = syntheticRequest(timbre);
  const { clips } = analyzeAssembly(req, syntheticWavs(req));
  const files = buildAssemblyAudio(req, clips);
  const index = files.get("android/" + manifest)!, gz = files.get("android/" + audio)!;
  const m = JSON.parse(index.toString());
  return { index, gz, record: { lock: sha(timbre), manifestSha256: sha(index), gzipSha256: sha(gz), pcmSha256: m.pcmSha256 } };
}
const sets = { female: pack("female"), male: pack("male") };
const names = ["female", "male"] as const;
function adoption() {
  return { schema: "yangxia.private-short-adoption/1", target: "owner-devices", allowPublish: false,
    voices: { male: { ...sets.male.record }, female: { ...sets.female.record } } };
}
let tmp: string, root: string, dest: string, record: string;
const stage = () => stageDualVoice(root, dest);
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "dual-assets-"));
  root = join(tmp, "input");
  dest = join(tmp, "out");
  record = join(root, "adoption.json");
  for (const name of names) {
    const dir = join(root, name, "android");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, manifest), sets[name].index);
    writeFileSync(join(dir, audio), sets[name].gz);
    writeFileSync(join(root, name, "review.json"), "{}");
  }
  writeFileSync(record, pretty(adoption()));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("本人手机双音色暂存", () => {
  it("两套均可读回，重建覆盖上次暂存，不复制采用记录和核听资料", () => {
    stage();
    writeFileSync(join(dest, "male", audio), "stale");
    stage();
    expect(readdirSync(dest).sort()).toEqual(["female", "male"]);
    for (const name of names) {
      const folder = join(dest, name);
      expect(readdirSync(folder).sort()).toEqual([manifest, audio]);
      expect(readFileSync(join(folder, audio)).equals(sets[name].gz)).toBe(true);
      expect(verifyAndroidOfflinePack(join(folder, manifest), join(folder, audio), name)).toMatchObject({
        phraseCount: 49, cueCount: 16, voiceCount: 27, pcmSha256: sets[name].record.pcmSha256,
      });
    }
  });
  it("不接受仅供复听、缺凭据、重复字段、复用同一版本的输入", () => {
    for (const bad of [{ target: "local-review" }, { allowPublish: true }, { voices: {} }, { schema: "yangxia.voice-assembly/1" }]) {
      writeFileSync(record, pretty({ ...adoption(), ...bad }));
      expect(stage).toThrow(/采用记录/);
    }
    const m = adoption();
    m.voices.male.lock = m.voices.female.lock;
    writeFileSync(record, pretty(m));
    expect(stage).toThrow(/共用/);
    writeFileSync(record, '{"target":"local-review",' + JSON.stringify(adoption()).slice(1));
    expect(stage).toThrow(/重复/);
    rmSync(record);
    expect(stage).toThrow();
  });
  it("音色互换后重算摘要仍拦截，缺文件时不能依赖旧缓存", () => {
    stage();
    const m = adoption(), dir = join(root, "male", "android");
    m.voices.male = sets.female.record;
    writeFileSync(record, pretty(m));
    writeFileSync(join(dir, audio), sets.female.gz);
    writeFileSync(join(dir, manifest), sets.female.index);
    expect(stage).toThrow(/音色与清单/);
    rmSync(join(dir, manifest));
    expect(stage).toThrow();
    expect(readFileSync(join(dest, "male", audio)).equals(sets.male.gz)).toBe(true);
  });
  it("不接受改动的实物、压缩文件、PCM 摘要和额外文件", () => {
    for (const key of ["manifestSha256", "gzipSha256", "pcmSha256"] as const) {
      const m = adoption();
      m.voices.male[key] = "0".repeat(64);
      writeFileSync(record, pretty(m));
      expect(stage).toThrow(/不符/);
    }
    writeFileSync(record, pretty(adoption()));
    const extra = join(root, "female", "android", "unreviewed.wav");
    writeFileSync(extra, "extra");
    expect(stage).toThrow(/只允许/);
    rmSync(extra);
    rmSync(join(root, "male", "android", audio));
    symlinkSync(join(root, "female", "android", audio), join(root, "male", "android", audio));
    expect(stage).toThrow(/链接/);
  });
});
