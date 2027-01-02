// 个人手机采用与单音色核听分开。只暂存两对安卓资源，采用依据和旧录音清单都留在本机。
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { checkOutputDirectory, stageAndroidVoicePack, verifyAndroidOfflinePack } from "./android-voice-pack.ts";
import { readJson, readLocal, requireVoice, safePath, sha } from "./voice-io.ts";

const names = ["female", "male"] as const;
const manifest = "audio_manifest.json", audio = "audio_pcm.gz";
const digest = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
type Voice = typeof names[number];
type Binding = { lock: string; manifestSha256: string; gzipSha256: string; pcmSha256: string };
type Adoption = { schema: string; target: string; allowPublish: boolean; voices: Record<Voice, Binding> };

function snapshot(root: string, name: Voice, binding: Binding) {
  requireVoice(binding && [binding.lock, binding.manifestSha256, binding.gzipSha256, binding.pcmSha256].every(digest),
    name + " 缺少整版选用号或文件摘要。");
  const dir = safePath(root, name + "/android");
  const index = readLocal(safePath(dir, manifest), 2 << 20);
  const gz = readLocal(safePath(dir, audio), 64 << 20);
  requireVoice(readdirSync(dir).length === 2, name + " 的 android 目录只允许一份清单和一份压缩音频。");
  requireVoice(sha(index) === binding.manifestSha256 && sha(gz) === binding.gzipSha256,
    name + " 文件与本人采用的版本不符。");
  const data = readJson(index) as { timbre: string; entries: Record<string, unknown> };
  requireVoice(data?.timbre === name, name + " 音色与清单不符。");
  return { index, gz, ids: Object.keys(data.entries).sort() };
}

export function stageDualVoice(root: string, dest: string) {
  requireVoice(isAbsolute(root) && isAbsolute(dest), "采用目录和构建目录都须为绝对路径。");
  const record = safePath(root, "adoption.json");
  const bytes = readLocal(record);
  const m = readJson(bytes) as Adoption;
  requireVoice(m?.schema === "yangxia.private-short-adoption/1" && m.target === "owner-devices" &&
    m.allowPublish === false && m.voices && Object.keys(m.voices).length === 2,
    "需要适用于本人手机的双音色采用记录，不能直接使用核听目录。");
  const sources = names.map(name => snapshot(root, name, m.voices[name]));
  requireVoice(m.voices.female.lock !== m.voices.male.lock && m.voices.female.pcmSha256 !== m.voices.male.pcmSha256,
    "两套音色不能共用同一次选用或同一段音频。");
  requireVoice(JSON.stringify(sources[0].ids) === JSON.stringify(sources[1].ids), "两套短口令的条目不一致。");

  checkOutputDirectory(dest);
  mkdirSync(dest, { recursive: true });
  const base = realpathSync(root) + sep, out = realpathSync(dest) + sep;
  requireVoice(!base.startsWith(out) && !out.startsWith(base), "不能重叠使用原件与构建目录。");
  const tmp = mkdtempSync(join(dest, ".dual-"));
  try {
    for (const [i, name] of names.entries()) {
      const dir = join(tmp, "input-" + name);
      mkdirSync(dir);
      writeFileSync(join(dir, manifest), sources[i].index, { mode: 0o600 });
      writeFileSync(join(dir, audio), sources[i].gz, { mode: 0o600 });
      const staged = join(tmp, name);
      stageAndroidVoicePack(dir, staged);
      const r = verifyAndroidOfflinePack(join(staged, manifest), join(staged, audio), name);
      requireVoice(r.phraseCount === 49 && r.pcmSha256 === m.voices[name].pcmSha256 &&
        sha(readLocal(join(staged, audio), 64 << 20)) === m.voices[name].gzipSha256,
        name + " 缺少整句或音频与采用记录不符。");
    }
    // 两份都成功才能更新构建输入，避免一半用新件、一半沿用上次的暂存。
    requireVoice(bytes.equals(readLocal(record)), "采用记录已变更，请重新核对。");
    for (const name of names) {
      const target = safePath(dest, name);
      const st = lstatSync(target, { throwIfNoEntry: false });
      requireVoice(!st || st.isDirectory(), "构建子目录不能是链接。");
      checkOutputDirectory(target);
      mkdirSync(target, { recursive: true });
    }
    for (const name of names) for (const file of [manifest, audio]) {
      renameSync(join(tmp, name, file), join(dest, name, file));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, dest, extra] = process.argv.slice(2);
  requireVoice(root && dest && extra === undefined, "请指定本人采用目录与构建输出目录。");
  stageDualVoice(root, dest);
}
