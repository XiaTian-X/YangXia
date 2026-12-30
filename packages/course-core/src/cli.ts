// 命令行（Node 24 直接运行 TypeScript）：薄壳层，全部业务规则与门禁校验委托给 engine.ts。
//   npm run course -- export <档案目录> <第几周> <哪天> [--out <文件>] [--pick 组=动作]  按训练单和档案导出一天的课程
//   npm run course -- check <课程.json> --profile <档案.json>     检查课程（连同安全筛查），有错误时退出码 1
//   npm run course -- check <课程.json> --no-profile              只检查课程本身（样例、开发用；不能据此交给使用者）
//   npm run course -- summary <课程.json>                         总时长、动作、组数
//   npm run course -- srt <课程.json>                             打印 SRT 字幕
//   npm run course -- cases                                       跑模板 manifest 里的红线校验样例
//   npm run course -- intake [年龄段]                              入口问卷：问题、阶段和目标睡眠、这个年龄段的筛查项
//   npm run course -- bedtime <阶段> <起床时间>                    按公式算上床时间（如 初中 06:30）
//   npm run course -- moves <成品名>                               这份成品的动作索引、处方原文、呼吸节奏
//   npm run course -- assess <档案目录> <入门|段末|周期末|触发|培训> [记录.json]  评估：列出要问、要测的项；给了记录就重算结论、核对
//   npm run course -- plan <档案目录>                               生成现在这一周的个人计划单（计划/第N段-第N周.md）
//   npm run course -- next-segment <档案目录> [<选项> <开始日期> --training 要|不要]  段末、周期末之后开下一段：列选项；给了选项和日期才写
//   npm run profile -- check <档案目录>                            检查档案（和模板核对）、练习记录、课程，以及写给这个人的复盘和菜单
//   npm run profile -- screen <档案目录> [--changed|--answer]   列缺项、报告变化暂停，或本人完整重筛
//   npm run profile -- import <档案目录> <记录.json>… [--dry-run] [--replace] [--legacy-owner 代号]   按格式校验练习记录，写进 打卡/（不让 agent 手抄）
//   npm run profile -- consent <档案目录> <风险告知|健康信息> --by 本人|监护人 [--product <成品名>] [--age <年龄段>] [--menu]
//                                 有记录的确认：显示告知全文，本人打字确认才写 确认.json；只在本人自己开的终端里运行（agent 不能代跑，钩子会拦）
import { createHash, randomBytes } from "node:crypto";
import { isLessonProduct, lessonDay, lessonLabel, recordedTitle } from "./lesson-label.ts";
import { isReceipt, OFFLINE_ID, offlineReceipt, playbackText, RECEIPT_DIR } from "./offline.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  ASSESS_FORMAT,
  type AssessFile,
  assessRules,
  doctorNeed,
  productInfo,
} from "./assess.ts";
import { assessmentForm } from "./assess-form.ts";
import { checkCourse } from "./check.ts";
import { CONSENT_PHRASE, isConsentPhrase } from "./consent.ts";
import { appendConsent, CONSENTS_FILE, cliConsentBlock, cliConsentTodo, planConsent } from "./consent-file.ts";
import { ACTIVITY_FORMAT, DAY_FORMAT, isTeenSafetyReady, moveDayNotice, dayEventBlock, gymSlotForMove, hasSymptoms, priorProblem, safetyOnly, validateDayEvent, type DayEvent } from "./day.ts";
import { daySafetyIssues, familyRequiredFor, profileDayState, readinessFor } from "./day-profile.ts";
import { dateInZone, resolveTimeZone } from "./date.ts";
import {
  auditProfileBundle,
  buildAssessContext,
  collectProgressIssues,
  collectRecordIssues,
  entryTestBlock,
  evaluateAssessment,
  exportProfileCourse,
  generateProfileSheet,
  prepareSessionImport,
  type ProfileBundle,
  type ProfileCourseItem,
  type ProfileDocItem,
  sameJson,
  SYMPTOM_NAMES,
} from "./engine.ts";
import { bedtimeFor, bedtimeNote, missingScreening, screeningFor } from "./intake.ts";
import { requiresTest } from "./entry-gate.ts";
import { loadTemplates, PACKAGE_FORMAT, packageInfo, packCourse, requirePlans, sequencerPath, sequencerStamp, type Templates, unpackCourse } from "./node.ts";
import { currentSegment, stableParam } from "./plan.ts";
import { DECLARATION, PROFILE_FORMAT, SESSION_FORMAT } from "./profile.ts";
import { REVIEW_FORMAT, type SessionFile } from "./progress.ts";
import { annualFrom, needsChangeAssessment, pauseForScreening, reviewedChanges } from "./assess.ts";
import { nextSegmentOptions, openNextSegment, preserveSwitchScreening } from "./next-segment.ts";
import { trainingExportFor } from "./training.ts";
import { failedRedlineCases } from "./redlines.ts";
import { currentAddOns } from "./senior.ts";
import { buildSrt } from "./srt.ts";
import { buildTimeline, itemSpec } from "./timeline.ts";
import type { Course, Issue } from "./types.ts";
import { localFollow } from "./split.ts";
import { validateCourse } from "./validate.ts";

