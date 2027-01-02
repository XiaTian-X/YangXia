#!/usr/bin/env node
// 仅在本机制作独立的站点候选。核定、确定对象和实际发布是三个独立动作。
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectShortPack } from "./voice-pack-media.ts";
import { pretty, readJson, readLocal, readdirSafe, requireVoice, safePath, saveNewDirectory } from "./voice-io.ts";
import { digestKeys, maxIndex, maxPack, maxSheet, onlyLocal, packFiles, readSiteSheet,
  sourceStatements, type PackEvidence, type SiteSheet } from "./voice-pack-cli-schema.ts";

const help = `养夏 · 独立短口令站点候选。离线核对，不连接站点。
npm run --silent voice:packs -- inspect <独立制作目录>
  目录只放 audio_manifest.json 和 audio_pcm.gz。不要选择核听件、个人采用目录或从手机提取的文件。
  只输出待填写核定单。请另存至目录外的新文件，技术通过不代表读音和使用范围获准。
npm run voice:packs -- prepare <独立制作目录> <站点核定单.json> <新目录>
  在目录外另存 inspect 输出的 JSON。核对实际来源和站点下发依据，由本人填写以下各项。
  sourceKind 选 recorded 或 synthetic，sourceStatement 对应原句
    recorded  ${sourceStatements.recorded}
    synthetic ${sourceStatements.synthetic}
  sourceRef 填站点依据编号（1–80 位，字母数字开头，可含点、短横线、下划线，不填姓名、路径或凭据）。
  permittedUse 填 site-self（仅本人）或 site-family（指定家庭成员或设备），须与依据相符。
  validUntil 填 UTC 截止时刻（如 2028-01-01T00:00:00.000Z），仅在明确无固定截止时填 until-revoked。
  仅在有独立依据确认内置前代身份、声线、适用范围和兼容性并获准提交其编号时，另加 supersedes，填前代 contentId。
  不得从私人采用包或手机反查前代。无前代依据就省略该字段，两套声音并列。
  逐一核实全部角色、口令和整句的原声与实际衔接后，本人才能将 allRolesReviewed 改为 true。
npm run voice:packs -- check <站点候选目录>
  复验通过后，在系统管理 → 跟练声音 → 短口令 → 检查文件选候选目录，核对差异后再授权。`;

function inputFiles(path: string, site: boolean) {
  const dir = resolve(path);
  const names = readdirSafe(dir);
  const expected = site ? packFiles : packFiles.slice(0, 2);
  requireVoice(names.length === expected.length && expected.every(name => names.includes(name)), onlyLocal);
  // 不接受从核听目录、个人采用目录中直接选中的 android/ 或某个音色子目录。
  const canonical = realpathSync(dir);
  for (const root of [dirname(canonical), dirname(dirname(canonical))]) {
    requireVoice(!["adoption.json", "candidate.json", "assembly.json", "inventory.json", "selection.lock.json",
      "听辨.html", "MASTER_MANIFEST.json"].some(file => existsSync(join(root, file))), onlyLocal);
  }
  const manifest = readLocal(safePath(dir, packFiles[0]), maxIndex);
  const gzip = readLocal(safePath(dir, packFiles[1]), maxPack);
  requireVoice(4 + manifest.length + gzip.length <= maxPack, "本次上传的索引与声音合计不得超过 16 MiB。");
  const index = readJson(manifest) as { timbre?: string };
  const timbre = index?.timbre;
  requireVoice(timbre === "male" || timbre === "female", "独立制作件须有明确的男声 male 或女声 female 标记。");
  const info = inspectShortPack(manifest, gzip, timbre);
  const evidence: PackEvidence = { timbre, contentId: info.contentId, compatId: info.compatId,
    manifestSha256: info.manifestSha256, gzipSha256: info.gzipSha256, pcmSha256: info.pcmSha256 };
  return { manifest, gzip, evidence, phraseCount: info.phraseCount };
}

function verify(sheet: SiteSheet, expected: PackEvidence) {
  requireVoice(sheet.timbre === expected.timbre && digestKeys.every(key => sheet[key] === expected[key]),
    "文件或核定依据已变化，请从 inspect 开始重新核对，不能沿用原确认。");
}

export function checkSitePack(dir: string) {
  const media = inputFiles(dir, true);
  const bytes = readLocal(safePath(dir, packFiles[2]), maxSheet);
  const sheet = readSiteSheet(readJson(bytes));
  requireVoice(pretty(sheet).equals(bytes), "核定单格式已变，请重新运行 prepare。");
  verify(sheet, media.evidence);
  return { sheet, phraseCount: media.phraseCount };
}

export function voicePackCommand(args: string[]) {
  const [command, path, approval, destination] = args;
  if (!args.length || (args.length === 1 && ["help", "--help"].includes(command))) return help;
  if (command === "inspect" && args.length === 2) {
    const { evidence } = inputFiles(path, false);
    return pretty({ schema: "yangxia.site-short/1", attestationVersion: "short-site-1", ...evidence,
      sourceKind: null, sourceRef: null, permittedUse: null, validUntil: null, sourceStatement: null,
      allRolesReviewed: false }).toString().trimEnd();
  }
  if (command === "prepare" && args.length === 4) {
    const media = inputFiles(path, false);
    const sheet = readSiteSheet(readJson(readLocal(approval, maxSheet)));
    verify(sheet, media.evidence);
    const rel = relative(resolve(path), resolve(destination));
    requireVoice(rel === ".." || rel.startsWith(".." + sep), "请在原制作目录之外选择新的交付目录。");
    saveNewDirectory(destination, new Map([[packFiles[0], media.manifest], [packFiles[1], media.gzip],
      [packFiles[2], pretty(sheet)]]), checkSitePack);
  } else if (command !== "check" || args.length !== 2) throw Error(help);
  const { sheet, phraseCount } = checkSitePack(command === "check" ? path : destination);
  return ["站点候选核对通过，仍在本机，未上传。", sheet.timbre === "male" ? "男声" : "女声",
    sheet.sourceKind === "synthetic" ? "合成" : "本人录制", sheet.permittedUse === "site-self" ? "仅本人" : "指定家庭成员或设备",
    "27 条短词、" + phraseCount + " 条整句", "使用期限 " + (sheet.validUntil === "until-revoked" ? "至撤回" : sheet.validUntil),
    "下一步到系统管理 → 跟练声音 → 短口令 → 检查文件。"].join(" · ");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(voicePackCommand(process.argv.slice(2))); }
  catch (e) {
    console.error(e instanceof Error && e.name === "Error" && !("code" in e)
      ? e.message : "无法核对目录、文件或 JSON。请查看 npm run voice:packs -- --help。");
    process.exitCode = 1;
  }
}
