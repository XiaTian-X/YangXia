import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { runVoiceAssemble } from "../voice-assemble.ts";
import { verifyVersion, prepareListening, finalizeListening, retireVersion } from "../voice-assembly-library.ts";
import { collectAssembly, type AssemblyInput } from "../voice-reuse.ts";
import { readVoiceRequest } from "../voice-request.ts";
import { prepareResult } from "../voice-delivery.ts";
import { pretty, sha } from "../voice-io.ts";
import { analyzeAssembly } from "../voice-assembly-audio.ts";
import { signal, syntheticRequest, syntheticWavs } from "./voice-assembly-fixture.ts";

// 仅在测试进程替换参照表，命令行不提供切换白名单或忽略核听的选项。
const batch = vi.hoisted(() => ({ male: "", female: "", evidence: "", excluded: "" }));
vi.mock("../voice-reuse-reference.ts", () => ({ batch }));
const req = syntheticRequest(), sounds = syntheticWavs(req);
const reference = analyzeAssembly(req, sounds);
const rows = req.items.map((it, i) => ({ id: it.id, g: req.timbre, text: it.text, say: it.text,
  hash: reference.report.measured[i].pcmSha256, sourceHash: sha(sounds.get(it.id)!),
  isNew: i < 10 || i >= 27 && i < 34, role: i === 43 ? "M_A_cue" : it.anchor, orig: "old-" + i + ".wav", file: it.file }));
const other = signal(4200, 89);
const evidence = pretty({ flow: { male: { rows }, female: { rows: [{ sourceHash: sha(other), hash: "" }] } } });
const excluded = pretty([{ sourceHash: sha(signal(4200, 130)), hash: "" }]);
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
let root: string, library: string, input: AssemblyInput;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "assembly-test-"));
  library = join(root, "library");
  input = { request: join(root, "request.json"), evidence: join(root, "prior.json"), legacy: join(root, "old"),
    returned: join(root, "new"), excluded: join(root, "excluded.json"), splice: [], results: [], select: [] };
  writeFileSync(input.request, pretty(req));
  writeFileSync(input.evidence, evidence);
  batch.male = sha(pretty(req)); batch.evidence = sha(evidence);
  batch.excluded = sha(excluded); writeFileSync(input.excluded!, excluded);
  for (const [i, row] of rows.entries()) {
    const file = row.isNew ? join(input.returned, i < 27 ? "words" : "phrases", row.file) : join(input.legacy, row.orig);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, sounds.get(row.id)!);
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function draft() {
  const result = prepareListening(library, input);
  const dir = dirname(result.listening);
  const data = { schema: "yangxia.listening/1", timbre: result.timbre, lock: result.lock,
    decisions: reference.units.map(u => ({ id: u.id, hash: u.sha256, decision: "heard" })) };
  const a = { library, lock: result.lock, actor: "sample", basis: "fixture", receipt: join(root, "listen.json") };
  writeFileSync(a.receipt, pretty(data));
  return { dir, a, data, answer: "核定男声 " + result.lock.slice(0, 12) };
}
function supplement(i: number, take: number, revision = "voxcpm2-local", bytes = signal(4010, 30)) {
  const sub = join(root, "take-" + take);
  mkdirSync(sub);
  writeFileSync(join(sub, req.items[i].file), bytes);
  prepareResult(readVoiceRequest(input.request), sub, take, revision);
  return { ...input, results: [join(sub, "result.json")], select: [rows[i].id + "=" + take] };
}

