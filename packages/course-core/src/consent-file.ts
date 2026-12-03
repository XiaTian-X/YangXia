// 命令行的确认记录：profiles/<代号>/确认.json（S1 细化方案 3.1、3.6）。只有 `npm run profile -- consent` 写它；
// 档案还没建时也能先建目录、先写它（健康信息要在问筛查之前确认）。
// 参数怎么认、显示什么、写什么都在这里（纯函数，测得到）；cli.ts 只管终端检查和打字。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  blockingGaps,
  CONSENT_AGES,
  CONSENTS_FORMAT,
  consentIssues,
  gapMessage,
  healthNoticeText,
  healthVersion,
  MENU_PRODUCT,
  requiredConsents,
  riskNoticeText,
  riskVersion,
  safetySection,
  validateConsentsFile,
  type ConsentBy,
  type ConsentContext,
  type ConsentGap,
  type ConsentGate,
  type ConsentKind,
  type ConsentRecord,
  type ConsentScope,
  type ConsentsFile,
} from "./consent.ts";
import { dateInZone, resolveTimeZone } from "./date.ts";
import type { Templates } from "./node.ts";
import { currentSegment } from "./plan.ts";

export const CONSENTS_FILE = "确认.json";

type Obj = Record<string, any>;

/** 读确认.json：没有这个文件是空的；格式不对的 problem 写原因、一条都不算（不拿坏记录去判缺不缺）。 */
export function readConsents(dir: string): { records: ConsentRecord[]; problem: string | null; exists: boolean } {
  const path = join(dir, CONSENTS_FILE);
  if (!existsSync(path)) return { records: [], problem: null, exists: false };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { records: [], problem: "不是合法的 JSON", exists: true };
  }
  const issues = validateConsentsFile(raw, CONSENTS_FILE);
  if (issues.length) return { records: [], problem: issues.map((i) => `${i.path.replace(`${CONSENTS_FILE} `, "")}：${i.message}`).slice(0, 2).join("；"), exists: true };
  return { records: (raw as ConsentsFile).records, problem: null, exists: true };
}

/** 当前的成品：档案最后一段的成品，没有段就是 profile.product。 */
export function currentProduct(profile: Obj | null): string | null {
  if (!profile) return null;
  return (currentSegment(profile)?.product as string | undefined) ?? (typeof profile.product === "string" ? profile.product : null);
}

/** 照模板算这份成品现在的风险告知版本；成品里找不到《安全须知》是 null。 */
export function riskVersionFor(t: Templates, product: string): { version: string | null; section: string | null } {
  const md = t.readProduct(product);
  const section = md ? safetySection(md) : null;
  return { version: section ? riskVersion(section) : null, section };
}

/** 命令行档案的确认上下文：命令行没有代管；健康信息固定按"命令行"算。 */
export function cliConsentContext(t: Templates, profile: Obj, scope: ConsentScope = "训练"): ConsentContext {
  const product = scope === "菜单" ? MENU_PRODUCT : currentProduct(profile) ?? "";
  return { age: String(profile.age ?? ""), managed: false, scope, riskVersion: riskVersionFor(t, product).version, healthVersion: healthVersion({ channel: "命令行" }) };
}

const badFile = (dir: string, problem: string) =>
  `${join(dir, CONSENTS_FILE)} 格式不对（${problem}）：agent 不要动它，请本人把它删掉，再自己重新确认`;

/** 这条缺口请谁做什么：本人（或监护人）在自己开的终端里运行（agent 不能代跑，钩子会拦）。 */
export function howTo(dir: string, g: ConsentGap): string {
  return `请${g.by}在自己开的终端里运行：npm run profile -- consent ${dir} ${g.kind} --by ${g.by}${g.kind === "风险告知" && g.scope === "菜单" ? " --menu" : ""}`;
}

const NO_SECTION = "成品里找不到《安全须知》一节，没法确认风险告知：先把模板更新好";

