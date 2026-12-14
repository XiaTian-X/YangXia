// v1.0.0 个人档案目录 / ZIP 迁移导入器（对应需求 A4 与架构 3.5）：
// - 完整扫描根目录与 历史/第N段/{课程,打卡,复盘,评估,计划,菜单}/
// - 保留归一化 legacy_path 与 logical_path，保证 progressLog[].evidence 和 segments[].restart 无损映射
// - 迁入的历史计划单标 readonly_legacy=1 豁免 checkSheet
// - 跳过 .html 课程包、.ics 日历与隐藏文件并输出报告；单事务内跑通 auditProfileBundle 0 错误落库
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  ASSESS_FORMAT,
  auditProfileBundle,
  bedtimeFor,
  currentSegment,
  coursePartOf,
  sameJson,
  type Course,
  validateCourse,
  isValidTimeZone,
  PROFILE_FORMAT,
  REVIEW_FORMAT,
  SESSION_FORMAT,
  type AssessFile,
  type Issue,
  type ProfileBundle,
  type ProfileCourseItem,
  type ProfileDocItem,
  type SessionFile,
} from "@yangxia/course-core";
import type { AuthActor } from "../auth/permissions.ts";
import { isTeenMemberAccount } from "../auth/permissions.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import { writeAuditLog } from "../db/audit.ts";
import { withInitialMembership } from "../domain/membership.ts";
import { AppError } from "../db/lock.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { DEFAULT_ZIP_LIMITS, extractZipStrict, type ZipEntry } from "./zip.ts";

type Obj = Record<string, any>;

export interface ImportV1Options {
  dataDir: string;
  timezone?: string;
  isManaged?: boolean;
  memberUserId?: string | null;
  memberVerified?: boolean;
  codeOverride?: string;
  now?: Date;
}

export interface ImportV1Report {
  profileId: string;
  code: string;
  counts: {
    courses: number;
    sessions: number;
    reviews: number;
    assessments: number;
    documents: number;
  };
  skipped: { path: string; reason: string }[];
  warnings: Issue[];
  notes: string[];
}

function stripCommonRoot(entries: ZipEntry[]): ZipEntry[] {
  // 过滤 macOS 打包附加目录与隐藏文件
  const clean = entries.filter((e) => !e.path.startsWith("__MACOSX/") && !e.path.split("/").some((s) => s.startsWith(".")));
  if (clean.some((e) => e.path === "档案.json")) return clean;
  const profileEntry = clean.find((e) => /^[^/]+\/档案\.json$/.test(e.path));
  if (!profileEntry) return clean;
  const prefix = profileEntry.path.slice(0, profileEntry.path.indexOf("/") + 1);
  return clean
    .filter((e) => e.path.startsWith(prefix))
    .map((e) => ({ path: e.path.slice(prefix.length), data: e.data }));
}

