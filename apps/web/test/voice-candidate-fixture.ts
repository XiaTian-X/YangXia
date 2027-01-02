// 用正式命令创建合成测试回件，不载入本机音色、账号或模板。
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { VoiceKind } from "../../../scripts/voice-candidate-schema.ts";

const command = fileURLToPath(new URL("../../../scripts/voice-prepare.ts", import.meta.url));
function prepare(expected: number, ...args: string[]) {
  const r = spawnSync(process.execPath, [command, ...args], { encoding: "utf8" });
  if (r.status !== expected) throw Error(r.stderr + r.stdout);
}

function signal(i: number, gap: boolean) {
  const n = gap ? 712 * 441 : 4410;
  const wav = Buffer.alloc(44 + 2 * n);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(88200, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(2 * n, 40);
  for (let t = 0; t < n; t++) {
    if (gap && t >= 596 * 441 && t < 702 * 441) continue;
    wav.writeInt16LE(Math.round(4000 * Math.sin((i + 10) * .007 * t)), 44 + 2 * t);
  }
  return wav;
}

export function exampleVoice(root: string, kind: VoiceKind, full = false, only?: string) {
  const job = join(root, "job-" + kind), dry = join(root, "dry-" + kind);
  const out = join(root, "check", kind);
  mkdirSync(dry, { recursive: true });
  prepare(0, "request", "--kind", kind, "--timbre", "male", "--anchor-revision", "male-voxcpm2-v1",
    "--out", job, ...(full ? ["--full", ...(kind === "short" ? ["--phrase", "12"] : [])] : []));
  const request = join(job, "request.json");
  const { items } = JSON.parse(readFileSync(request, "utf8")) as { items: { id: string; file: string }[] };
  items.filter(item => !only || only === item.id).forEach((item, i) => writeFileSync(join(dry, item.file), signal(i, item.id === "T022-r1/02")));
  prepare(0, "result", "--request", request, "--dir", dry, "--take", "1", "--revision", "test");
  prepare(full ? 0 : 2, "pack", "--request", request, "--result", join(dry, "result.json"), "--out", out);
  return out;
}