function todoLines(dir: string, records: readonly ConsentRecord[], ctx: ConsentContext, gate: ConsentGate): string[] {
  const out = consentIssues(records, ctx, gate).some((i) => i.code === "CONSENT_NO_SECTION") ? [NO_SECTION] : [];
  return [...out, ...blockingGaps(records, ctx, gate).map((g) => `${gapMessage(g)}——${howTo(dir, g)}`)];
}

/** 出课类的命令（导出课程、计划单、段末和周期末评估、开下一段、课程检查）之前查确认；缺的返回给人看的几行，没缺返回空。 */
export function cliConsentBlock(dir: string, t: Templates, profile: Obj, gate: ConsentGate = "出课"): string[] {
  if (!CONSENT_AGES.includes(String(profile.age))) return [`档案的年龄段「${profile.age}」不认识：先把档案改对（npm run profile -- check）`];
  const { records, problem } = readConsents(dir);
  if (problem) return [badFile(dir, problem)];
  return todoLines(dir, records, cliConsentContext(t, profile), gate);
}

/** profile check 单列的"要本人去做"（不算错误）：训练的确认；菜单目录里有菜单的，再加菜单的风险告知。 */
export function cliConsentTodo(dir: string, t: Templates, profile: Obj, hasMenus: boolean): string[] {
  if (!CONSENT_AGES.includes(String(profile.age))) return []; // 年龄段不对由档案检查报
  const { records, problem } = readConsents(dir);
  if (problem) return [badFile(dir, problem)];
  const todo = todoLines(dir, records, cliConsentContext(t, profile), "出课");
  if (hasMenus) {
    const menu = cliConsentContext(t, profile, "菜单");
    todo.push(...todoLines(dir, records, menu, "出课").filter((l) => l !== NO_SECTION && l.includes("--menu")));
  }
  return todo;
}

// ---------- 确认命令 ----------

export interface ConsentPlan {
  kind: ConsentKind;
  by: ConsentBy;
  scope: ConsentScope;
  product: string | null;
  age: string;
  text: string;
  version: string;
}

const VALUE_OPTIONS = ["--by", "--product", "--age"];

/**
 * 认确认命令的参数，算出要显示的告知和版本；不对的返回要说的话。不碰终端、不写文件。
 * `profile` 是档案目录里的档案（还没建是 null）。
 */
