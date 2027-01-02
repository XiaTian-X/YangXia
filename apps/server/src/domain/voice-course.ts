import type { CourseDbRow } from "../db/bundle.ts";
import type { ServerContext } from "../context.ts";
import { sha256Hex } from "../crypto/tokens.ts";
import { courseRowToEnvelope } from "./profile-ops.ts";
import { DEFAULT_SCRIPT_ID, getVoiceScript } from "./voice-scripts.ts";
import type { voicePackRights } from "./voice-pack-store.ts";

type Pack = ReturnType<typeof voicePackRights>["packs"][number];

// 短口令无需长讲解窗口。新版登记前只认四份已核整课，不能借一次授权跨到派生课。
export function shortCourse(ctx: ServerContext, row: CourseDbRow) {
  const t = ctx.templates.current();
  if (!row.batch_id || row.status !== "active" || row.variant || row.half || row.part !== 1 || row.parts !== 1 ||
      row.template_hash !== t.templateHash || row.template_version !== t.version) return null;
  const { envelope } = courseRowToEnvelope(row);
  const course = envelope.course;
  const s = course.source;
  const baseline = getVoiceScript(DEFAULT_SCRIPT_ID)?.match;
  if (!baseline || course.edited || course.coaching?.part || s.offlineId || s.half || s.variant ||
      course.id !== row.course_id || s.plan !== baseline.planFormat || s.templates !== baseline.templatesVersion ||
      !baseline.approvedProducts.has(s.product) || baseline.approvedProducts.get(s.product) !== course.age ||
      s.type !== "标准" || s.phase !== "起始" || !/^[ABCD]$/.test(s.day ?? "") || s.day !== row.day ||
      s.segment !== row.segment || s.week !== row.week || ![1,2,3,4].includes(s.week) || sha256Hex(JSON.stringify(envelope)) !== row.snapshot_hash) return null;
  return { courseRecordId:row.id, snapshotHash:row.snapshot_hash, batchId:row.batch_id };
}

export function packBinding(p: Pack) {
  const { permission, until, seriesId, revision, releaseSeq, timbre, contentId, compatId, manifestSha256,
    gzipSha256, pcmSha256, manifestBytes, gzipBytes, sourceKind, supersedes } = p;
  return { permission, until, seriesId, revision, releaseSeq, timbre, contentId, compatId, manifestSha256,
    gzipSha256, pcmSha256, manifestBytes, gzipBytes, sourceKind, supersedes, default:p.default };
}

export function pairsForPack(ctx:ServerContext, pack?:Pack) {
  const result = new Map<string, {pairingId:string,shortContentId:string,shortCompatId:string,shortRevision:string}>();
  if (!pack?.canStart || pack.sourceKind !== "recorded" || pack.until <= ctx.now().getTime()) return result;
  // 关联只是排序依据。长讲解仍需单独核验收听权限、窗口及具体录音。
  const rows = ctx.getDb().prepare(`SELECT p.id,p.revision FROM voice_pairings p
    JOIN voice_releases r ON r.id=p.release_id AND r.author_id=p.author_id AND r.digest=p.digest AND r.revision=p.revision
    JOIN voice_pack_releases s ON s.author_id=p.author_id AND s.revision=p.short_revision AND s.scope=r.scope
    WHERE p.short_revision=? AND p.short_content=? AND p.short_compat=? AND r.status='active' AND s.status='active'`)
    .all(pack.revision,pack.contentId,pack.compatId);
  for (const row of rows) result.set(String(row.revision),{pairingId:String(row.id),shortContentId:pack.contentId,
    shortCompatId:pack.compatId,shortRevision:pack.revision});
  return result;
}