const USAGE = `用法：
  npm run course -- export <档案目录> <第几周> <哪天> [--out <文件>] [--pick 组=动作] [--half] [--no-package]
  npm run course -- assess <档案目录> <入门|段末|周期末|触发|培训> [记录.json] [--product <成品名>]
  npm run course -- plan <档案目录>
  npm run course -- next-segment <档案目录> [<选项> <开始日期> [--training 要|不要]]
  npm run course -- check <课程.json> --profile <档案.json>
  npm run course -- check <课程.json> --no-profile
  npm run course -- summary <课程.json>
  npm run course -- srt <课程.json>
  npm run course -- cases
  npm run course -- intake [年龄段]
  npm run course -- bedtime <阶段> <起床时间>
  npm run course -- moves <成品名>
  npm run profile -- check <档案目录>
  npm run profile -- screen <档案目录> [--changed|--answer]
  npm run profile -- import <档案目录> <记录.json>… [--dry-run] [--replace] [--legacy-owner 代号]
  npm run profile -- consent <档案目录> <风险告知|健康信息> --by 本人|监护人 [--product <成品名>] [--age <年龄段>] [--menu]`;

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const safeCode = (code: string) => code.replace(/[:*?"<>|\\/]/g, "_");

interface PackageFile { name: string; archived: boolean; archivedSegment?: number; html: string }

async function intake(age?: string): Promise<number> {
  const { manifest, rules } = await loadTemplates();
  const it = manifest.intake as any;
  console.log("问题：");
  for (const q of it.questions) console.log(`  ${q.id} ${q.question}：${q.options.join(" / ")}（${q.purpose}）`);
  console.log(`\n上床时间 = ${it.bedtime.formula}（入睡缓冲 ${it.bedtime.buffer_minutes} 分钟）`);
  for (const st of it.stages) {
    console.log(`  ${st.stage}：${st.age ? `${st.age}，目标睡眠 ${st.sleep_hours} 小时，官方最晚就寝：${st.official_bedtime.text}` : "不覆盖"}`);
  }
  for (const sc of it.screening.filter((x: any) => !age || x.age === age)) {
    console.log(`\n安全筛查 ${sc.age}（${sc.kind === "all" ? "所有人开始前都要先问医生" : "任一项是就先问医生"}）：${sc.rule}`);
    sc.items.forEach((x: string, i: number) => console.log(`  ${i + 1}. ${x}`));
  }
  const VENUE: Record<string, string> = { gym: "健身房", home: "居家（2.5kg 哑铃 + 动感单车）", bw: "纯徒手", play: "户外与游戏", chair: "椅子辅助", meal: "全家餐饮", book: "附册" };
  console.log("\n成品（档案的 product 写成品名）：");
  const books = manifest.products.filter((x) => (!age || x.age === age) && (x as Record<string, any>).phase === "附册");
  for (const p of manifest.products.filter((x) => (!age || x.age === age) && (x as Record<string, any>).phase !== "附册")) {
    const stable = (p as Record<string, any>).phase === "稳定";
    const fam = `${p.age}·${p.venue}`;
    const dp = stableParam(rules, fam, "直接进入");
    const direct = stable && (dp ? dp.value === "是" : stableParam(rules, fam, "有基础每周力量天数") !== undefined);
    console.log(`  ${p.name}（${p.age}·${p.venue}，${VENUE[p.venue] ?? p.venue}${!stable ? "" : direct ? "；稳定期：起始期段末到了进阶线、或者有基础的人直接进入才用，新手选起始期那一份" : "；稳定期：起始期段末到了进阶线才用，不设直接进入，建档选起始期那一份"}）`);
  }
  if (books.length) console.log(`\n附册（不是计划，不能选成档案的 product；超重、肥胖的人配合本年龄段的计划看）：${books.map((p) => p.name).join("、")}`);
  console.log("\n不覆盖的人群：");
  for (const n of it.not_covered) console.log(`  ${n.group}：${n.advice}`);
  return 0;
}

async function bedtime(stage: string, wake: string): Promise<number> {
  const { manifest } = await loadTemplates();
  const it = manifest.intake as any;
  const st = it.stages.find((x: any) => x.stage === stage);
  const hhmm = bedtimeFor(manifest, stage, wake);
  if (!st || !hhmm) {
    console.log(`阶段要写 ${it.stages.filter((x: any) => x.age).map((x: any) => x.stage).join(" / ")}，起床时间写成 HH:MM`);
    return 2;
  }
  const note = bedtimeNote(manifest, stage);
  console.log(`${stage}，${wake} 起床 → ${note ? "打卡用的" : ""}上床时间 ${hhmm}（目标睡眠 ${st.sleep_hours} 小时 + 入睡缓冲 ${it.bedtime.buffer_minutes} 分钟）。${note || st.official_bedtime.text}`);
  return 0;
}

async function moves(product: string): Promise<number> {
  const { manifest } = await loadTemplates();
  const p = manifest.products.find((x) => x.name === product);
  if (!p) {
    console.log(`没有成品「${product}」。可用：${manifest.products.map((x) => x.name).join("、")}`);
    return 2;
  }
  if ((p as { phase?: string }).phase === "附册") {
    console.log(`「${product}」是附册：配合同一年龄段的纯徒手、居家或健身房版看，没有训练，也不能选成档案的成品`);
    return 0;
  }
  const code = `${p.age}·${p.venue}`;
  const list = manifest.exercises.filter((e) => e.used.includes(code));
  if (!list.length) {
    console.log(`「${product}」没有可以导出的动作（6–12 岁版不用组数次数，全家餐饮、附册没有训练）`);
    return 0;
  }
  console.log("以下是成品动作索引。当天能否跟练和实际用量，以档案、当周训练单和现场条件为准。");
  for (const e of list) {
    console.log(`\n${e.id} · ${e.short}（${e.mode === "timed" ? "计时" : "按次"}${e.per_side ? "，每侧" : ""}）`);
    if (e.id === "low-bar-row" || e.id === "a13-bar-row") console.log("  仅限新版安卓按次核对通过后选用。不能按档案器材选择直接导出低杠课。");
    const slot = gymSlotForMove(e.id);
    if (slot) console.log(`  仅当本周有 ${slot.day}${slot.order} 且原器械被占时，可在新版安卓逐次核对后选用。重新从轻选重，不作原动作加量依据。培训、半量及其他调整不叠加。`);
    if (e.id === "shoulder-tap") console.log("  按手动卡自行换侧，不自动报数。");
    if (e.id === "dead-bug") console.log("  左右交替，每侧次数按训练单，语音报总数。");
    for (const u of e.used_in.filter((x) => x.product === product)) {
      console.log(`  第 ${u.line} 行「${u.title}」${u.prescription ? ` 处方：${u.prescription}` : ""}`);
      if (u.breathing) console.log(`    呼吸节奏：${u.breathing}`);
    }
  }
  return 0;
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function print(issues: Issue[]): number {
  for (const i of issues) console.log(`[${i.level === "error" ? "错误" : "警告"}] ${i.path || "课程"}：${i.message}`);
  const errors = issues.filter((i) => i.level === "error").length;
  console.log(`\n检查完：${errors} 个错误，${issues.length - errors} 个警告`);
  return errors ? 1 : 0;
}

/** 扫描本地档案目录，组装存储无关的 ProfileBundle 与 CLI 专用的课程包列表。 */
function loadProfileBundle(dir: string, profile: Record<string, any>): { bundle: ProfileBundle; packages: PackageFile[] } {
  const extraIssues: Issue[] = [];
  const sessions: SessionFile[] = [];
  const dayEvents: DayEvent[] = [];
  const reviews: string[] = [];
  const reviewData: Record<string, Record<string, any>> = {};
  const courses: ProfileCourseItem[] = [];
  const assessments: AssessFile[] = [];
  const docs: ProfileDocItem[] = [];
  const packages: PackageFile[] = [];
  const segN = currentSegment(profile)?.n ?? 1;

  for (const f of walk(dir)) {
    const name = relative(dir, f);
    if (name === "档案.json" || name === CONSENTS_FILE) continue;
    const norm = name.split(sep).join("/");
    if (norm.startsWith(RECEIPT_DIR + "/")) continue;
    const archived = norm.startsWith("历史/");
    const archMatch = archived ? /^历史\/第(\d+)段\//.exec(norm) : null;
    const archivedSegment = archMatch ? Number(archMatch[1]) : undefined;
    const badArchive = archived && (archivedSegment === undefined || archivedSegment < 1 || archivedSegment >= segN);
    const rv = /(?:^|\/)复盘\/([^/]+)$/.exec(norm);
    const validRevPath = !!rv && (!archived || /^历史\/第\d+段\/复盘\//.test(norm));

    if (f.endsWith(".json")) {
      const raw = readJson(f) as Record<string, any>;
      if (raw?.schema === DAY_FORMAT || raw?.schema === ACTIVITY_FORMAT) {
        const folder = raw.schema === DAY_FORMAT ? "当天状态" : "其他运动";
        if (norm !== folder + "/" + raw.date + "-" + raw.id + ".json") extraIssues.push({ level: "error", path: name, message: "请按 profile import 的目录和文件名存放" });
        dayEvents.push(raw as DayEvent);
      } else if (raw?.schema === SESSION_FORMAT) {
        sessions.push({ name: norm, raw, archived, archivedSegment });
      } else if (raw?.schema === "yangxia.course/1") {
        courses.push({ name, raw, archived, archivedSegment });
      } else if (raw?.schema === ASSESS_FORMAT) {
        if (!norm.startsWith("评估/") && !archived) {
          extraIssues.push({ level: "error", path: name, message: "评估记录放在 评估/ 下：评估/<日期>-<种类>.json" });
        }
        assessments.push({ name: norm, raw, archived, archivedSegment });
      } else if (raw?.schema === REVIEW_FORMAT) {
        if (badArchive) extraIssues.push({ level: "error", path: name, message: `历史/ 下只放以前几段的文件（历史/第N段/，N 从 1 起、小于现在的第 ${segN} 段）` });
        if (validRevPath && rv) reviews.push(rv[1]);
        if (rv) reviewData[rv[1]] = raw;
      } else if (raw?.schema !== PROFILE_FORMAT) {
        if (badArchive) extraIssues.push({ level: "error", path: name, message: `历史/ 下只放以前几段的文件（历史/第N段/，N 从 1 起、小于现在的第 ${segN} 段）` });
        extraIssues.push({ level: "warning", path: name, message: "不认识的 JSON 文件（不是课程、练习记录、复盘数据、评估记录）" });
      }
    } else if (f.endsWith(".md") || f.endsWith(".txt")) {
      const text = readFileSync(f, "utf8");
      const isMenu = norm.startsWith("菜单/") || /^历史\/第\d+段\/菜单\//.test(norm);
      const isPlan = norm.startsWith("计划/") || /^历史\/第\d+段\/计划\//.test(norm);
      const isMonthly = validRevPath && /^月度总结(?:-.+)?\.md$/i.test(rv![1]);
      const kind: ProfileDocItem["kind"] = isMenu ? "menu" : isPlan ? "plan" : isMonthly ? "monthly_summary" : validRevPath ? "review" : "other";
      docs.push({ name, text, kind, archived, archivedSegment });
    } else if (f.endsWith(".html")) {
      if (badArchive) extraIssues.push({ level: "error", path: name, message: `历史/ 下只放以前几段的文件（历史/第N段/，N 从 1 起、小于现在的第 ${segN} 段）` });
      const inCourses = /^(?:历史\/第\d+段\/)?课程\/[^/]+$/.test(norm);
      const html = readFileSync(f, "utf8");
      if (inCourses) packages.push({ name, archived, archivedSegment, html });
      else if (packageInfo(html).info || /id="yangxia-course"/.test(html)) {
        const embedded = !unpackCourse(html).empty;
        extraIssues.push({ level: "error", path: name, message: embedded ? "课程包放在 课程/ 下" : "编排器（没嵌课程）不放在档案目录里" });
      } else {
        extraIssues.push({ level: "warning", path: name, message: "不认识的文件：复盘、菜单写成 .md，课程、练习记录是 .json，课程包放在 课程/；别的文件不检查" });
      }
    } else if (!norm.split("/").some((s) => s.startsWith("."))) {
      if (badArchive) extraIssues.push({ level: "error", path: name, message: `历史/ 下只放以前几段的文件（历史/第N段/，N 从 1 起、小于现在的第 ${segN} 段）` });
      extraIssues.push({ level: "warning", path: name, message: "不认识的文件：复盘、菜单写成 .md，课程、练习记录是 .json；别的文件不检查" });
    }
  }

  return {
    bundle: {
      profile,
      timeZone: resolveTimeZone(undefined, profile),
      sessions,
      dayEvents,
      reviews,
      reviewData,
      courses,
      assessments,
      docs,
      extraIssues,
    },
    packages,
  };
}

/** 课程包检查（CLI 专用，v4 阶段 8c 方案 2.3）。 */
function packageIssues(profile: Record<string, any>, courses: ProfileCourseItem[], packages: PackageFile[]): Issue[] {
  const out: Issue[] = [];
  const seg = currentSegment(profile);
  const byName = new Map(courses.map((c) => [c.name, c]));
  for (const p of packages) {
    const err = (message: string) => out.push({ level: "error", path: p.name, message });
    const info = packageInfo(p.html);
    const u = unpackCourse(p.html);
    if (!info.info || u.error || u.empty) {
      err(`不是养夏课程包（或者是旧版编排器）：删掉，或者重新导出${u.error ? `（${u.error}）` : info.error ? `（${info.error}）` : ""}`);
      continue;
    }
    const dirPart = p.name.slice(0, p.name.length - basename(p.name).length);
    const same = `${p.name.slice(0, -".html".length)}.json`;
    const tail = /^(?:.+-)?(第\d+段-第\d+周-[^/]+)\.html$/.exec(basename(p.name))?.[1];
    const json = byName.get(same) ?? (tail ? byName.get(`${dirPart}${tail}.json`) : undefined);
    if (!json) {
      err("没有对应的课程 JSON（课程检查只认 JSON）：删掉课程包，或者重新导出");
      continue;
    }
    if (!sameJson(u.course, json.raw)) {
      err(`课程包和课程 JSON（${json.name}）对不上：重新导出`);
      continue;
    }
    const src = (u.course as { source?: Record<string, any> }).source ?? {};
    if (info.info.motions !== src.templates) err(`课程包里的动作示意是模板 ${info.info.motions} 的，课程是 ${src.templates ?? "（没写）"} 的：重新打包编排器、重新导出`);
    if (p.archived) out.push({ level: "warning", path: p.name, message: "历史/ 里不留课程包：删掉就好（课程 JSON 留着）" });
    else if (seg && (src.segment !== seg.n || src.week !== seg.week)) {
      out.push({ level: "warning", path: p.name, message: "以前几周的课程包：复盘完可以删（课程 JSON 留着）" });
    }
  }
  return out;
}

/** 出课类命令之前查确认（安全与适配 S1）：缺的列成"要本人去做"，返回退出码；不缺返回 null。 */
function consentGate(dir: string, t: Templates, profile: Record<string, any>, what: string): number | null {
  const lines = cliConsentBlock(dir, t, profile);
  if (!lines.length) return null;
  console.log(`还没有确认，不${what}（要本人或监护人自己去做，agent 不能代做）：`);
  for (const l of lines) console.log(`  ${l}`);
  return 1;
}

/** 严格沿用本部分的交付文案。手动卡、平衡清单已有专门界面，不能再提示做一遍。 */
function offlineFollow(r: ReturnType<typeof exportProfileCourse>, part: number): NonNullable<Course["offlineFollow"]> {
  const env = r.envelopes![part];
  const rows = localFollow(r.follow, r.courses!, part);
  return env.follow.flatMap(({ at, name, reason }, i) => {
    const move = rows[i].name;
    if ((env.course.coaching?.manualStand && move === "a65-01-sit-to-stand") ||
        (env.course.coaching?.manualAlternate && move === "shoulder-tap") ||
        (env.course.coaching?.seniorGuide?.balance && /^a65-0[6789]-/.test(move))) return [];
    return [{ at: at!, name, reason }];
  });
}

function readReceipt(dir: string, id: unknown) {
  if (typeof id !== "string" || !OFFLINE_ID.test(id)) return;
  try {
    const value = readJson(join(dir, RECEIPT_DIR, id + ".json"));
    if (isReceipt(value)) return value;
  } catch { /* 缺失或损坏按无凭据处理，导入时仍保留不适提醒 */ }
}

function receiptFor(c: Course) {
  return offlineReceipt(c, createHash("sha256").update(playbackText(c)).digest("hex"));
}

/** 对本周离线提示重跑交付，避免仅核对自动动作而漏掉已经收紧的有氧安排。 */
function offlineIssues(dir: string, bundle: ProfileBundle, t: Templates, name: string, raw: unknown): Issue[] {
  const c = validateCourse(raw).course;
  const seg = currentSegment(bundle.profile);
  if (!c?.source.plan || !seg || c.source.segment !== seg.n || c.source.week !== seg.week) return [];
  if (!c.source.offlineId) return [{ level: "warning", path: name, message: "旧课无法核对随课提示和归属，请重新导出" }];
  const { week, day, picks, half } = c.source;
  const r = exportProfileCourse(bundle, t, { week, day: day ?? "", picks, half, offline: true });
  const part = r.courses?.findIndex(x => x.id === c.id) ?? -1;
  const issues: Issue[] = [];
  if (part < 0 || !sameJson(c.offlineFollow, offlineFollow(r, part))) {
    issues.push({ level: "error", path: name, message: "不能核实当前离线课的文字项、位置或用量，请按最新档案重新导出" });
  }
  if (c.age === "a65" && c.offlineFamilyRequired !== familyRequiredFor(bundle, t)) {
    issues.push({ level: "error", path: name, message: "离线课的家人陪护要求缺失或已变化，请按最新档案重新导出" });
  }
  if (!sameJson(readReceipt(dir, c.source.offlineId), receiptFor(c))) {
    issues.push({ level: "error", path: name, message: "离线课程与本档案导出凭据不符，请核对归属、恢复凭据或重新导出" });
  }
  return issues;
}

async function exportCmd(dir: string, weekArg: string, dayArg: string, rest: string[]): Promise<number> {
  const t = await loadTemplates();
  requirePlans(t);
  const profile = readJson(join(dir, "档案.json")) as Record<string, any>;
  const blocked = consentGate(dir, t, profile, "导出课程");
  if (blocked !== null) return blocked;
  const { bundle } = loadProfileBundle(dir, profile);
  const picks: Record<string, string> = {};
  rest.forEach((a, i) => {
    if (a === "--pick" && rest[i + 1]?.includes("=")) {
      const [g, v] = rest[i + 1].split("=");
      picks[g] = v;
    }
  });
  if (rest.some(a => a === "--variant" || a.startsWith("--variant="))) { console.log("离线编排器不支持当天调整版，请使用自托管端"); return 2; }
  const day = lessonDay(currentSegment(profile)?.product ?? profile.product, dayArg);
  const half = rest.includes("--half");
  const r = exportProfileCourse(bundle, t, { week: Number(weekArg), day, picks, half, offline: true });
  if (r.preGateFailed) {
    console.log("档案目录没通过检查（周复盘、个人进度、档案本身），先改好再导出（npm run profile -- check）：");
    return print(r.issues);
  }
  const spec = readinessFor(t, profile.product);
  if (spec) {
    console.log("练前须按成品逐项核对今天的状态。离线课程不能自动切换，不能照常练时请暂停。");
    for (const q of spec.questions) console.log("  " + q.text + "  " + q.notice);
    console.log(moveDayNotice(spec.moveDay));
    console.log("离线编排器不能同步当天限制或证明病后首次半量已完成。病后恢复和课程调整请使用自托管版。");
    const state = profileDayState(bundle, t, dateInZone(new Date(), resolveTimeZone(undefined, profile)));
    if (state.blocked || state.starts.length || state.decision !== "照常") console.log("今天已有限制或已开练，不再开这节课。导出供之后使用，开练前重新核对。");
  }
  if (r.envelopes?.length) r.envelopes.forEach((env, i) => {
    if (r.envelopes!.length > 1) console.log(`第 ${i + 1} 部分`);
    for (const f of env.follow) console.log(`照成品做：${f.name}（${f.reason}）`);
  });
  else for (const f of r.follow) console.log(`照成品做：${f.name}（${f.reason}）`);
  for (const n of r.notes) console.log(n);
  if (!r.course || r.issues.some((i) => i.level === "error")) return print(r.issues);

  const seg = currentSegment(profile)!;
  const oi = rest.indexOf("--out");
  const custom = oi >= 0 && rest[oi + 1] ? rest[oi + 1] : null;
  // 拆成几部分的（培训期的课估算超过上限）：每部分各一个文件，要当天练完、只算一次训练
  const courses = r.courses ?? [r.course];
  let packageWritten = false;
  try {
    for (const [index, c] of courses.entries()) {
      const part = c.coaching?.part;
      const stem = `第${seg.n}段-第${c.source.week}周-${lessonLabel(seg.product, day)?.title ?? day + "日"}${c.source.half ? "-半量" : ""}${part ? `-第${part.n}部分` : ""}`;
      const withPart = (f: string) => (part ? f.replace(/(\.json)?$/i, `-第${part.n}部分$1`) : f);
      const out = custom ? withPart(custom) : join(dir, "课程", `${stem}.json`);
      mkdirSync(dirname(out), { recursive: true });
      const offlineId = randomBytes(16).toString("hex");
      c.source = { ...c.source, offlineId };
      if (c.age === "a65") c.offlineFamilyRequired = familyRequiredFor(bundle, t);
      c.offlineFollow = offlineFollow(r, index);
      const receipt = receiptFor(c);
      const receiptDir = join(dir, RECEIPT_DIR);
      mkdirSync(receiptDir, { recursive: true });
      writeFileSync(join(receiptDir, offlineId + ".json"), JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o600 });
      writeFileSync(out, JSON.stringify(c, null, 2) + "\n");
      console.log(`已导出：${out}`);
      const pkg = custom
        ? (/\.json$/i.test(out) ? out.replace(/\.json$/i, ".html") : `${out}.html`)
        : join(dir, "课程", `${safeCode(String(profile.code ?? basename(dir)))}-${stem}.html`);
      if (resolve(pkg) === resolve(sequencerPath())) console.log(`没出课程包：${pkg} 就是打包好的编排器，换一个 --out 路径`);
      else if (await writePackage(t, c, pkg, rest.includes("--no-package"), resolveTimeZone(undefined, profile))) packageWritten = true;
    }
  } finally {
    // 后续部分写入失败时，已导出的文件仍需交代分课顺序和传输方式。
    if (courses.length > 1) console.log(`这一天拆成 ${courses.length} 部分：按顺序练，要当天练完，算一次训练`);
    if (packageWritten) console.log("每个课程包只含对应的课程内容。请通过文件传输助手、AirDrop 或数据线发给自己，不要发到群里。手机上先保存，再用浏览器打开。");
    console.log(DECLARATION.replace(/^> /, "声明："));
  }
  return print(r.issues);
}

async function writePackage(t: Templates, course: Course, path: string, skip: boolean, timeZone?: string): Promise<boolean> {
  const ours = () => {
    try {
      return !!packageInfo(readFileSync(path, "utf8")).info;
    } catch {
      return false;
    }
  };
  const dropOld = (why: string) => {
    if (existsSync(path)) {
      if (ours()) {
        unlinkSync(path);
        console.log(`旧课程包已删：${path}（不出新的课程包，旧的删掉，免得被发出去）`);
      } else console.log(`${path} 不是养夏课程包，没有动它`);
    }
    console.log(`没出课程包：${why}`);
    return false;
  };
  if (skip) return dropOld("加了 --no-package");
  if (existsSync(path) && !ours()) {
    console.log(`没出课程包：${path} 已经有一个不是养夏课程包的文件，没有动它`);
    return false;
  }
  const reason = await packageProblem(t, course);
  if (reason) return dropOld(`${reason}。先 npm run build 打包编排器，再重新导出`);
  const html = readFileSync(sequencerPath(), "utf8");
  const r = packCourse(html, course, dateInZone(new Date(), timeZone));
  if (!r.html) return dropOld(`${r.error}`);
  writeFileSync(path, r.html);
  console.log(`已导出课程包：${path}`);
  return true;
}

async function packageProblem(t: Templates, course: Course): Promise<string | null> {
  const file = sequencerPath();
  if (!existsSync(file)) return `没有找到打包好的编排器（${file}）`;
  const p = packageInfo(readFileSync(file, "utf8"));
  if (!p.info) return `编排器${p.error}`;
  if (p.info.format !== PACKAGE_FORMAT) return `编排器的打包格式是「${p.info.format}」，这里只认 ${PACKAGE_FORMAT}`;
  const mf = join(t.dir, "dist", "data", "motions.json");
  if (p.info.motions === "none" || !existsSync(mf)) return "编排器打包时没带动作示意动图";
  const stamp = await sequencerStamp();
  if (p.info.motionsHash !== stamp.motionsHash(readFileSync(mf, "utf8"))) return "编排器里的动作示意动图和现在的模板不一样（模板更新过）";
  if (p.info.motions !== course.source.templates) return `编排器的动图是模板 ${p.info.motions} 的，课程是 ${course.source.templates ?? "（没写）"} 的`;
  const src = stamp.sourceHash();
  if (!src) return "算不出源码哈希（不是 git 检出，或者没装 git），当作编排器过期";
  if (src !== p.info.source) return "编排器的代码改过，打包好的还是旧的";
  return null;
}

async function assessCmd(dir: string, kind: string, args: string[]): Promise<number> {
  const pi = args.indexOf("--product");
  const productArg = pi >= 0 ? args[pi + 1] : undefined;
  const file = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--product");
  const t = await loadTemplates();
  const profile = readJson(join(dir, "档案.json")) as Record<string, any>;
  const { bundle } = loadProfileBundle(dir, profile);
  if (!file) {
    // 列出要问、要测的项：和网页评估表单同一份（assess-form.ts）
    const form = assessmentForm(bundle, t, kind, { product: productArg, entryPrereqsOnly: true });
    if ("error" in form) {
      console.log(form.error);
      return 2;
    }
    for (const line of form.lines) console.log(line);
    if (["入门", "触发"].includes(kind) && ["a18", "a40"].includes(form.age) && requiresTest(t, form.code)) {
      const block = entryTestBlock(bundle, t, form.product);
      if (block) console.log(block);
      console.log("命令行只列资料和前提。需要入门运动测试时，请本人在网页建档或换版页面核对当天要求后继续。只报情况的触发评估仍可办理。");
    }
    return 0;
  }
  const ar = assessRules(t.rules);
  if (!ar) {
    console.log("模板还没有评估规则（rules.json 的 assess）：先把模板仓库更新到 v4 阶段 2 之后");
    return 2;
  }
  if (!["入门", "段末", "周期末", "触发", "培训"].includes(kind)) {
    console.log("种类写 入门 / 段末 / 周期末 / 触发 / 培训（掌握评估）");
    return 2;
  }
  const seg = currentSegment(profile);
  if (seg && kind === "周期末" && seg.phase !== "稳定" && !(profile.segments as any[]).some((x) => x.phase === "稳定")) {
    console.log("周期末评估只在稳定期第 12 周之后做；起始期每段第 4 周之后做的是段末评估");
    return 2;
  }
  if (kind === "段末" || kind === "周期末") {
    const blocked = consentGate(dir, t, profile, `核对${kind}评估`);
    if (blocked !== null) return blocked;
  }
  const product = productArg ?? (readJson(file) as Record<string, any>).product ?? seg?.product ?? profile.product;
  const info = productInfo(t.manifest, product);
  if (!info) {
    console.log(`模板里没有成品「${product}」`);
    return 2;
  }
  const raw = readJson(file) as Record<string, any>;
  const f: AssessFile = { name: relative(dir, file).split(sep).join("/"), raw };
  if (["入门", "触发"].includes(kind) && ["a18", "a40"].includes(info.age) && (raw.tests?.length || raw.entryEvidence)) {
    // 目录中的文件可以由外部写入。只读整档核对会重放历史，不把一个路径或标记当作本次实测凭据。
    console.log("命令行不能核实新入门测试的当日凭据。请在网页建档或换版页面继续。已存历史用 npm run profile -- check 核对。");
    return 2;
  }
  const ev = evaluateAssessment(bundle, t, kind, f, { product });
  if (ev.error) {
    console.log(ev.error);
    return 2;
  }
  console.log(`按规则重算的结论：${JSON.stringify(ev.conclusion ?? {})}`);
  return print(ev.issues);
}

async function planCmd(dir: string): Promise<number> {
  const t = await loadTemplates();
  requirePlans(t);
  const profile = readJson(join(dir, "档案.json")) as Record<string, any>;
  const blocked = consentGate(dir, t, profile, "生成计划单");
  if (blocked !== null) return blocked;
  const { bundle } = loadProfileBundle(dir, profile);
  const r = generateProfileSheet(bundle, t);
  if (r.preGateFailed) {
    console.log("档案目录没通过检查，先改好再生成计划单（npm run profile -- check）：");
    return print(r.issues);
  }
  if (!r.text || !r.file || r.issues.length) return print(r.issues);
  const out = join(dir, ...r.file.split("/"));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, r.text);
  console.log(`已生成：${out}`);
  console.log(DECLARATION.replace(/^> /, "声明："));
  return 0;
}

/**
 * 开下一段（阶段 9-0a）：只给档案目录时列出依据、日期范围、选项（被拒的照样列、写原因）；
 * 给了 <选项> <开始日期> 才写档案。培训期要本人选的，不带 --training 不写（助手不代答）。
 */
async function nextSegmentCmd(dir: string, args: string[]): Promise<number> {
  const ti = args.indexOf("--training");
  const trainingArg = ti >= 0 ? args[ti + 1] : undefined;
  if (ti >= 0 && trainingArg !== "要" && trainingArg !== "不要") {
    console.log("--training 写 要 / 不要（这一段第 1 周要不要培训期，照本人答的）");
    return 2;
  }
  const pos = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--training");
  const t = await loadTemplates();
  const path = join(dir, "档案.json");
  const profile = readJson(path) as Record<string, any>;
  const { bundle } = loadProfileBundle(dir, profile);
  if (profile.age === "a13") console.log("开新段前先核对考试安排，避开考试周。" + (readinessFor(t, profile.product)?.school?.exam ?? ""));
  const r = nextSegmentOptions(bundle, t);
  if (r.basis) {
    console.log(`依据：${r.basis.assessment}（${r.basis.kind}，${r.basis.date}），结论"${r.basis.result}"`);
    for (const q of r.basis.quotes) console.log(`  原话：${q}`);
  }
  if (r.status !== "ready") {
    console.log(r.message);
    if (r.blocked) print(r.blocked.issues);
    return 1;
  }
  if (r.start) console.log(`开始日期：${r.start.earliest} 到 ${r.start.latest}（建议 ${r.start.suggested}）`);
  if (!pos.length) {
    console.log("选项（照结论，不预选；让使用者选）：");
    for (const o of r.options) {
      console.log(`  ${o.id}  ${o.label}${o.rejected ? "（拼进档案核对不过）" : ""}`);
      console.log(`    新一项：${JSON.stringify(o.entry)}${o.productChange ? `；档案 product 改成「${o.productChange}」` : ""}`);
      console.log(`    培训期：${o.training === "required" ? "一定有" : o.training === "choose" ? "本人选（写的时候带 --training 要|不要）" : "没有"}（${o.trainingWhy}）`);
      for (const x of o.tell) console.log(`    照实告诉：${x}`);
      for (const w of o.warnings) console.log(`    提醒：${w.path ? w.path + "：" : ""}${w.message}`);
      if (o.rejected) {
        console.log(`    下一步：${o.rejected.next}`);
        for (const i of o.rejected.issues) console.log(`    报错：${i.path ? i.path + "：" : ""}${i.message}`);
      }
    }
    console.log(`写进档案：npm run course -- next-segment ${dir} <选项> <开始日期>${r.options.some((o) => o.training === "choose") ? " [--training 要|不要]" : ""}`);
    return 0;
  }
  const [optionId, start] = pos;
  const blocked = consentGate(dir, t, profile, "开下一段");
  if (blocked !== null) return blocked;
  if (!start) {
    console.log("写进档案要给 <选项> <开始日期>（YYYY-MM-DD）");
    return 2;
  }
  const w = openNextSegment(bundle, t, { optionId, start, trainingChoice: trainingArg === undefined ? undefined : trainingArg === "要" });
  if ("error" in w) {
    console.log(w.error);
    return w.issues.length ? print(w.issues) || 1 : 1;
  }
  writeFileSync(path, JSON.stringify(w.profile, null, 2) + "\n");
  const e = w.option.entry;
  console.log(`已写进 ${path}：第 ${e.n} 段第 1 周（${e.start} 起，${e.product}，${e.type}段${e.training ? "，第 1 周是培训期" : ""}）`);
  for (const x of w.option.tell) console.log(`照实告诉：${x}`);
  console.log("接着：npm run profile -- check 0 错误，再 npm run course -- plan 生成这一周的计划单");
  return 0;
}

async function profileCheck(dir: string): Promise<number> {
  const t = await loadTemplates();
  const profile = readJson(join(dir, "档案.json")) as Record<string, any>;
  const { bundle, packages } = loadProfileBundle(dir, profile);
  // 缺确认单列成"要本人去做"，不算错误（不逼 agent 去写确认；出课类命令照样拦）。确认文件坏了也归这一类：agent 动不了它
  const hasMenus = bundle.docs.some((d) => d.kind === "menu" && !d.archived);
  const todo = cliConsentTodo(dir, t, profile, hasMenus);
  if (todo.length) {
    console.log("要本人或监护人自己去做（不算错误；补上之前不出课程、计划单）：");
    for (const l of todo) console.log(`  ${l}`);
    console.log("");
  }
  const state = profileDayState(bundle, t, dateInZone(new Date(), bundle.timeZone));
  if (state.medicalIds.length) console.log("先问医生。旧离线记录不能解除这次限制，请在自托管版核对。");
  if (state.recoveries.length) console.log("还有病后恢复要求。旧离线记录不能证明已完成对应的首次半量，请在自托管版核对。");
  const needsHealth = cliConsentBlock(dir, t, profile, "收筛查").length > 0;
  return print([
    ...auditProfileBundle(bundle, t).map(i => needsHealth && i.path.includes("screening.answers") ? { ...i, message: "请先完成健康信息确认，再核对筛查项" } : i),
    ...bundle.courses.filter(c => !c.archived).flatMap(c => offlineIssues(dir, bundle, t, c.name, c.raw)),
    ...packageIssues(profile, bundle.courses, packages),
  ]);
}

/** 旧题按原文查缺项。只有整套重新逐题核对才能更新筛查日期。 */
async function screenCmd(dir: string, args: string[]): Promise<number> {
  if (args.length && (args.length !== 1 || !["--changed", "--answer"].includes(args[0]))) return 2;
  const t = await loadTemplates();
  const path = join(dir, "档案.json");
  const original = readFileSync(path, "utf8");
  const profile = JSON.parse(original);
  const blocked = cliConsentBlock(dir, t, profile, "收筛查");
  if (blocked.length) {
    console.log("请先由本人或监护人确认健康信息。");
    for (const line of blocked) console.log(line);
    return 1;
  }
  const spec = screeningFor(t.manifest, profile.age);
  if (!spec?.items.length) { console.log("找不到这个年龄段的筛查题"); return 1; }
  if (args[0] === "--changed") {
    if (!profile.screening || !Array.isArray(profile.screening.answers)) {
      console.log("请先核对原档案和原筛查。"); return 1;
    }
    const date = dateInZone(new Date(), resolveTimeZone(undefined, profile));
    pauseForScreening(profile, { date, assessments: loadProfileBundle(dir, profile).bundle.assessments });
    writeFileSync(path, JSON.stringify(profile, null, 2) + "\n");
    console.log("已暂停原资格。旧课请勿继续使用。按成品核对触发评估，由本人用 --answer 完整重筛，并另核本次所需医生意见。");
    return 0;
  }
  if (!args.length) {
    const missing = missingScreening(t.manifest, profile);
    if (!missing.length) { console.log("没有缺答的题目。还需用 profile check 核对重复项、过期和医生同意。"); return 0; }
    console.log("以下题目未答。请用 --answer 重新核对整份筛查。");
    for (const q of missing) console.log(q);
    return 1;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) { console.log("请在交互终端里逐题完成筛查"); return 2; }
  const today = () => dateInZone(new Date(), resolveTimeZone(undefined, profile));
  const date = today();
  const countChanges = () => reviewedChanges(loadProfileBundle(dir, profile).bundle.assessments, date);
  const initial = loadProfileBundle(dir, profile).bundle.assessments;
  const count = reviewedChanges(initial, date);
  const fallReviewPending = needsChangeAssessment(profile, initial) ? profile.screening.fallReviewPending : undefined;
  console.log("请照实逐题回答是或否。整份答完才更新筛查日期。原来的医生同意不自动沿用。中途退出不修改。");
  const answers = [];
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const item of spec.items) {
      const answer = (await rl.question(item + "（是 / 否） ")).trim();
      if (answer !== "是" && answer !== "否") { console.log("只接受是或否，未修改"); return 1; }
      answers.push({ item, answer });
    }
  } finally { rl.close(); }
  if (today() !== date || readFileSync(path, "utf8") !== original || cliConsentBlock(dir, t, profile, "收筛查").length ||
      countChanges() !== count) {
    console.log("日期、档案或确认有变化，请重新核对。未修改。"); return 1;
  }
  preserveSwitchScreening(profile,t);
  const previousDate = profile.screening?.doctorDate;
  if (initial.some(a => a.raw?.kind === "触发" && Array.isArray(a.raw.reasons) &&
      a.raw.reasons.includes("身体变化") && a.raw.date >= profile.screening?.date))
    pauseForScreening(profile);
  profile.screening = { answers, date, reviewedChanges: count, fallReviewPending,
    annualFrom:annualFrom(profile,t.manifest,t.rules,date), doctorCleared: false, ...(previousDate ? {doctorDate:previousDate} : {}) };
  writeFileSync(path, JSON.stringify(profile, null, 2) + "\n");
  console.log("已更新筛查。请核对仍适用的条件、医生同意和旧课。孕期、产后 6 个月内不出计划。");
  return profileCheck(dir);
}