export function planConsent(dir: string, args: string[], t: Templates, profile: Obj | null): ConsentPlan | { error: string } {
  const USAGE = "写成：npm run profile -- consent <档案目录> <风险告知|健康信息> --by 本人|监护人 [--product <成品名>] [--age <年龄段>] [--menu]";
  const opts: Record<string, string> = {};
  const pos: string[] = [];
  let menu = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--menu") menu = true;
    else if (VALUE_OPTIONS.includes(a)) {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) return { error: `${a} 后面要写值。${USAGE}` };
      opts[a] = v;
    } else if (a.startsWith("--")) return { error: `不认识的选项 ${a}。${USAGE}` };
    else pos.push(a);
  }
  const kind = pos[0] as ConsentKind | undefined;
  const by = opts["--by"] as ConsentBy | undefined;
  if (pos.length !== 1 || (kind !== "风险告知" && kind !== "健康信息") || (by !== "本人" && by !== "监护人")) return { error: USAGE };
  if (menu && kind !== "风险告知") return { error: "--menu 只用于菜单的风险告知（全家餐饮模板的《安全须知》）" };
  if (menu && opts["--product"]) return { error: "--menu 已经定了是全家餐饮模板，不用再写 --product" };
  const ageArg = opts["--age"];
  if (ageArg !== undefined && !CONSENT_AGES.includes(ageArg)) return { error: `--age 写 ${CONSENT_AGES.join(" / ")}（照入口问卷选的阶段）` };
  if (profile && !CONSENT_AGES.includes(String(profile.age))) return { error: `档案的年龄段「${profile.age}」不认识：先把档案改对（npm run profile -- check）` };
  const cur = currentProduct(profile);
  const productArg = opts["--product"];
  if (cur && productArg && productArg !== cur) return { error: `档案现在的成品是「${cur}」，不是「${productArg}」：去掉 --product，或者先把档案改对` };
  const product = menu ? MENU_PRODUCT : cur ?? productArg ?? null;
  if (kind === "风险告知" && !product) return { error: "档案还没建：风险告知要写 --product <成品名>（选好的那份成品）" };
  const info = product ? t.manifest.products.find((p) => p.name === product) : undefined;
  if (product && !info) return { error: `模板里没有成品「${product}」` };
  if (profile && ageArg && ageArg !== profile.age) return { error: `档案的年龄段是 ${profile.age}，不是 ${ageArg}：去掉 --age` };
  if (!menu && info && ageArg && info.age !== ageArg) return { error: `成品「${product}」是 ${info.age} 的，不是 ${ageArg}` };
  // 年龄段：档案的；档案还没建时按成品的，成品也还没选（刚选完阶段、要问筛查之前，或者菜单）按 --age
  const age = String(profile?.age ?? (menu ? ageArg : info?.age ?? ageArg) ?? "");
  if (!CONSENT_AGES.includes(age)) return { error: `不知道是哪个年龄段：写 --age <${CONSENT_AGES.join("|")}>${menu ? "" : "，或者 --product <成品名>"}` };
  if (!requiredConsents(age, { managed: false }).some((n) => n.kind === kind && n.by === by)) {
    return { error: age === "a06" ? "6–12 岁的档案由监护人确认（--by 监护人）" : "成年人的档案由本人确认（--by 本人）" };
  }
  // 写之前先看文件好不好、目录对不对：别让人看完告知、打完字才知道写不进去
  if (!profile && basename(dirname(resolve(dir))) !== "profiles") return { error: `档案目录写 profiles/<代号>：「${dir}」不在 profiles/ 下，里面又没有档案，不在这里记个人数据` };
  const { problem } = readConsents(dir);
  if (problem) return { error: badFile(dir, problem) };
  if (kind === "健康信息") {
    const channel = { channel: "命令行" as const };
    return { kind, by, scope: "训练", product, age, version: healthVersion(channel), text: healthNoticeText({ audience: by, age, channel, code: String(profile?.code ?? basename(resolve(dir))) }) };
  }
  const scope: ConsentScope = menu ? "菜单" : "训练";
  const { version, section } = riskVersionFor(t, product!);
  if (!version || !section) return { error: `「${product}」里找不到《安全须知》一节：先把模板更新好` };
  return { kind, by, scope, product, age, version, text: riskNoticeText({ audience: by, age, section, productName: product!, scope }) };
}

/**
 * 记一条确认（先显示告知、本人打字确认，再调这里）。档案目录可以还没有档案.json。
 * 同一种、同一个人、同一个版本（风险告知还要同一件事）已经记过的不重复记。先写临时文件再改名，不会写一半。
 */
export function appendConsent(
  dir: string,
  rec: { kind: ConsentKind; by: ConsentBy; version: string; product?: string; templateVersion?: string; timeZone?: string },
  now = new Date(),
): { record: ConsentRecord; added: boolean } {
  const { records, problem } = readConsents(dir);
  if (problem) throw new Error(badFile(dir, problem));
  const record: ConsentRecord = {
    kind: rec.kind,
    version: rec.version,
    by: rec.by,
    via: "命令行",
    date: dateInZone(now, resolveTimeZone(rec.timeZone)),
    ...(rec.product ? { product: rec.product } : {}),
    ...(rec.templateVersion ? { templateVersion: rec.templateVersion } : {}),
  };
  const isMenu = (r: ConsentRecord) => r.kind === "风险告知" && r.product === MENU_PRODUCT;
  if (records.some((r) => r.kind === record.kind && r.by === record.by && r.version === record.version && isMenu(r) === isMenu(record))) return { record, added: false };
  mkdirSync(dir, { recursive: true });
  const path = join(dir, CONSENTS_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ schema: CONSENTS_FORMAT, records: [...records, record] } satisfies ConsentsFile, null, 2) + "\n");
  renameSync(tmp, path);
  return { record, added: true };
}