function collectDirectoryEntries(dirPath: string, migrateRoot: string): ZipEntry[] {
  const realRoot = realpathSync(migrateRoot);
  const resolved = resolve(realRoot, dirPath);
  // 先做词法边界校验，避免对越界不存在路径返回 ENOENT 泄露宿主机文件系统存在性
  if (resolved !== realRoot && !resolved.startsWith(realRoot + sep)) {
    throw new AppError(403, "MIGRATE_PATH_FORBIDDEN", "迁移目录必须位于服务端允许的 YANGXIA_MIGRATE_DIR 白名单内");
  }
  let realTarget: string;
  try {
    realTarget = realpathSync(resolved);
  } catch {
    throw new AppError(404, "MIGRATE_PATH_NOT_FOUND", "指定的迁移目录不存在");
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw new AppError(403, "MIGRATE_PATH_FORBIDDEN", "迁移目录必须位于服务端允许的 YANGXIA_MIGRATE_DIR 白名单内");
  }
  if (!statSync(realTarget).isDirectory()) {
    throw new AppError(400, "MIGRATE_NOT_DIR", "指定的迁移路径不是目录");
  }

  const out: ZipEntry[] = [];
  let totalBytes = 0;

  const walk = (cur: string, depth: number) => {
    if (depth > 10) {
      throw new AppError(400, "MIGRATE_DEPTH_EXCEEDED", "迁移目录层级过深（最多 10 层）");
    }
    for (const name of readdirSync(cur)) {
      if (name.startsWith(".")) continue;
      const full = join(cur, name);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw new AppError(400, "MIGRATE_SYMLINK_FORBIDDEN", `迁移目录禁止包含符号链接：${relative(realTarget, full)}`);
      }
      if (lst.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!lst.isFile()) continue;
      if (out.length >= DEFAULT_ZIP_LIMITS.maxFiles) {
        throw new AppError(400, "MIGRATE_TOO_MANY_FILES", `文件数超过上限（${DEFAULT_ZIP_LIMITS.maxFiles}）`);
      }
      if (lst.size > DEFAULT_ZIP_LIMITS.maxFileBytes) {
        throw new AppError(400, "MIGRATE_FILE_TOO_LARGE", `单文件超过 2 MB：${relative(realTarget, full)}`);
      }
      totalBytes += lst.size;
      if (totalBytes > DEFAULT_ZIP_LIMITS.maxTotalBytes) {
        throw new AppError(400, "MIGRATE_TOTAL_TOO_LARGE", "迁移目录总大小超过 50 MB 上限");
      }
      const rel = relative(realTarget, full).split(sep).join("/");
      out.push({ path: rel, data: readFileSync(full) });
    }
  };
  walk(realTarget, 0);
  return out;
}

// 来源是模板 v1.0.0 的 dist/manifest.json。只认该年龄段完整的旧题集合，
// 不把漏答、重复或自编题目当作版本差异。摘要 = SHA-256(JSON.stringify([...items].sort()))。
const adultQuestions = "76c67a6892dbc8ee29fd501239ab9e128c9927e497a9e5210dcac985f26ac52c";
const v1Questions = new Map([
  ["a06", "33b1e133f8adcc53da7b2be6aee743464a4ad4f2ee53c60fa092404eddb649c9"],
  ["a13", "0251aa43defb3973ff47f2f8ef873eda36240129074fa66350d54e51f591eec9"],
  ["a18", adultQuestions], ["a40", adultQuestions],
]);

function matchesV1Questions(profile: Obj): boolean {
  const answers = profile.screening?.answers;
  return Array.isArray(answers) && answers.every(a => typeof a?.item === "string") &&
    v1Questions.get(profile.age) === sha256Hex(JSON.stringify(answers.map(a => a.item).sort()));
}

// 开发版仍可能使用 v1.0.0 模板版本号。仅允许该标签实际导出过的课程结构
// 免于按新处方重算。带拆分、要领卡、变体或离线编号的新课继续走完整审核。
function isV1Course(c: Course): boolean {
  return c.source.templates === "v1.0.0" &&
    Object.keys(c).every(k => ["schema", "id", "name", "age", "source", "blocks", "presentation", "coaching"].includes(k)) &&
    c.source.offlineId === undefined && c.source.variant === undefined &&
    Object.keys(c.coaching ?? {}).every(k => k === "floor" || k === "prefs") &&
    c.blocks.every(b => b.items.every(i => i.mode !== "alternating" && i.cues === undefined && i.alternate === undefined));
}

