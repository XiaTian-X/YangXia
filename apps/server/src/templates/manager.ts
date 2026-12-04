// 模板快照只读管理器与原子热重载（先构造不可变快照校验通过再替换指针，在事务内复核有效课）。
import type { DatabaseSync } from "node:sqlite";
import {
  MANIFEST_FORMAT,
  PLANS_FORMAT,
  RULES_FORMAT,
  type TemplateBundle,
} from "@yangxia/course-core";
import { loadTemplates, type MotionIndexEntry, type Templates } from "@yangxia/course-core/node";
import { writeAuditLog } from "../db/audit.ts";
import { AppError, withTransaction } from "../db/lock.ts";
import { invalidateAffectedCoursesInTx } from "../domain/profile-ops.ts";

export interface TemplatesSnapshot extends TemplateBundle {
  version: string;
  dir: string;
  templateHash: string;
  motionIndex: Record<string, MotionIndexEntry>;
  motionHashes: Record<string, string>;
  loadedAt: string;
  listDocs: () => string[];
  readDoc: (name: string) => string | null;
  resolveImage: (file: string) => string | null;
}

function toSnapshot(loaded: Templates, loadedAt: string): TemplatesSnapshot {
  if (loaded.manifest?.format !== MANIFEST_FORMAT) {
    throw new AppError(500, "TEMPLATE_INVALID", `模板 manifest 格式不匹配：${loaded.manifest?.format}`);
  }
  if (!loaded.plans || loaded.plans.format !== PLANS_FORMAT) {
    throw new AppError(500, "TEMPLATE_INVALID", "模板缺少合法的 plans.json");
  }
  if (!loaded.rules || loaded.rules.format !== RULES_FORMAT) {
    throw new AppError(500, "TEMPLATE_INVALID", "模板缺少合法的 rules.json");
  }
  // 正文参与课程核对和告知版本计算，必须和训练单一起切换。重载失败时仍能读到原来的整套正文。
  const docs = new Map(loaded.listDocs().map((name) => [name, loaded.readDoc(name)]));
  const readDoc = (name: string) => docs.get(name.replace(/\.md$/, "")) ?? null;
  for (const product of loaded.manifest.products) {
    if (!readDoc(product.name)) throw new AppError(500, "TEMPLATE_INVALID", `模板缺少成品正文「${product.name}」`);
  }
  return {
    manifest: loaded.manifest,
    readProduct: readDoc,
    plans: loaded.plans,
    rules: loaded.rules,
    motions: loaded.motions,
    version: loaded.manifest.version,
    dir: loaded.dir,
    templateHash: loaded.templateHash,
    motionIndex: loaded.motionIndex,
    motionHashes: loaded.motionHashes,
    loadedAt,
    listDocs: () => [...docs.keys()],
    readDoc,
    resolveImage: loaded.resolveImage,
  };
}

export interface ReloadResult {
  previousVersion: string;
  version: string;
  templateHash: string;
  profilesChecked: number;
  coursesInvalidated: number;
}

export class TemplatesManager {
  private snapshot: TemplatesSnapshot;
  private readonly explicitDir?: string;
  private readonly customLoader?: () => Promise<TemplatesSnapshot>;

  constructor(initial: TemplatesSnapshot, opts?: { explicitDir?: string; customLoader?: () => Promise<TemplatesSnapshot> }) {
    this.snapshot = initial;
    this.explicitDir = opts?.explicitDir;
    this.customLoader = opts?.customLoader;
  }

  static async create(explicitDir?: string): Promise<TemplatesManager> {
    const loaded = await loadTemplates(explicitDir);
    return new TemplatesManager(toSnapshot(loaded, new Date().toISOString()), { explicitDir });
  }

  current(): TemplatesSnapshot {
    return this.snapshot;
  }

  /** 启动、在线恢复、重载和手机取课都用当前内容复核。同号的模板也可能改过。 */
  private checkInTx(db: DatabaseSync, pid: string, next: TemplatesSnapshot, now: Date,
    actor?: { userId: string; sessionId: string }): number {
    const pending = db.prepare(`SELECT 1 FROM courses WHERE profile_id = ? AND (status = 'active' OR variant LIKE 'swap-%')
      UNION ALL SELECT 1 FROM documents WHERE profile_id = ? AND doc_type = 'plan'
        AND archived_segment IS NULL AND readonly_legacy = 0 LIMIT 1`).get(pid, pid);
    if (!pending) return 0;
    const stats = { retiredSheets: 0, progressConflict: false };
    const count = invalidateAffectedCoursesInTx(db, pid, next, now, stats).length;
    if (count || stats.retiredSheets || stats.progressConflict) {
      db.prepare("UPDATE profiles SET version = version + 1, updated_at = ? WHERE id = ?").run(now.toISOString(), pid);
      writeAuditLog(db, {
        actorUserId: actor?.userId, actorSessionId: actor?.sessionId, profileId: pid,
        action: actor ? "courses.invalidated_by_template_reload" : "courses.invalidated_by_recheck",
        fields: [...(count ? ["courses.status"] : []), ...(stats.retiredSheets ? ["documents.status"] : []), ...(stats.progressConflict ? ["profiles.has_conflict"] : [])],
        ruleOrReason: `templates:${next.version}`, now,
      });
    }
    return count;
  }

  recheckProfile(db: DatabaseSync, profileId: string, now: Date): number {
    return withTransaction(db, () => this.checkInTx(db, profileId, this.snapshot, now));
  }

  private checkAllInTx(db: DatabaseSync, next: TemplatesSnapshot, now: Date, actor?: { userId: string; sessionId: string }) {
    const profiles = db.prepare("SELECT id FROM profiles").all() as { id: string }[];
    let coursesInvalidated = 0;
    for (const { id } of profiles) coursesInvalidated += this.checkInTx(db, id, next, now, actor);
    return { profilesChecked: profiles.length, coursesInvalidated };
  }

  recheckAll(db: DatabaseSync, now: Date) {
    return withTransaction(db, () => this.checkAllInTx(db, this.snapshot, now));
  }

  async reload(getDb: () => DatabaseSync, actor: { userId: string; sessionId: string }, now = new Date()): Promise<ReloadResult> {
    const next = this.customLoader
      ? await this.customLoader()
      : toSnapshot(await loadTemplates(this.explicitDir), now.toISOString());
    // 异步加载后再取连接。逐档案提交会在中途失败时留下混用两个模板的库。
    const db = getDb();
    const previousVersion = this.snapshot.version;
    const counts = withTransaction(db, () => {
      const result = this.checkAllInTx(db, next, now, actor);
      writeAuditLog(db, {
        actorUserId: actor.userId, actorSessionId: actor.sessionId, profileId: null,
        action: "templates.reload", fields: ["template_version", "template_hash"],
        ruleOrReason: `${previousVersion}->${next.version}`, now,
      });
      return result;
    });
    this.snapshot = next;
    return { previousVersion, version: next.version, templateHash: next.templateHash, ...counts };
  }
}
