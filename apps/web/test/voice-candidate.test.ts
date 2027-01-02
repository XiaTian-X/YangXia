import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { checkLocalVoices } from "../src/pages/voice-review/candidate.ts";
import { voiceManifestPayload, type VoiceCandidate } from "../../../scripts/voice-candidate-schema.ts";
import { exampleVoice } from "./voice-candidate-fixture.ts";

const root = mkdtempSync(join(tmpdir(), "local-voice-"));
const out = join(root, "check");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function files(folder: string, change?: (c: VoiceCandidate) => void) {
  return readdirSync(folder, { recursive: true, withFileTypes: true }).filter(x => x.isFile()).map(f => {
    const path = join(f.parentPath, f.name);
    let bytes = readFileSync(path);
    if (f.name === "candidate.json" && change) {
      const c = JSON.parse(bytes.toString());
      change(c);
      c.manifestDigest = sha(voiceManifestPayload(c));
      bytes = Buffer.from(JSON.stringify(c));
    }
    return Object.assign(new File([new Uint8Array(bytes)], f.name), { webkitRelativePath: path.slice(root.length + 1) });
  });
}
beforeAll(() => {
  exampleVoice(root, "explanation");
  exampleVoice(root, "short", true);
}, 30000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

it("本机候选 · 同目录读出真实工具生成的讲解小样和含整句的完整短包", async () => {
  const results = await checkLocalVoices(files(out));
  expect(results).toHaveLength(2);
  for (const r of results) {
    if ("problem" in r) throw Error(r.problem);
    const { candidate: c, clips } = r.voice;
    expect(c.allowPublish).toBe(false);
    if (c.kind === "explanation") {
      expect(c.proofOnly).toBe(true);
      expect(clips.map(x => x.samples.length / x.rate)).toEqual([18, 5, 6, 30]);
    } else {
      expect(c.complete).toBe(true);
      expect(c.requestedCount).toBe(28);
      expect(clips.some(x => x.unit.id === "context-digits")).toBe(true);
    }
  }
});
it("本机候选 · 只读白名单文件，单个候选的坏文件不影响另一份", async () => {
  const selected = files(out);
  const first = selected.find(f => f.webkitRelativePath.endsWith("explanation/review/u001.wav"))!;
  const broken = Object.assign(new File([new Uint8Array(first.size)], first.name), { webkitRelativePath: first.webkitRelativePath });
  const extra = Object.assign(new File([], "private.wav"), { webkitRelativePath: "check/explanation/private.wav",
    arrayBuffer: () => { throw Error("误读"); } });
  const result = await checkLocalVoices([extra, ...selected.map(f => f === first ? broken : f)]);
  expect(result.filter(r => "voice" in r)).toHaveLength(1);
  expect(result).toContainEqual({ problem: expect.stringContaining("已变化") });
});
it("本机候选 · 复用目录提示回到原听辨页，混入 candidate 也不读取、不影响另一份", async () => {
  let reads = 0;
  const marker = (path: string) => Object.assign(new File([], path.split("/").at(-1)!), {
    webkitRelativePath: path,
    arrayBuffer: () => { reads++; throw Error("不应读取复用文件"); },
  });
  for (const path of ["review/MASTER_MANIFEST.json", "男声/听辨.html", "男声/review/MASTER_MANIFEST.json",
    "男声/assembly.json", "男声/selection.lock.json", "男声/inventory.json"]) {
    const [r] = await checkLocalVoices([marker(path), marker(path.split("/")[0] + "/candidate.json")]);
    expect(r).toEqual({ problem: expect.stringMatching(/仅供本机复听.*不能按本人录音发布.*听辨\.html/) });
  }
  const results = await checkLocalVoices([...files(out), marker("check/short/assembly.json")]);
  expect(results).toHaveLength(2);
  expect(results).toContainEqual({ problem: expect.stringContaining("听辨.html") });
  expect(results).toContainEqual({ voice: expect.objectContaining({ candidate: expect.objectContaining({ kind: "explanation" }) }) });
  expect(reads).toBe(0);
});
it("本机候选 · 禁止把受限试样变成可发布、单独播放第二段或夹带额外路径", async () => {
  const edits: ((c: VoiceCandidate) => void)[] = [
    c => { Object.assign(c, { allowPublish: true }); },
    c => { c.reviewUnits[0].itemIds.shift(); },
    c => { c.files[0].file = "../reference.wav"; },
    c => { c.proofOnly = false; c.complete = true; },
    c => { c.issues = []; },
    c => { c.reviewUnits[0].durationMs = 0; },
    c => { c.rulesVersion = "unknown"; },
  ];
  for (const edit of edits) {
    const [r] = await checkLocalVoices(files(join(out, "explanation"), edit));
    expect(r).toHaveProperty("problem");
  }
});