describe("旧件选择与原任务分开", () => {
  it("旧制作记录不补造，角色差异和新件选版留痕", () => {
    const { inventory } = collectAssembly(input);
    expect(inventory.entries.filter(r => r.origin === "legacy")).toHaveLength(59);
    expect(inventory.entries[43]).toMatchObject({ id: "phrase:27", roleDifference: true, take: null,
      role: "M_A_cue", anchor: "M_B_coach", productionJob: null, revision: null });
    expect(inventory.entries[0]).toMatchObject({ origin: "return", productionJob: req.jobId, take: 1 });
    expect(collectAssembly(supplement(43, 2)).inventory.entries[43]).toMatchObject({ id: "phrase:27",
      take: 2, role: "M_B_coach", origin: "replacement" });
  });
  it("拒绝不同任务、改写上轮记录或原件、链接和伪授权选项", async () => {
    writeFileSync(input.request, pretty(syntheticRequest("female")));
    expect(() => collectAssembly(input)).toThrow(/仅接受/);
    writeFileSync(input.request, pretty(req)); writeFileSync(input.evidence, pretty({ allowPublish: true }));
    expect(() => collectAssembly(input)).toThrow(/技术核验/);
    writeFileSync(input.evidence, evidence);
    const path = join(input.legacy, rows[42].orig);
    writeFileSync(path, sounds.get(rows[43].id)!);
    expect(() => collectAssembly(input)).toThrow(/摘要/);
    rmSync(path); symlinkSync(join(input.legacy, rows[43].orig), path);
    expect(() => collectAssembly(input)).toThrow(/链接/);
    await expect(runVoiceAssemble(["review", "--approved", "yes"])).rejects.toThrow(/选项/);
  });
  it("不允许旧件、另一音色、退役文件或换容器的旧声音重新标为补录", () => {
    const old = sounds.get("phrase:27")!;
    // 在合法 WAV 末尾放一个 INFO 注释，文件摘要变化，采样保持不变。
    const changed = Buffer.concat([old, Buffer.from("LIST\x0e\0\0\0INFOICMT\x02\0\0\0a\0", "latin1")]);
    changed.writeUInt32LE(changed.length - 8, 4);
    for (const [n, bytes] of [old, other, signal(4200, 130), changed].entries()) {
      expect(() => collectAssembly(supplement(43, 2 + n, undefined, bytes))).toThrow(/不能重标/);
    }
    expect(() => collectAssembly({ ...supplement(43, 7), excluded: undefined })).toThrow(/查重表/);
  });
  it("不允许冲突降格、同号换件、漏选、撤词元或空槽", () => {
    expect(() => collectAssembly(supplement(0, 1))).toThrow(/同号/);
    const other = supplement(1, 2, "different");
    expect(() => collectAssembly(other)).toThrow(/版本不一致/);
    expect(() => collectAssembly({ ...other, select: [] })).toThrow(/选版|指明/);
    for (const splice of [["tok:10"], ["phrase:xyz"], ["phrase:11", "phrase:11"]]) {
      expect(() => collectAssembly({ ...input, splice })).toThrow(/可选整句/);
    }
  });
});