/** 迁入后只存历史。即使归档或免于重算，也必须按课号核对拆分、出处和所属段周。 */
function inspectCourse(c: ProfileCourseItem, profile: Obj, t: TemplatesSnapshot) {
  const checked = validateCourse(c.raw);
  if (!checked.course) throw new AppError(422, "MIGRATE_AUDIT_FAILED", "课程格式不符：" + c.name, { issues: checked.issues });
  const { id, age, source: s, coaching } = checked.course;
  const belongs = Array.isArray(profile.segments) && profile.segments.some((g: Obj) =>
    g?.n === s.segment && g.week === s.week && (g.product ?? profile.product) === s.product &&
    (g.type ?? "标准") === (s.type ?? "标准"));
  const product = t.manifest.products.find(p => p.name === s.product);
  if (!belongs || product?.age !== age || (c.archived && c.archivedSegment !== s.segment) ||
      s.plan !== "yangxia.plans/1" || !s.segment) {
    throw new AppError(422, "MIGRATE_AUDIT_FAILED", "课程来源或所属段周不符：" + c.name);
  }
  const part = coursePartOf(id, { ...s, segment: s.segment });
  if (part === undefined || (part === null ? coaching?.part !== undefined : !sameJson(part, coaching?.part))) {
    throw new AppError(422, "MIGRATE_AUDIT_FAILED", "课程编号和拆分标记不符：" + c.name);
  }
  return { legacy: isV1Course(checked.course), part: part ?? { n: 1, of: 1 } };
}

/** v1.0.0 按平日起床减 7 小时和 20 分钟缓冲。只接纳恰好符合旧公式的长者旧值。 */
function matchesV1Bedtime(p: Obj, t: TemplatesSnapshot): boolean {
  const m = t.manifest;
  const stage = m.intake.stages.find(s => s.stage === p.stage);
  if (p.age !== "a65" || stage?.age !== "a65" || stage.sleep_hours !== 7 ||
      m.intake.bedtime.buffer_minutes !== 20 || !stage.wakeTargetLimit) return false;
  const old = { ...m, intake: { ...m.intake, stages: [{ ...stage, wakeTargetLimit: undefined }] } };
  const expected = bedtimeFor(old, p.stage, p.wake);
  return !!expected && expected === p.bedtime && expected !== bedtimeFor(m, p.stage, p.wake);
}

