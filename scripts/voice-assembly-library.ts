// 本机核听库。保留每个版本，复听与定稿分目录；停用状态在目录外，不能从旧版成品反向恢复。
import { mkdirSync, lstatSync, readdirSync, renameSync, rmdirSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { verifyAndroidOfflinePack } from "./android-voice-pack.ts";
import { buildAssemblyAudio } from "./voice-assembly-audio.ts";
import { analyzeSelection, carryOver, describeFiles, digest, marker, readFeedback, readSelection,
  reviewFiles, type Selection } from "./voice-assembly-review.ts";
import { checkVoiceOutput, pretty, readJson, readLocal, readdirSafe, requireVoice, safePath,
  saveNewDirectory, sha } from "./voice-io.ts";
import { type AssemblyInput, type Inventory } from "./voice-reuse.ts";

type Version = { lock: string; timbre: string; preview: string; files: Record<string, string>;
  bindings: Record<string, { pcm: string; take: number | null }>;
  archive?: string; decision?: { at: string; basis: string; actor: string; receipt: string } };
type Stop = { lock: string; reason: "version" | "source" | "rights"; at: string; files: string[] };
type Registry = { schema: "yangxia.listening-library/1"; versions: Version[]; stops: Stop[] };
const hex = (s: unknown) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const regular = (s: string) => lstatSync(s, { throwIfNoEntry: false });
const db = "library.json";

function load(home: string): Registry {
  const { records, checksum } = readJson(readLocal(safePath(home, db), 16 << 20)) as { records: Registry; checksum: string };
  requireVoice(records?.schema === "yangxia.listening-library/1" && digest(records) === checksum &&
    Array.isArray(records.versions) && Array.isArray(records.stops), "核听库登记损坏，请先核对最近的完整记录和停用情况。");
  return records;
}
function write(home: string, records: Registry) {
  const data = pretty({ records, checksum: digest(records) });
  requireVoice(data.length <= 16 << 20, "登记过大，请先整理核听库。");
  const tmp = join(home, "writing-lock", "new.json");
  writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
  try { renameSync(tmp, join(home, db)); } finally { if (regular(tmp)) unlinkSync(tmp); }
}
function update<T>(home: string, create: boolean, action: (records: Registry) => T): T {
  checkVoiceOutput(home);
  if (create) mkdirSync(home, { recursive: true, mode: 0o700 });
  const mutex = safePath(home, "writing-lock");
  requireVoice(!regular(mutex), "这份核听库另有写入或上次操作中断，请先核实再试。");
  mkdirSync(mutex, { mode: 0o700 });
  try {
    if (create && !regular(join(home, db))) {
      requireVoice(readdirSync(home).every(f => f === "writing-lock"), "请使用新核听库，不能拿未登记的已有文件恢复状态。");
      write(home, { schema: "yangxia.listening-library/1", versions: [], stops: [] });
    }
    const records = load(home), before = digest(records);
    const result = action(records);
    requireVoice(before === digest(load(home)), "登记已变化，原决定未应用。");
    if (before !== digest(records)) write(home, records);
    return result;
  } finally { rmdirSync(mutex); }
}
function version(records: Registry, lock: string) {
  const found = records.versions.find(v => v.lock === lock);
  requireVoice(hex(lock) && found, "本库没有这一版，请核对完整选用号。");
  return found;
}
// 同一任务中分多次送件也须保持 take 和实物一一对应；不能换容器或换音色重新引入停用素材。
function fingerprints(v: Version, id: string) {
  return [v.files[id], v.bindings[id].pcm];
}
function checkHistory(records: Registry, current: Version) {
  for (const prev of records.versions) {
    for (const [id, { take, pcm }] of Object.entries(current.bindings)) {
      if (prev.timbre === current.timbre && prev.bindings[id]?.take === take) {
        requireVoice(prev.files[id] === current.files[id] && prev.bindings[id].pcm === pcm,
          id + " 与本库已登记的同号选版内容冲突，请另交新 take。");
      }
      for (const [key, value] of Object.entries(prev.bindings)) {
        if (value.pcm !== pcm && prev.files[key] !== current.files[id]) continue;
        requireVoice(prev.timbre === current.timbre && key === id && value.take === take,
          id + " 与本库其他选版重复，不能改记为新件。");
      }
    }
  }
}
function active(records: Registry, current: Version) {
  for (const stop of records.stops) {
    requireVoice(stop.lock !== current.lock, "这版已停用，不能恢复旧决定。");
    const blocked = Object.entries(current.files).find(([id]) => fingerprints(current, id).some(h => stop.files.includes(h)));
    requireVoice(!blocked, (blocked?.[0] ?? "") + " 来源已停用，需更换文件或明确排除相关整句。");
  }
}
function folder(home: string, current: Version, kind: "preview" | "archive") {
  return safePath(home, kind + "-" + current.timbre + "-" + current.lock);
}
type Manifest = typeof marker & { lock: string; timbre: string; status: string; files: ReturnType<typeof describeFiles> };
function verifyFiles(dir: string, current: Version, kind: "preview" | "archive") {
  const bytes = readLocal(safePath(dir, "assembly.json"));
  requireVoice(sha(bytes) === current[kind], "清单与已登记的版本不符。");
  const manifest = readJson(bytes) as Manifest;
  const names = new Set(readdirSafe(dir).filter(n => n !== ".DS_Store" && !n.endsWith("/.DS_Store")));
  names.delete("assembly.json");
  requireVoice(manifest.schema === marker.schema && manifest.source === marker.source &&
    manifest.permittedUse === marker.permittedUse && manifest.allowPublish === false &&
    manifest.status === (kind === "preview" ? "review" : "local-archive") &&
    manifest.timbre === current.timbre && manifest.lock === current.lock, "版本、音色或使用范围不一致。");
  for (const f of manifest.files) {
    requireVoice(names.delete(f.file) && sha(readLocal(safePath(dir, f.file), f.bytes)) === f.sha256,
      f.file + " 缺失或内容已变更。");
  }
  requireVoice(!names.size, "版本目录多了文件，请把复听记录另存到目录外。");
  const result = readSelection(dir, current.lock);
  if (kind === "archive") {
    requireVoice(current.decision && current.decision.receipt === sha(readLocal(safePath(dir, "review.json"))),
      "本机核定记录缺失或有变。");
    readFeedback(safePath(dir, "review.json"), current.lock, result.selected, true);
    verifyAndroidOfflinePack(safePath(dir, "android/audio_manifest.json"), safePath(dir, "android/audio_pcm.gz"), current.timbre);
  }
  return result;
}
function save(home: string, current: Version, kind: "preview" | "archive", files: Map<string, Buffer>) {
  const dir = folder(home, current, kind);
  saveNewDirectory(dir, files, path => verifyFiles(path, current, kind));
  verifyFiles(dir, current, kind);
  return dir;
}
function selectedFiles(inventory: Inventory) {
  return Object.fromEntries(inventory.entries.flatMap(e => e.origin !== "splice" ? [[e.id, e.wavSha256] as const] : []));
}

export function prepareListening(home: string, input: AssemblyInput, from?: { previous: string; receipt: string }) {
  const s = analyzeSelection(input);
  return update(home, true, records => {
    const current: Version = { lock: s.lock, timbre: s.request.timbre, preview: "", files: selectedFiles(s.inventory),
      bindings: Object.fromEntries(s.selected.choices.flatMap(c => c.pcm ? [[c.id, { pcm: c.pcm, take: c.take }]] : [])) };
    active(records, current);
    checkHistory(records, current);
    let carried: string[] = [];
    if (from) {
      const prev = version(records, from.previous);
      active(records, prev);
      requireVoice(prev.timbre === current.timbre && prev.lock !== current.lock, "请在同一音色内选择改动前的另一版。");
      const { inventory, selected } = verifyFiles(folder(home, prev, "preview"), prev, "preview");
      const feedback = readFeedback(from.receipt, prev.lock, selected, false);
      carried = carryOver(s, selected, inventory, feedback);
    }
    const files = reviewFiles(s, carried, from?.previous ?? null);
    current.preview = sha(files.get("assembly.json")!);
    const exists = records.versions.find(v => v.lock === s.lock);
    if (exists) requireVoice(exists.preview === current.preview, "已有相同选版但初始复听记录不同，请按原参数继续。");
    else records.versions.push(current);
    const dir = save(home, current, "preview", files);
    return { lock: s.lock, timbre: current.timbre, status: "review", listening: join(dir, "听辨.html"),
      retained: s.clips.size, units: s.page.units.length, carried: carried.length, technicalNotes: s.report.issues.length };
  });
}

export function verifyVersion(home: string, lock: string, receipt?: string) {
  const records = load(home), current = version(records, lock);
  active(records, current);
  const kind = current.archive ? "archive" : "preview", dir = folder(home, current, kind);
  const { selected } = verifyFiles(dir, current, kind);
  const feedback = receipt ? readFeedback(receipt, lock, selected, false) : null;
  const heard = new Set(feedback?.decisions.filter(d => d.decision === "heard").map(d => d.id));
  const pending = selected.units.filter(u => !heard.has(u.id));
  return { lock, timbre: current.timbre, status: current.archive ? "local-archive" : "review", dir,
    ...(feedback ? { heard: heard.size, remaining: pending.length, next: pending[0]?.label,
      feedback: feedback.decisions.filter(d => d.decision !== "heard").map(d =>
        ({ decision: d.decision, unit: selected.units.find(u => u.id === d.id) })) } : {}) };
}

export function retireVersion(home: string, lock: string, reason: string, id?: string) {
  return update(home, false, records => {
    const current = version(records, lock);
    requireVoice(reason === "version" || reason === "rights" || reason === "source", "请选择 version、rights 或 source。");
    requireVoice(reason === "source" ? id && Object.hasOwn(current.files, id) : !id, "来源停用须且仅须指定该版已用的一条原件。");
    const files = reason === "version" ? [] : id ? fingerprints(current, id) :
      Object.keys(current.files).flatMap(key => fingerprints(current, key));
    if (!records.stops.some(r => r.lock === lock && r.reason === reason && digest(files) === digest(r.files))) {
      records.stops.push({ lock, reason, at: new Date().toISOString(), files });
    }
    return { stopped: records.versions.filter(v => v.lock === lock ||
      Object.keys(v.files).some(key => fingerprints(v, key).some(f => files.includes(f)))).map(v => v.lock), reason };
  });
}

type Approval = { library: string; lock: string; receipt: string; basis: string; actor: string };
function checkReview(a: Approval, s: Selection) {
  const records = load(a.library), current = version(records, a.lock);
  active(records, current);
  requireVoice(!current.archive && s.lock === a.lock &&
    digest(selectedFiles(s.inventory)) === digest(current.files), "本版已核定或与原复听选项不同，请核对选版。");
  verifyFiles(folder(a.library, current, "preview"), current, "preview");
  return readFeedback(a.receipt, a.lock, s.selected, true);
}

function archiveFiles(s: Selection, receipt: ReturnType<typeof readFeedback>) {
  const files = buildAssemblyAudio(s.request, s.clips);
  files.set("inventory.json", pretty(s.inventory));
  files.set("selection.lock.json", pretty(s.selected));
  files.set("review.json", pretty(receipt));
  files.set("quality.json", pretty(s.report));
  files.set("assembly.json", pretty({ ...marker, timbre: s.request.timbre, lock: s.lock,
    status: "local-archive", files: describeFiles(files) }));
  return files;
}

// 命令行只接受本人现场决定，播放情况、制作方说明和导入清单都不能触发定稿。
export async function finalizeListening(input: AssemblyInput, a: Approval, ask: (prompt: string) => Promise<string>) {
  requireVoice([a.basis, a.actor].every(code => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(code)),
    "请用本机代号记录核定人和实际依据，不填姓名或个人资料。");
  const first = analyzeSelection(input);
  const receipt = checkReview(a, first);
  const label = first.request.timbre === "male" ? "男声" : "女声";
  const confirm = "核定" + label + " " + a.lock.slice(0, 12);
  const old = first.inventory.entries.filter(e => e.origin === "legacy").length;
  const diff = first.inventory.entries.filter(e => e.origin !== "splice" && e.roleDifference).length;
  const answer = await ask([
    "本机核听归档，合成音，禁止发布。未做自动识别。核定人 " + a.actor + "，来源及用途依据 " + a.basis,
    label + " " + a.lock + "，沿用 " + old + " 条旧件，" + diff + " 条按原角色复用，" +
      (76 - first.clips.size) + " 条改为拼读，技术提示 " + first.report.issues.length + " 项。",
    "请本人核实声源、音色、角色差异和用途均有依据，已复听本版并处理提示，接受旧件原制作任务、版本和选版缺证。",
    "同意仅在本机核听归档，请输入「" + confirm + "」，其他输入取消。 ",
  ].join("\n"));
  requireVoice(answer === confirm, "未获得本人核定，未归档。");
  const second = analyzeSelection(input);
  const again = checkReview(a, second);
  requireVoice(digest(receipt) === digest(again), "核听决定已更改，请重新核对。");
  const files = archiveFiles(first, receipt);
  const rebuilt = archiveFiles(second, again);
  requireVoice(files.size === rebuilt.size && [...files].every(([name, bytes]) => rebuilt.get(name)?.equals(bytes)),
    "两次重建结果不同，已停止定稿。");
  return update(a.library, false, records => {
    const current = version(records, a.lock);
    active(records, current);
    requireVoice(!current.archive && digest(checkReview(a, analyzeSelection(input))) === digest(receipt),
      "核定前原件、记录或状态已变。");
    current.archive = sha(files.get("assembly.json")!);
    current.decision = { at: new Date().toISOString(), actor: a.actor, basis: a.basis,
      receipt: sha(files.get("review.json")!) };
    return { lock: a.lock, status: "local-archive", dir: save(a.library, current, "archive", files), allowPublish: false };
  });
}