/**
 * 有记录的确认（安全与适配 S1）：显示告知全文，本人打字确认才写确认记录。档案还没建也能先确认（健康信息要在问筛查之前）。
 * 只在交互终端里运行；包一层 script 之类能绕过这一检查，所以另有钩子拦 agent 运行这条命令——约定加钩子，不是强制。
 */
async function consentCmd(dir: string, args: string[]): Promise<number> {
  const t = await loadTemplates();
  const profilePath = join(dir, "档案.json");
  const profile = existsSync(profilePath) ? (readJson(profilePath) as Record<string, any>) : null;
  const plan = planConsent(dir, args, t, profile);
  if ("error" in plan) {
    console.log(plan.error);
    return 2;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log("确认要本人在自己开的终端里运行这条命令（看完告知、自己打字确认），不能由 agent 或脚本代跑。");
    return 2;
  }
  console.log(plan.text);
  console.log("");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`看完了请打字「${CONSENT_PHRASE}」后回车（别的回答不记）：`);
  rl.close();
  if (!isConsentPhrase(answer)) {
    console.log("没有记下确认。");
    return 1;
  }
  const { record, added } = appendConsent(dir, {
    kind: plan.kind, by: plan.by, version: plan.version, product: plan.product ?? undefined,
    templateVersion: t.manifest.version, timeZone: resolveTimeZone(undefined, profile),
  });
  console.log(added ? `已记下：${record.by}确认「${record.kind}」（${record.version}，${record.date}），写在 ${join(dir, CONSENTS_FILE)}` : "这一版已经确认过了，不重复记。");
  return 0;
}

