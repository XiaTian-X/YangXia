// 仅停服核对旧关系。部署者、持有人和本人当面逐档核实，不能推定限制已解除。
import type { DatabaseSync } from "node:sqlite";
import { buildAssessContext, dateInZone, doctorNeed, hasSymptoms, profileDayState } from "@yangxia/course-core";
import { writeAuditLog } from "../db/audit.ts";
import { loadProfileState } from "../db/bundle.ts";
import { AppError, type ProfileRowMeta } from "../db/lock.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { assertExistingMember } from "./membership.ts";
import { resetSubjectAccess } from "./member-change.ts";
import { withRevocationReceipt } from "./ownership-ledger.ts";
import { auditProfileForMutation } from "./profile-ops.ts";

export function reviewCandidates(db: DatabaseSync, username: string) {
  const rows = db.prepare(`SELECT p.id,p.version,p.code,p.is_managed FROM profile_subjects s
    JOIN profiles p ON p.id=s.id JOIN users u ON u.id=s.subject
    WHERE u.username=? COLLATE NOCASE AND p.identity_state IN ('review','relink') ORDER BY p.id`)
    .all(username) as { id: string; version: number; code: string; is_managed: number }[];
  if (!rows.length) throw Error("没有待核对的旧关联或重复本人档案");
  return rows;
}

function assertArchivable(db: DatabaseSync, t: TemplatesSnapshot, p: ProfileRowMeta, now: Date) {
  const { bundle } = loadProfileState(db, p.id);
  const day = profileDayState(bundle, t, dateInZone(now, p.timezone));
  const doc = doctorNeed(buildAssessContext(bundle, t, { now }));
  if (p.has_conflict || p.withdraw_requested_at || p.adult_pending || day.blocked || day.conflict ||
      day.decision !== "照常" || day.allowedVariants !== undefined || day.familyRequired ||
      day.starts.length || day.pendingIds.length || day.medicalIds.length || day.fallIds.length || day.recoveries.length ||
      (doc.needed && !doc.ok) || bundle.sessions.some(s => hasSymptoms(s.raw.symptoms)) ||
      bundle.dayEvents?.some(e => hasSymptoms(e.symptoms)) ||
      Object.values(bundle.reviewData).some(r => r.symptoms === true) ||
      auditProfileForMutation(bundle, t, now).some(i => i.level === "error"))
    throw Error("拟转为历史的档案有未解决事项或无法自动排除的限制，继续暂停。请核对是否应保留这份档案为当前。");
}

export function resolveDuplicate(db: DatabaseSync, dataDir: string, t: TemplatesSnapshot, username: string,
  seen: ReturnType<typeof reviewCandidates>, code: string | null, now: Date, mistaken: string[] = []) {
  withRevocationReceipt(db, dataDir, () => {
    const rows = reviewCandidates(db, username);
    const own = rows.filter(p => !mistaken.includes(p.code));
    if (JSON.stringify(rows) !== JSON.stringify(seen) ||
        mistaken.some(c => !rows.some(p => p.code === c && p.is_managed)) ||
        (own.length ? !own.some(p => p.code === code) : code !== null))
      throw Error("代号或核对范围有变，未修改。");
    // 最后核对保留项，确保同一组内其余位置都已释放。
    for (const row of rows.sort((a, b) => Number(a.code === code) - Number(b.code === code))) {
      const p = db.prepare("SELECT * FROM profiles WHERE id=?").get(row.id) as unknown as ProfileRowMeta;
      if (p.review_incomplete) throw Error("核对所需历史不完整，继续暂停。");
      const wrong = mistaken.includes(p.code);
      const history = !wrong && p.code !== code;
      // 历史档不能再补答。其余档保留全部限制，包括须由本人在重新配对后处理的待答。
      if (history) assertArchivable(db, t, p, now);
      resetSubjectAccess(db, p.id, now);
      const member = wrong || history ? null : p.member_user_id;
      let state = history ? "history" : "active";
      if (member) {
        try {
          if (member === p.owner_user_id) state = "relink";
          else assertExistingMember(db, p.age, member, p.id);
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          state = "relink";
        }
        if (state === "relink" && p.identity_state === "relink")
          throw Error("该账号仍不符合条件。请由有权管理者在网页重新关联或解除。");
      }
      db.prepare("UPDATE profiles SET identity_state=?,member_user_id=?,version=version+1,updated_at=? WHERE id=?")
        .run(state, member, now.toISOString(), p.id);
      writeAuditLog(db, {
        profileId: p.id, action: "cli.identity_review", fields: ["identity_state", "member_user_id", "grant_id", "consents", "courses"],
        ruleOrReason: wrong ? "wrong_link_removed" : history ? "history" : "current", now,
      });
    }
  });
}