export function importV1Entries(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  rawEntries: ZipEntry[],
  opts: ImportV1Options,
): ImportV1Report {
  if (actor.sessionKind === "mobile_bound") {
    throw new AppError(403, "FORBIDDEN", "扫码绑定设备不能执行迁移导入");
  }
  if (isTeenMemberAccount(db, actor)) {
    throw new AppError(403, "FORBIDDEN", "青少年账号无权执行迁移导入");
  }
  const isManaged = opts.isManaged === true;
  if (isManaged && actor.role !== "admin") {
    throw new AppError(403, "FORBIDDEN", "只有管理员可以导入代管子档案");
  }
  if (!isManaged && opts.memberUserId) {
    throw new AppError(400, "INVALID_INPUT", "独立档案不能关联代管成员账号");
  }

  const now = opts.now ?? new Date();
  const entries = stripCommonRoot(rawEntries);
  const profileFile = entries.find((e) => e.path === "档案.json");
  if (!profileFile) {
    throw new AppError(400, "MIGRATE_MISSING_PROFILE", "迁移包中缺少 档案.json");
  }

  let profile: Obj;
  try {
    profile = JSON.parse(profileFile.data.toString("utf8")) as Obj;
  } catch {
    throw new AppError(400, "MIGRATE_INVALID_JSON", "档案.json 不是合法 JSON");
  }
  if (profile.schema !== PROFILE_FORMAT) {
    throw new AppError(422, "MIGRATE_INVALID_PROFILE", `档案 schema 不匹配：${String(profile.schema)}`);
  }
  if (opts.codeOverride?.trim()) {
    profile.code = opts.codeOverride.trim();
  }
  const tz = opts.timezone ?? profile.timezone ?? "Asia/Shanghai";
  if (!isValidTimeZone(tz)) {
    throw new AppError(422, "INVALID_TIMEZONE", `非法 IANA 时区：${tz}`);
  }
  profile.timezone = tz;
  if (Array.isArray(profile.household) && profile.household.length) profile.householdNeedsReview = true;

  const segN = currentSegment(profile)?.n ?? 1;
  const skipped: { path: string; reason: string }[] = [];
  const sessions: SessionFile[] = [];
  const reviewData: Record<string, Obj> = {};
  const reviewJsons = new Map<string, { path: string; raw: Obj; archivedSegment?: number; key: string }>();
  const reviewMds = new Map<string, { path: string; text: string; archivedSegment?: number; key: string }>();
  const courses: ProfileCourseItem[] = [];
  const assessments: AssessFile[] = [];
  const docs: ProfileDocItem[] = [];

  for (const entry of entries) {
    const norm = entry.path;
    if (norm === "档案.json") continue;
    if (norm.startsWith("离线导出/")) {
      skipped.push({ path: norm, reason: "离线导出凭据留在原档案，仅用于命令行导入" });
      continue;
    }
    const lower = norm.toLowerCase();
    if (lower.endsWith(".html") || lower.endsWith(".htm")) {
      skipped.push({ path: norm, reason: "课程包 .html 无需迁移，服务端可随时按档案重新发布" });
      continue;
    }
    if (lower.endsWith(".ics")) {
      skipped.push({ path: norm, reason: "日历文件 .ics 不迁入数据库" });
      continue;
    }

    const archived = norm.startsWith("历史/");
    const archMatch = archived ? /^历史\/第(\d+)段\//.exec(norm) : null;
    const archivedSegment = archMatch ? Number(archMatch[1]) : undefined;
    const rv = /(?:^|\/)复盘\/([^/]+)$/.exec(norm);

    if (lower.endsWith(".json")) {
      let raw: Obj;
      try {
        raw = JSON.parse(entry.data.toString("utf8")) as Obj;
      } catch {
        throw new AppError(422, "MIGRATE_INVALID_JSON", `JSON 解析失败：${norm}`);
      }
      if (raw?.schema === SESSION_FORMAT) {
        sessions.push({ name: norm, raw, archived, archivedSegment });
      } else if (raw?.schema === "yangxia.course/1") {
        courses.push({ name: norm, raw, archived, archivedSegment });
      } else if (raw?.schema === ASSESS_FORMAT) {
        if (raw.entryEvidence !== undefined || raw.prereqsOnly !== undefined)
          throw new AppError(422,"MIGRATE_ENTRY_EVIDENCE","旧版迁入无法核验网页签发的入门依据，请通过原服务端的备份恢复。");
        assessments.push({ name: norm, raw, archived, archivedSegment });
      } else if (raw?.schema === REVIEW_FORMAT) {
        const key = rv ? rv[1] : norm;
        const pairKey = norm.replace(/\.json$/i, "");
        if (reviewJsons.has(pairKey) || Object.hasOwn(reviewData, key)) {
          throw new AppError(422, "MIGRATE_DUPLICATE_REVIEW", "周复盘数据重名，请核对 " + norm);
        }
        reviewData[key] = raw;
        reviewJsons.set(pairKey, { path: norm, raw, archivedSegment, key });
      } else {
        skipped.push({ path: norm, reason: "未识别的 JSON 文件，已跳过" });
      }
    } else if (lower.endsWith(".md") || lower.endsWith(".txt")) {
      const text = entry.data.toString("utf8");
      const isMenu = norm.startsWith("菜单/") || /^历史\/第\d+段\/菜单\//.test(norm);
      const isPlan = norm.startsWith("计划/") || /^历史\/第\d+段\/计划\//.test(norm);
      const isMonthly = !!rv && /^月度总结(?:-.+)?\.md$/i.test(rv[1]);
      if (isMenu) {
        docs.push({ name: norm, text, kind: "menu", archived, archivedSegment, legacyReadonly: true });
      } else if (isPlan) {
        // A4 ②：旧版迁入的历史计划单标 readonly_legacy=1，免于按新模板重跑 checkSheet 报错
        docs.push({ name: norm, text, kind: "plan", archived, archivedSegment, legacyReadonly: true });
      } else if (isMonthly) {
        docs.push({ name: norm, text, kind: "monthly_summary", archived, archivedSegment, legacyReadonly: true });
      } else if (rv) {
        const pairKey = norm.replace(/\.md$/i, "");
        if (reviewMds.has(pairKey)) throw new AppError(422, "MIGRATE_DUPLICATE_REVIEW", "周复盘正文重名，请核对 " + norm);
        reviewMds.set(pairKey, { path: norm, text, archivedSegment, key: rv[1] });
        docs.push({ name: norm, text, kind: "review", archived, archivedSegment, legacyReadonly: true });
      } else {
        skipped.push({ path: norm, reason: "非标准目录下的文本文件，已跳过" });
      }
    } else {
      skipped.push({ path: norm, reason: "非养夏数据文件，已跳过" });
    }
  }

  const pairs = Array.from(new Set([...reviewJsons.keys(), ...reviewMds.keys()]), key => {
    const j = reviewJsons.get(key);
    const m = reviewMds.get(key);
    if (!j || !m || !m.text.trim()) {
      throw new AppError(422, "MIGRATE_INCOMPLETE_REVIEW",
        "周复盘须有同目录同名的 JSON 和非空 Markdown 正文。请核对 " + (m?.path ?? j?.path) +
        "。月度总结请命名为月度总结.md 或月度总结-标题.md");
    }
    return { j, m };
  });

  const bundle: ProfileBundle = {
    profile,
    timeZone: tz,
    sessions,
    reviewData,
    courses,
    assessments,
    docs,
  };

  // 单事务前先跑完整 auditProfileBundle 门禁（0 错误才允许落库）
  const inspected = new Map(courses.map(c => [c, inspectCourse(c, profile, templates)]));
  const old = courses.filter(c => inspected.get(c)!.legacy);
  const oldSet = new Set(old);
  const oldQuestions = matchesV1Questions(profile);
  const oldBedtime = matchesV1Bedtime(profile, templates);
  // 仅有一份实测、无旧题或已使用记录时，文件名和自填日期不能证明曾完成旧版流程。
  if (["a18","a40"].includes(profile.age) && !oldQuestions && !old.length && !sessions.length && !pairs.length &&
      assessments.some(a=>["入门","触发"].includes(a.raw.kind) && a.raw.tests?.length))
    throw new AppError(422,"MIGRATE_ENTRY_HISTORY","无法核实这份成人入门测试的历史依据。请保留原件，核对旧版原题、旧课、练习或周复盘后完整迁入。新建档请从网页“家庭与档案”办理。");
  // 仅迁入这一步容许旧题缺项。数据库保留原回答，之后任何检查仍按现行题阻止出课。
  const auditIssues: Issue[] = auditProfileBundle({ ...bundle, courses: courses.filter(c => !oldSet.has(c)) }, templates, { now })
    .map(i => {
      if (oldQuestions && i.code === "screening_missing" && i.path === "档案.json screening.answers")
        return { ...i, level: "warning", message: "仅保留旧筛查。请完成告知并由使用者重新逐题核对，补齐前不能发课。" + i.message };
      if (oldBedtime && i.code === "BEDTIME_MISMATCH" && i.path === "档案.json bedtime")
        return { ...i, level: "warning", message: "已保留旧版作息。请在家庭与档案核对平日起床时间和新的打卡目标，保存前不能发课。" };
      return i;
    });
  for (const c of old) {
    if (c.archived && (!c.archivedSegment || c.archivedSegment >= segN)) {
      auditIssues.push({ level: "error", path: c.name, message: "历史目录只能放以前段的课程" });
    }
    auditIssues.push({ level: "warning", path: c.name, message: "旧课只作历史保存。完成告知和筛查后重新发布，停用旧课和媒体" });
  }
  const errs = auditIssues.filter((i) => i.level === "error");
  if (errs.length) {
    throw new AppError(422, "MIGRATE_AUDIT_FAILED", "迁移档案未通过规则核对，已取消导入", { issues: auditIssues });
  }

  return withInitialMembership(db, opts.dataDir, actor, profile.age, opts, now, () => {
    const dup = db.prepare("SELECT 1 FROM profiles WHERE code = ?").get(profile.code);
    if (dup) {
      throw new AppError(409, "PROFILE_CODE_CONFLICT", "该档案代号不可用，请更换其他代号");
    }

    const profileId = newId();
    const nowIso = now.toISOString();
    db.prepare(
      `INSERT INTO profiles
        (id, code, owner_user_id, is_managed, member_user_id, timezone, profile_json, version, has_conflict, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
    ).run(
      profileId,
      String(profile.code),
      actor.userId,
      isManaged ? 1 : 0,
      isManaged ? (opts.memberUserId ?? null) : null,
      tz,
      JSON.stringify(profile),
      nowIso,
      nowIso,
    );

    // 写入课程（旧版 v1 课程 JSON 不含交付信封 follow/notes/motionHashes，归档课保留 archived，其余置 superseded 并提醒重新发布）
    for (const c of courses) {
      const src = (c.raw.source ?? {}) as Obj;
      const cSeg = typeof src.segment === "number" ? src.segment : (c.archivedSegment ?? segN);
      const cWeek = typeof src.week === "number" ? src.week : 1;
      const cDay = String(src.day ?? "");
      const half = src.half === true ? 1 : 0;
      const status: "superseded" | "archived" = c.archived ? "archived" : "superseded";
      const courseJson = JSON.stringify(c.raw);
      const { part } = inspected.get(c)!;
      db.prepare(
        `INSERT INTO courses
          (id, profile_id, course_id, segment, week, day, half, part, parts, status, archived_segment, legacy_path,
           course_json, follow_json, notes_json, template_version, template_hash, motion_hashes_json, snapshot_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', ?, '', '{}', ?, ?, ?)`,
      ).run(
        newId(),
        profileId,
        String(c.raw.id ?? ""),
        cSeg,
        cWeek,
        cDay,
        half,
        part.n,
        part.of,
        status,
        c.archivedSegment ?? null,
        c.name,
        courseJson,
        String(src.templates ?? templates.version),
        sha256Hex(courseJson),
        nowIso,
        nowIso,
      );
    }

    // 写入练习记录（入库前校验同 (course_id, started_at) 重复，返回 422 而非未捕获 UNIQUE 500）
    const seenSessionKeys = new Set<string>();
    for (const s of sessions) {
      const raw = s.raw;
      const cid = String(raw.course?.id ?? "");
      const st = String(raw.startedAt ?? nowIso);
      const sk = `${cid}\0${st}`;
      if (seenSessionKeys.has(sk)) {
        throw new AppError(422, "MIGRATE_DUPLICATE_SESSION", `迁移目录包含重复的练习记录（${s.name}），请清理后再导入`);
      }
      seenSessionKeys.add(sk);
      const sym = (raw.symptoms ?? {}) as Obj;
      const hasSymptoms = sym.pain === true || sym.dizzy === true || sym.chest === true ? 1 : 0;
      db.prepare(
        `INSERT INTO workout_sessions
          (id, profile_id, course_id, started_at, ended_at, has_symptoms, edited, stale_course,
           archived_segment, legacy_path, session_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      ).run(
        newId(),
        profileId,
        cid,
        st,
        typeof raw.endedAt === "string" ? raw.endedAt : null,
        hasSymptoms,
        raw.edited === true ? 1 : 0,
        s.archivedSegment ?? null,
        s.name,
        JSON.stringify(raw),
        nowIso,
        nowIso,
      );
    }

    // 写入复盘（配对 json + md，入库前防同 (segment, week, start_date) 重复）
    const segs = Array.isArray(profile.segments) ? (profile.segments as Obj[]) : [];
    const seenReviewKeys = new Set<string>();
    let reviewCount = 0;
    for (const { j, m } of pairs) {
      const startDate = String(j.raw.start ?? "");
      const week = Number(j.raw.week ?? 1);
      const matchedSeg = segs.find((sg) => sg.start === startDate && sg.week === week);
      const segment = j.archivedSegment ?? matchedSeg?.n ?? segN;
      const rk = `${segment}:${week}:${startDate}`;
      if (seenReviewKeys.has(rk)) {
        throw new AppError(422, "MIGRATE_DUPLICATE_REVIEW", `迁移目录包含重复的周复盘数据（${j.path}）`);
      }
      seenReviewKeys.add(rk);
      db.prepare(
        `INSERT INTO reviews
          (id, profile_id, segment, week, start_date, archived_segment, legacy_json_path, legacy_md_path,
           review_json, review_md, created_at, updated_at, readonly_legacy)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      ).run(
        newId(),
        profileId,
        segment,
        week,
        startDate,
        j.archivedSegment ?? null,
        j.path,
        m.path,
        JSON.stringify(j.raw),
        m.text,
        nowIso,
        nowIso,
      );
      reviewCount += 1;
    }

    // 写入评估记录
    for (const a of assessments) {
      db.prepare(
        `INSERT INTO assessments
          (id, profile_id, kind, assess_date, logical_path, archived_segment, assessment_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId(),
        profileId,
        String(a.raw.kind ?? "触发"),
        String(a.raw.date ?? ""),
        a.name,
        a.archivedSegment ?? null,
        JSON.stringify(a.raw),
        nowIso,
      );
    }

    // 写入计划单/菜单/月度总结文档
    let docCount = 0;
    for (const d of docs) {
      if (d.kind === "review" || d.kind === "other") continue;
      const title = d.name.split("/").pop()?.replace(/\.md$/i, "") ?? d.name;
      const mPlan = /第(\d+)段-第(\d+)周/.exec(d.name);
      db.prepare(
        `INSERT INTO documents
          (id, profile_id, doc_type, title, segment, week, archived_segment, legacy_path, readonly_legacy, content_md, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId(),
        profileId,
        d.kind,
        title,
        d.archivedSegment ?? (mPlan ? Number(mPlan[1]) : null),
        mPlan ? Number(mPlan[2]) : null,
        d.archivedSegment ?? null,
        d.name,
        d.legacyReadonly ? 1 : 0,
        d.text,
        nowIso,
        nowIso,
      );
      docCount += 1;
    }

    writeAuditLog(db, {
      actorUserId: actor.userId,
      actorSessionId: actor.sessionId,
      profileId,
      action: "profile.import_v1",
      fields: ["profiles", "courses", "workout_sessions", "reviews", "assessments", "documents"],
      ruleOrReason: isManaged ? "v1_migrate_managed" : "v1_migrate_self",
      now,
    });

    return {
      profileId,
      code: String(profile.code),
      counts: {
        courses: courses.length,
        sessions: sessions.length,
        reviews: reviewCount,
        assessments: assessments.length,
        documents: docCount,
      },
      skipped,
      warnings: auditIssues.filter((i) => i.level === "warning"),
      notes: [
        "浏览器本地保存的编排器偏好和自定义方案库不在 v1.0.0 档案目录内，无法自动迁移，请在网页端或手机端按需重新设置。",
        "迁入的旧版计划单（计划/*.md）已按历史只读方式保存，后续请通过「生成计划单」按当前模板生成最新一周。",
      ],
    };
  });
}

export function importV1Zip(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  zipBuffer: Buffer,
  opts: ImportV1Options,
): ImportV1Report {
  const entries = extractZipStrict(zipBuffer);
  return importV1Entries(db, templates, actor, entries, opts);
}

export function importV1Directory(
  db: DatabaseSync,
  templates: TemplatesSnapshot,
  actor: AuthActor,
  dirPath: string,
  migrateRoot: string | undefined,
  opts: ImportV1Options,
): ImportV1Report {
  if (actor.role !== "admin") {
    throw new AppError(403, "FORBIDDEN", "只有管理员可从服务器本地目录导入迁移档案");
  }
  if (!migrateRoot) {
    throw new AppError(400, "MIGRATE_DIR_UNCONFIGURED", "服务端未配置 YANGXIA_MIGRATE_DIR，请改用 ZIP 上传导入");
  }
  const entries = collectDirectoryEntries(dirPath, migrateRoot);
  return importV1Entries(db, templates, actor, entries, opts);
}
