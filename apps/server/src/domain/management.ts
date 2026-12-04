import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  activeAddOns, addOnDefs, addOnIssues, ageAt, assessRules, buildAssessContext, dateInZone, productInfo, profileDayState,
} from "@yangxia/course-core";
import { loadProfileState } from "../db/bundle.ts";
import { AppError, type ProfileRowMeta } from "../db/lock.ts";
import type { TemplatesSnapshot } from "../templates/manager.ts";
import { assertConsent, assertNotWithdrawn } from "./consent-ops.ts";

const date = z.iso.date();
const item = z.string().min(1).max(80);
export const ManagementChange = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cardioClear"), date }).strict(),
  z.object({ kind: z.literal("weightClear"), date }).strict(),
  z.object({ kind: z.literal("dietByPro"), date, pro: z.boolean() }).strict(),
  z.object({ kind: z.literal("addClear"), date, items: z.array(item).min(1) }).strict(),
  z.object({ kind: z.literal("addOnLog"), date, item, action: z.enum(["加", "减"]) }).strict(),
]);
const invalid = (reason: string): never => { throw new AppError(422, "MANAGEMENT_INVALID", reason); };
const why = (action: string) => action === "加" ? "按医生同意范围和上一轮复盘核对后加一项" : "本人选择去掉这一项";

export function management(db: DatabaseSync, t: TemplatesSnapshot, meta: ProfileRowMeta, now: Date) {
  assertNotWithdrawn(meta);
  const { bundle } = loadProfileState(db, meta.id);
  const p = bundle.profile;
  const today = dateInZone(now, meta.timezone);
  const ar = assessRules(t.rules);
  const age = ar && ageAt(p, today, ar.assess).age;
  if (!age || age !== meta.age || !["a18", "a40", "a65"].includes(age)) return invalid("请先核对当前年龄段和适用成品");
  const ctx = buildAssessContext(bundle, t, { now });
  const seg = p.segments?.filter((s: { start: string }) => s.start <= today).at(-1);
  const code = productInfo(t.manifest, seg?.product ?? p.product)?.code ?? "";
  const day = profileDayState(bundle, t, today);
  const active = activeAddOns(ctx, today);
  const items = age !== "a65" ? [] : addOnDefs(t.rules, code).map(def => {
    const entry = { date: today, item: def.id, action: "加", why: why("加") };
    const probe = { ...ctx, profile: { ...p, addOnLog: [...(p.addOnLog ?? []), entry] } };
    const blocked = day.conflict || day.blocked || day.pendingIds.length || day.medicalIds.length || day.fallIds.length || day.recoveries.length;
    const reason = seg?.phase !== "稳定" ? "进入稳定期以后才能加项"
      : blocked ? "先处理当天限制或待核对记录"
        : addOnIssues(probe, { newEntries: [entry] }).map(i => i.message).join("。");
    const name = t.manifest.exercises.find(e => e.id === def.move)?.short ?? def.group ?? "";
    const label = def.quotes.at(-1)?.text ?? def.note;
    return {
      id: def.id, label: name && !label.includes(name) ? name + " · " + label.replace(/^或者/, "") : label,
      reminder: def.requiresEachTime, active: active.includes(def.id), reason
    };
  });
  return {
    today, age, version: meta.version, items,
    latest: age === "a65" ? { addClear: p.addClear?.at(-1) } : { cardioClear: p.cardioClear?.at(-1), weightClear: p.weightClear?.at(-1), dietByPro: p.dietByPro?.at(-1) }
  };
}

/** 只追加一条。日期、可加项、陪同和历史都在档案锁里重查，最终仍由整档核对裁决。 */
export function managementPatch(db: DatabaseSync, t: TemplatesSnapshot, meta: ProfileRowMeta, now: Date, change: z.infer<typeof ManagementChange>) {
  const state = management(db, t, meta, now);
  const { kind, ...entry } = change;
  const senior = kind === "addClear" || kind === "addOnLog";
  if (senior !== (state.age === "a65")) return invalid("这份档案不适用这一项");
  if (change.date > state.today) return invalid("只能记录已发生的日期");
  assertConsent(db, t, meta, change.kind === "addOnLog" && change.action === "加" ? "出课" : "收记录");
  const log = JSON.parse(meta.profile_json)[kind] ?? [];
  if (change.date < log.at(-1)?.date) return invalid("请按日期从早到晚追加，核对上一次记录");
  if (change.kind === "addClear" && (new Set(change.items).size !== change.items.length ||
    change.items.some(id => !state.items.some(i => i.id === id)))) return invalid("请只选医生同意的现有项目，每项只选一次");
  if (change.kind === "addOnLog") {
    if (change.date !== state.today) return invalid("加减项按档案今天生效，日期已变请刷新");
    const target = state.items.find(i => i.id === change.item);
    if (!target || target.active !== (change.action === "减")) return invalid("请核对当前加项状态");
    if (change.action === "加" && target.reason) return invalid(target.reason);
    return { [kind]: [...log, { ...entry, why: why(change.action) }] };
  }
  return { [kind]: [...log, entry] };
}