describe("本机试听、核定与停用", () => {
  it("未核听先生成复听资料，无成品。核听记录不可夹带授权，跨版无效", () => {
    const { a, data, dir } = draft();
    expect(readdirSync(dir)).not.toContain("android");
    expect(verifyVersion(library, a.lock, a.receipt)).toMatchObject({ status: "review", heard: 147 });
    for (const modified of [{ actor: "approved" }, { timbre: "female" }, { lock: "x" },
      { decisions: [data.decisions[1], data.decisions[1]] }, { decisions: [ { ...data.decisions[1], hash: "other" }] }]) {
      writeFileSync(a.receipt, pretty({ ...data, ...modified }));
      expect(() => verifyVersion(library, a.lock, a.receipt)).toThrow(/记录/);
    }
    writeFileSync(join(dir, "听辨.html"), "changed");
    expect(() => verifyVersion(library, a.lock)).toThrow(/听辨/);
  });
  it("改拼读保留原槽，不带过关联整句、异议项和原拍，旧记录不能核定新选版", () => {
    const { a, data } = draft();
    data.decisions[0].decision = "redo"; writeFileSync(a.receipt, pretty(data));
    const next = prepareListening(library, { ...input, splice: ["phrase:27"] }, { previous: a.lock, receipt: a.receipt });
    const dir = dirname(next.listening);
    const carried = json(join(dir, "assembly.json")).carried;
    expect(carried).toHaveLength(122);
    for (const id of ["item-1", "item-44", "splice-44", "sequence", "context-digits"]) expect(carried).not.toContain(id);
    expect(json(join(dir, "selection.lock.json")).choices[43]).toMatchObject({ id: "phrase:27", origin: "splice" });
    expect(() => verifyVersion(library, next.lock, a.receipt)).toThrow(/选版/);
    expect(verifyVersion(library, a.lock).status).toBe("review");
  });
  it("未核、返工或取消，不能定稿。本人决定后换件也不落盘", async () => {
    const { a, data, answer } = draft();
    const yes = vi.fn(async () => answer);
    writeFileSync(a.receipt, pretty({ ...data, decisions: data.decisions.slice(1) }));
    await expect(finalizeListening(input, a, yes)).rejects.toThrow(/未确认/);
    data.decisions[2].decision = "redo"; writeFileSync(a.receipt, pretty(data));
    await expect(finalizeListening(input, a, yes)).rejects.toThrow(/待处理/);
    expect(yes).not.toHaveBeenCalled();
    data.decisions[2].decision = "heard"; writeFileSync(a.receipt, pretty(data));
    await expect(finalizeListening(input, a, async () => "no")).rejects.toThrow(/未获得/);
    await expect(finalizeListening(input, a, async () => {
      writeFileSync(join(input.legacy, rows[41].orig), "other"); return answer;
    })).rejects.toThrow(/摘要/);
    expect(readdirSync(library).some(f => f.startsWith("archive-"))).toBe(false);
  }, 30_000);
  it("独立重建与回读，拒绝重复核定、更改实物与停用后恢复", async () => {
    const { a, answer } = draft();
    const result = await finalizeListening(input, a, async () => answer);
    expect(result.allowPublish).toBe(false);
    expect(verifyVersion(library, a.lock).status).toBe("local-archive");
    await expect(finalizeListening(input, a, async () => answer)).rejects.toThrow(/已核定/);
    writeFileSync(join(result.dir, "android/audio_pcm.gz"), "changed");
    expect(() => verifyVersion(library, a.lock)).toThrow(/内容已变更/);
    retireVersion(library, a.lock, "version");
    expect(() => prepareListening(library, input)).toThrow(/停用/);
  }, 30_000);
  it("先后两次送不同原件不能覆盖同编号，停用后也不能换容器恢复", () => {
    const patch = supplement(43, 2);
    const version = prepareListening(library, patch);
    const previous = join(root, "take-2");
    rmSync(previous, { recursive: true });
    expect(() => prepareListening(library, supplement(43, 2, undefined, signal(4096, 28)))).toThrow(/同号/);
    const wav = signal(4010, 30);
    const wrapped = Buffer.concat([wav, Buffer.from("LIST\x0e\0\0\0INFOICMT\x02\0\0\0b\0", "latin1")]);
    wrapped.writeUInt32LE(wrapped.length - 8, 4);
    expect(() => prepareListening(library, supplement(43, 3, undefined, wrapped))).toThrow(/其他选版/);
    retireVersion(library, version.lock, "source", "phrase:27");
    expect(() => prepareListening(library, supplement(43, 4, undefined, wrapped))).toThrow(/停用/);
  }, 20_000);
  it("按来源停用追到其他版本，保留未用这一整句的选版。缺登记和写入冲突不放行", () => {
    const { a } = draft();
    const changed = prepareListening(library, { ...input, splice: ["phrase:11"] });
    const clean = prepareListening(library, { ...input, splice: ["phrase:27"] });
    expect(retireVersion(library, a.lock, "source", "phrase:27").stopped).toHaveLength(2);
    expect(() => verifyVersion(library, changed.lock)).toThrow(/停用/);
    expect(verifyVersion(library, clean.lock).status).toBe("review");
    mkdirSync(join(library, "writing-lock"));
    expect(() => retireVersion(library, clean.lock, "rights")).toThrow(/写入/);
    rmSync(join(library, "writing-lock"), { recursive: true });
    retireVersion(library, clean.lock, "rights");
    expect(() => verifyVersion(library, clean.lock)).toThrow(/停用/);
    rmSync(join(library, "library.json"));
    expect(() => prepareListening(library, input)).toThrow(/未登记/);
  }, 20_000);
});
