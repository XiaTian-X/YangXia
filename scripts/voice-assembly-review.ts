import { readJson, readLocal, requireVoice, safePath, sha, pretty } from "./voice-io.ts";
import { canonicalVoiceJson } from "./voice-candidate-schema.ts";
import { analyzeAssembly, type AssemblyUnit } from "./voice-assembly-audio.ts";
import { listeningPage, type ListeningInput } from "./voice-listening-page.ts";
import { collectAssembly, localOnly, type AssemblyInput, type Inventory } from "./voice-reuse.ts";

export const digest = (v: unknown) => sha(canonicalVoiceJson(v));
export const marker = { schema: "yangxia.voice-assembly/1", ...localOnly };
export const describeFiles = (files: Map<string, Buffer>) =>
  [...files].map(([file, bytes]) => ({ file, bytes: bytes.length, sha256: sha(bytes) }));

export function analyzeSelection(input: AssemblyInput) {
  const { request, inventory, wavs } = collectAssembly(input);
  const { clips, report, units, files } = analyzeAssembly(request, wavs);
  const sources: ListeningInput["sources"] = [];
  const choices = inventory.entries.map(entry => {
    if (entry.origin === "splice") return { id: entry.id, origin: entry.origin, tokens: entry.tokens };
    const measurement = report.measured.find(m => m.id === entry.id);
    requireVoice(measurement && measurement.sourceSha256 === entry.wavSha256 &&
      (!entry.expectedPcm || entry.expectedPcm === measurement.pcmSha256), entry.id + " 转换结果与原先核实的 PCM 不符。");
    sources.push({ id: entry.id, origin: entry.origin === "legacy" ? "沿用旧件" : "本次回件",
      role: entry.role + (entry.origin === "replacement" ? "（补交要求，待核）" : ""), anchor: entry.anchor, sha256: measurement.sourceSha256 });
    return { id: entry.id, origin: entry.origin, wav: measurement.sourceSha256,
      pcm: measurement.pcmSha256, take: entry.take, revision: entry.revision, role: entry.role };
  });
  const tools = { node: process.versions.node, zlib: process.versions.zlib, converter: report.converter,
    quality: report.rulesVersion, splice: report.spliceVersion, baseline: report.baselinePcmSha256 };
  const selected = { schema: "yangxia.voice-selection/1", ...localOnly, timbre: request.timbre,
    referenceJob: request.jobId, requestSha256: inventory.requestSha256, inventoryDigest: digest(inventory),
    choices, tools, qualityDigest: digest(report), units };
  const lock = digest(selected);
  const warnings = [
    "旧件保留原角色，原制作任务、精确版本及当时选版不详。本次只按已核对的文件复听。",
    "先辨吸和呼、独立十与短十。领呼期间不报数字，组间的深吸气和慢呼气另听。",
    request.timbre === "male" ? "请听十一到十九的音色衔接，再区分十七、二十七与七十。" :
      "请分清准备下一组和准备下一项，核对五秒及休息九十秒。",
    ...report.issues.map(i => i.id + " · " + i.message),
  ];
  const differences = inventory.entries.filter(e => e.origin !== "splice" && e.roleDifference).length;
  if (differences) warnings.push("有 " + differences + " 条原数字整句使用 A，本次制作要求为 B。请核对是否可按原角色保留。");
  const body = units.map(u => {
    const group = u.kind === "item" ? (u.itemIds[0].startsWith("tok:") ? "词元" : "整句") :
      u.kind === "splice" ? "拼读" : u.kind === "sequence" ? "连听" : "原拍";
    const wav = files.get(u.file);
    requireVoice(wav && sha(wav) === u.sha256, u.id + " 试听文件与清单不符。");
    return { id: u.id, group, label: u.label, text: u.text, keys: u.itemIds,
      hash: u.sha256, wav: wav.toString("base64"), required: true };
  });
  return { request, inventory, selected, lock, report, clips, files,
    page: { timbre: request.timbre, lock, units: body, sources, warnings } };
}
export type Selection = ReturnType<typeof analyzeSelection>;
type Decision = { id: string; hash: string; decision: "heard" | "redo" | "splice" };
type Feedback = { schema: "yangxia.listening/1"; lock: string; timbre: string; decisions: Decision[] };

export function readFeedback(path: string, lock: string, selected: Selection["selected"], complete: boolean) {
  const data = readJson(readLocal(path)) as Feedback;
  requireVoice(data?.schema === "yangxia.listening/1" && data.lock === lock && data.timbre === selected.timbre &&
    Object.keys(data).length === 4 && Array.isArray(data.decisions), "复听记录与本次音色或选版不符，不能跨版确认。");
  const seen = new Set<string>();
  for (const row of data.decisions) {
    const unit = selected.units.find(u => u.id === row?.id);
    requireVoice(unit && !seen.has(row.id) && unit.sha256 === row.hash && Object.keys(row).length === 3 &&
      (row.decision === "heard" || row.decision === "redo" ||
       row.decision === "splice" && unit.kind === "item" && unit.itemIds[0].startsWith("phrase:")),
    "记录中有未知、重复或变更的条目，不能带入其他决定。");
    if (complete) requireVoice(row.decision === "heard", unit.label + " 仍待处理，请修订后重新复听。");
    seen.add(row.id);
  }
  const missing = selected.units.find(u => !seen.has(u.id));
  if (complete && missing) throw Error("还有未确认的内容，请回到听辨页完成：" + missing.label);
  return data;
}

// 沿用的是已核听的单条事实。任一关联词变化，整句和拼读一并重听。原拍与连听每版重听。
function dependencies(unit: AssemblyUnit, inventory: Inventory) {
  const row = inventory.entries[Number(unit.id.split("-")[1]) - 1];
  return digest([unit, row, ...row.tokens.map(id => inventory.entries.find(e => e.id === id))]);
}
export function carryOver(next: Selection, prior: Selection["selected"], inventory: Inventory, receipt: Feedback) {
  if (prior.timbre !== next.selected.timbre || prior.requestSha256 !== next.selected.requestSha256 ||
      digest(prior.tools) !== digest(next.selected.tools) || inventory.evidenceSha256 !== next.inventory.evidenceSha256) return [];
  return next.selected.units.filter(u => {
    if (u.kind !== "item" && u.kind !== "splice") return false;
    const old = prior.units.find(p => p.id === u.id);
    return old && dependencies(old, inventory) === dependencies(u, next.inventory) &&
      receipt.decisions.some(d => d.id === u.id && d.decision === "heard");
  }).map(u => u.id);
}

export function reviewFiles(s: Selection, carried: string[], previous: string | null) {
  const files = new Map(s.files);
  const identity = { ...marker, timbre: s.request.timbre, lock: s.lock, status: "review" };
  files.set("review/MASTER_MANIFEST.json", pretty(identity));
  files.set("inventory.json", pretty(s.inventory));
  files.set("selection.lock.json", pretty(s.selected));
  files.set("quality.json", pretty(s.report));
  files.set("听辨.html", Buffer.from(listeningPage({ ...s.page, carried })));
  files.set("assembly.json", pretty({ ...identity, carried, previous, files: describeFiles(files) }));
  return files;
}

export function readSelection(dir: string, lock: string) {
  const selected = readJson(readLocal(safePath(dir, "selection.lock.json"))) as Selection["selected"];
  const inventory = readJson(readLocal(safePath(dir, "inventory.json"))) as Inventory;
  requireVoice(digest(selected) === lock && selected.inventoryDigest === digest(inventory), "选版或来源清单已变更。");
  return { selected, inventory };
}