async function importCmd(dir: string, args: string[]): Promise<number> {
  const dry = args.includes("--dry-run");
  const replace = args.includes("--replace");
  const ownerIndex = args.indexOf("--legacy-owner");
  const legacyOwner = ownerIndex < 0 ? undefined : args[ownerIndex + 1];
  const files = args.filter((a, i) => !a.startsWith("--") && (ownerIndex < 0 || i !== ownerIndex + 1));
  if (ownerIndex >= 0 && (!legacyOwner || legacyOwner.startsWith("--") || files.length !== 1 || args.lastIndexOf("--legacy-owner") !== ownerIndex)) {
    console.log("--legacy-owner 后写已由使用者核对的档案代号，每次只导入一份旧记录");
    return 1;
  }
  const templates = await loadTemplates();
  const profile = readJson(join(dir, "档案.json")) as Record<string, any>;
  const { bundle } = loadProfileBundle(dir, profile);
  let rejected = 0;
  let written = 0;
  const now = new Date();
  for (const file of files) {
    console.log(`\n— ${file}`);
    const reject = (why: string) => {
      rejected++;
      console.log(`拒收：${why}`);
    };
    let raw: unknown;
    try {
      if (!statSync(file).isFile()) {
        reject("不是文件");
        continue;
      }
      if (statSync(file).size > 1024 * 1024) {
        reject("文件大于 1 MB，不是练习记录");
        continue;
      }
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      reject("读不了或者解析不了（不是 JSON 文件）");
      continue;
    }
    let event = raw as DayEvent;
    if (event?.schema === DAY_FORMAT || event?.schema === ACTIVITY_FORMAT) {
      if (legacyOwner) { reject("--legacy-owner 仅用于旧练习记录"); continue; }
      const blocked = cliConsentBlock(dir, templates, profile, "收记录");
      if (blocked.length) { reject("请先由本人或监护人确认健康信息：" + blocked.join(" ")); continue; }
      const errors = validateDayEvent(event);
      if (errors.length) { reject(errors.map(e => e.message).join("，")); continue; }
      if (event.date > dateInZone(now, bundle.timeZone)) { reject("不能导入未来日期"); continue; }
      const state = profileDayState(bundle, templates, event.date);
      const prior = bundle.dayEvents?.find(x => x.id === event.id);
      if (event.schema === ACTIVITY_FORMAT && hasSymptoms(event.symptoms) && dayEventBlock(state,event) && !sameJson(prior,event)) {
        console.log("这一天不能再登记训练类活动。只保留不适和停练结论。");
        event = safetyOnly(event);
      }
      if (!sameJson(prior, event) && event.schema === DAY_FORMAT && event.checkedIds?.length) {
        if (event.teenSafetyChecked && profile.age !== "a13") { reject("这份档案不适用青少年补答"); continue; }
        if (profile.age === "a13" && (!event.teenSafetyChecked || !isTeenSafetyReady(readinessFor(templates, profile.product)))) {
          const { checkedIds, priorId, priorDate, teenSafetyChecked, ...facts } = event;
          if (facts.decision === "照常" && !facts.courseRecordId && !facts.allowedVariants && !facts.allowedRelax) {
            reject("旧答复不能解除青少年待核限制，请在新版手机上补完原题。");
            continue;
          }
          console.log("只保留实际记录和限制。青少年待核问题请在新版手机上补完。");
          event = facts;
        }
      }
      if (prior) {
        if (sameJson(prior, event)) console.log("已导入过，跳过");
        else reject("事件编号已占用，不能覆盖");
        continue;
      }
      const rule = priorProblem(event, bundle.dayEvents ?? []) ?? dayEventBlock(state, event);
      if (rule) { reject(rule + "；如有不适请另记停止事件并在复盘照实核对"); continue; }
      const folder = event.schema === DAY_FORMAT ? "当天状态" : "其他运动";
      const target = join(dir, folder, event.date + "-" + event.id + ".json");
      if (existsSync(target)) { reject("同名文件已存在，不能覆盖"); continue; }
      if (hasSymptoms(event.symptoms)) console.log("已有不适，停止加量，按成品处理并照实复盘。");
      if (!dry) {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, JSON.stringify(event, null, 2) + "\n", { flag: "wx" });
        written++;
      }
      bundle.dayEvents!.push(event);
      console.log((dry ? "将导入：" : "已导入：") + relative(dir, target));
      continue;
    }
    const id = (raw as { course?: { source?: { offlineId?: unknown } } })?.course?.source?.offlineId;
    const receipt = readReceipt(dir, id);
    const res = prepareSessionImport(bundle, raw, { replace, now, receipt, legacyOwner });
    if (res.hurt.length) console.log(`【注意】这次有${res.hurt.map((k) => SYMPTOM_NAMES[k]).join("、")}：下周不加量，按成品"疼了怎么办"处理；胸痛胸闷、头晕站不稳要建议就医。`);
    const hurtNote = () => {
      if (res.hurt.length) console.log("这份记录没导入。先核对实际归属，周复盘时把不适照实写进正确档案的复盘数据 symptoms。");
      else if (res.oddSymptoms) console.log("【注意】这份记录的不适那一栏没写或写法不对：按可能有疼痛、头晕、胸闷问使用者，照实写进周复盘。");
    };
    if (res.status === "rejected" || res.status === "clock_skew_future") {
      reject(res.reason ?? "拒收");
      if (res.validationIssues.length) print(res.validationIssues);
      hurtNote();
      continue;
    }
    for (const w of res.warnings) console.log(`[提醒] ${w.path}：${w.message}`);
    if (res.droppedFields.length) console.log(`丢掉了格式里没有的字段：${res.droppedFields.join("、").replace(CONTROL, "")}`);
    if (res.status === "duplicate") {
      console.log(`已经导入过（${res.replaceTarget}），跳过`);
      continue;
    }
    const rec = res.record!;
    let relPath: string;
    if (res.replaceTarget) {
      relPath = res.replaceTarget;
      console.log(`原地覆盖 ${relPath}，改了：${(res.diff ?? []).join("、")}`);
    } else {
      relPath = res.suggestedName!;
      let n = 1;
      const baseNoExt = relPath.slice(0, -5);
      while (existsSync(join(dir, ...relPath.split("/"))) || bundle.sessions.some(s => s.name === relPath)) relPath = `${baseNoExt}_${++n}.json`;
    }
    const target = join(dir, ...relPath.split("/"));
    if (typeof rec.note === "string" && rec.note.trim()) console.log(`备注（照 AGENTS.md 隐私核对：有病名、用药、血压体重数字的，问使用者删掉再导入）：\n  ${rec.note.replace(CONTROL, "")}`);
    if (dry) {
      console.log(`（--dry-run）会写到：${relative(dir, target)}`);
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(rec, null, 2) + "\n", { flag: res.replaceTarget ? "w" : "wx" });
      written++;
    }
    const rel = relative(dir, target).split(sep).join("/");
    bundle.sessions = [...bundle.sessions.filter((s) => s.name !== rel), { name: rel, raw: rec as Record<string, any> }];
    if (!dry) console.log(`已导入：${rel}`);
  }
  if (written) {
    console.log("\n导入完了。原文件还在下载目录、手机、聊天记录里，可以删（个人数据只放在 profiles/）。");
    console.log("档案检查（导入不回滚；复盘过的那一周来了新记录，那一周的复盘数据要照实改）：");
    if (await profileCheck(dir)) console.log("【注意】档案检查有错误：照上面改（多半是那一周的复盘数据——训练次数、有没有不适——和周次推进）。");
  }
  if (rejected) console.log(`\n有 ${rejected} 份记录没导入。`);
  return rejected ? 1 : 0;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`读不了 ${path}：${(e as Error).message}`);
  }
}

function mmss(sec: number): string {
  const s = Math.round(sec);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, file, ...rest] = argv;
  if (cmd === "profile") {
    if (file === "screen" && rest[0]) return screenCmd(rest[0], rest.slice(1));
    if (file === "import" && rest[0] && rest.slice(1).some((a) => !a.startsWith("--"))) return importCmd(rest[0], rest.slice(1));
    if (file === "consent" && rest[0]) return consentCmd(rest[0], rest.slice(1));
    if (file !== "check" || !rest[0]) {
      console.log(USAGE);
      return 2;
    }
    return profileCheck(rest[0]);
  }
  if (cmd === "intake") return intake(file);
  if (cmd === "export") {
    if (!file || !rest[0] || !rest[1]) {
      console.log(USAGE);
      return 2;
    }
    return exportCmd(file, rest[0], rest[1], rest.slice(2));
  }
  if (cmd === "bedtime") return bedtime(file, rest[0]);
  if (cmd === "plan") {
    if (!file) {
      console.log(USAGE);
      return 2;
    }
    if (rest.length) { console.log("计划单只生成现在这一周的（档案 segments 最后一项）：不用写周次"); return 2; }
    return planCmd(file);
  }
  if (cmd === "next-segment") {
    if (!file) {
      console.log(USAGE);
      return 2;
    }
    return nextSegmentCmd(file, rest);
  }
  if (cmd === "assess") {
    if (!file || !rest[0]) {
      console.log(USAGE);
      return 2;
    }
    return assessCmd(file, rest[0], rest.slice(1));
  }
  if (cmd === "moves") {
    if (!file) {
      console.log(USAGE);
      return 2;
    }
    return moves(file);
  }
  if (cmd === "cases") {
    const t = await loadTemplates();
    const bad = failedRedlineCases(t.manifest.redlines);
    for (const c of bad) console.log(`不符：${c.age}·${c.scope}「${c.text}」应该${c.blocked ? "拦下" : "通过"}`);
    console.log(`红线校验样例 ${t.manifest.redlines.cases.length} 条，不符 ${bad.length} 条`);
    return bad.length ? 1 : 0;
  }
  if (!file || !["check", "summary", "srt"].includes(cmd ?? "")) {
    console.log(USAGE);
    return 2;
  }
  const raw = readJson(file);
  if (cmd === "check") {
    const t = await loadTemplates();
    const pi = rest.indexOf("--profile");
    if (pi >= 0 && !rest[pi + 1]) {
      console.log("--profile 后面要写档案文件，如 profiles/<代号>/档案.json");
      return 2;
    }
    if (pi < 0 && !rest.includes("--no-profile")) {
      console.log("课程要连同档案一起检查（安全筛查、成品、周次）：加 --profile profiles/<代号>/档案.json。\n只检查课程本身（样例、开发用）加 --no-profile，这样的结果不能据此把课程交给使用者。");
      return 2;
    }
    const profile = pi >= 0 ? readJson(rest[pi + 1]) as Record<string, any> : undefined;
    let addOns: string[] | undefined;
    let bundle: ProfileBundle | undefined;
    if (profile && basename(rest[pi + 1]) === "档案.json") {
      bundle = loadProfileBundle(dirname(rest[pi + 1]), profile).bundle;
      const src = (raw as any)?.source ?? {};
      const wk = ((profile.segments ?? []) as any[]).filter((s) => s.n === src.segment && s.week === src.week).pop();
      if (wk && typeof wk.start === "string") addOns = currentAddOns(buildAssessContext(bundle, t), wk.start);
    }
    const tctx = bundle ? buildAssessContext(bundle, t) : null;
    const issues = checkCourse(raw, { manifest: t.manifest, readProduct: t.readProduct, profile, plans: t.plans, rules: t.rules, addOns, ...(tctx ? { trainingFor: (w: number) => trainingExportFor(tctx, w) } : {}) });
    if (profile) {
      if (bundle) {
        issues.push(...offlineIssues(dirname(rest[pi + 1]), bundle, t, file, raw));
        issues.push(...[...collectProgressIssues(bundle, t), ...collectRecordIssues(bundle, t)].filter((i) => i.level === "error"));
        const date = dateInZone(new Date(), bundle.timeZone);
        issues.push(...daySafetyIssues(bundle,t,date));
        if (profileDayState(bundle,t,date).recoveries.length && !(raw as any)?.source?.half) {
          issues.push({level:"error",path:"当天状态",message:"还有病后恢复要求，不能按常规课开练"});
        }
        for (const l of cliConsentBlock(dirname(rest[pi + 1]), t, profile)) issues.push({ level: "error", path: "确认", message: l });
        const doc = doctorNeed(buildAssessContext(bundle, t));
        if (doc.needed && !doc.ok) issues.push({ level: "error", path: "screening", message: `医生同意之前不出课程（${doc.reason}：医生同意的日期 doctorDate 要不早于 ${doc.after}）` });
      } else issues.push({ level: "error", path: "", message: "--profile 要给档案目录里的 档案.json（profiles/<代号>/档案.json）：周复盘和个人进度要连同目录一起核对" });
    }
    if (pi < 0) issues.push({ level: "warning", path: "", message: "没有带档案：没核对安全筛查、成品和周次" });
    return print(issues);
  }
  const { course, issues } = validateCourse(raw);
  if (!course) {
    for (const i of issues) console.log(`[错误] ${i.path}：${i.message}`);
    return 1;
  }
  const tl = buildTimeline(course);
  if (cmd === "srt") {
    process.stdout.write(buildSrt(tl.events, tl.totalDuration));
    return 0;
  }
  console.log(`${recordedTitle(course)}（${course.source.product} · 第 ${course.source.week} 周${course.source.day && !isLessonProduct(course.source.product) ? " · " + course.source.day + " 日" : ""}）`);
  console.log(`总时长约 ${mmss(tl.totalDuration)}`);
  for (const b of course.blocks) {
    const head = b.kind === "circuit" ? `循环 ${b.rounds} 轮` : "逐个动作";
    console.log(`- ${head}：${b.items.map((it) => `${it.name} ${itemSpec(it, b.kind === "circuit" ? b.rounds : it.sets ?? 1)}`).join("；")}`);
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(2);
  },
);
