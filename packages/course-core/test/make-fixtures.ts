// 从真实模板生成测试样例（模板更新后重新运行）：
//   node packages/course-core/test/make-fixtures.ts
// 保留各份训练单和规则，正文只摘风险告知章节及课程核对所需的原文。
// 动图只留 MOTION_CLIPS 这几段，模板不在时测试和 e2e 使用。
import { safetySection } from "../src/consent.ts";
import { GYM_SLOT_SWAPS } from "../src/day.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadTemplates, requirePlans } from "../src/node.ts";
import type { Course } from "../src/types.ts";

const FIX = new URL("../../../contracts/fixtures/", import.meta.url).pathname;
const plain = (s: string) => s.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();

const t = await loadTemplates();
const courses = readdirSync(join(FIX, "courses"))
  .filter((f) => f.startsWith("ok-"))
  .map((f) => JSON.parse(readFileSync(join(FIX, "courses", f), "utf8")) as Course);

// 离线也要能建各年龄的档案、从起始期转稳定期、核对菜单与训练两种告知。
const { plans, rules } = requirePlans(t);
const PLAN_PRODUCTS = Object.keys(plans.products);
const exerciseIds = new Set(courses.flatMap((c) => c.blocks.flatMap((b) => b.items.map((i) => i.exercise))));
for (const name of PLAN_PRODUCTS) {
  const p = plans.products[name];
  for (const r of p.rows) r.moves.forEach((mv) => exerciseIds.add(mv));
  for (const v of rules.readiness?.byProduct[name]?.variants ?? []) {
    if (v.move) exerciseIds.add(v.move);
    if (v.to) exerciseIds.add(v.to);
  }
  for (const l of Object.values(p.ladders).flat()) exerciseIds.add(l.exercise);
}
const planQuotes = (name: string) => (PLAN_PRODUCTS.includes(name) ? plans.products[name].rows.flatMap((r) =>
  [...Object.values(r.evidence ?? {}).flat(), ...r.quotes.map((q) => q.text)]).map(plain) : []);
const quotes = courses.flatMap((c) => c.blocks.flatMap((b) => b.items.flatMap((i) => i.quote.map(plain))));

const m = t.manifest;
const manifest = {
  ...m,
  exercises: m.exercises.filter(e => exerciseIds.has(e.id)),
};
delete (manifest as Record<string, unknown>).figures;
// 官方参数只留评估要用的 BMI 切点（低体重、超重、肥胖）
(manifest as Record<string, unknown>).params = ((m as unknown as { params: { id: string }[] }).params ?? []).filter((x) => ["BMI_CN", "WEIGHT_LOW_CN"].includes(x.id));
writeFileSync(join(FIX, "manifest.json"), JSON.stringify(manifest, null, 1) + "\n");

mkdirSync(join(FIX, "products"), { recursive: true });
for (const { name, phase } of m.products as (typeof m.products[number] & { phase?: string })[]) {
  const text = t.readProduct(name);
  if (!text) throw new Error("样例缺少成品正文：" + name);
  const safety = safetySection(text);
  if (!safety && phase !== "附册") throw new Error("样例缺少安全须知：" + name);
  const lines = text.split("\n");
  // 原文所在的行；表格行再带上它的表头和分隔行（课程检查要靠表头判断那一格是第几周）
  const idx = new Set<number>();
  const qs = [...quotes, ...planQuotes(name), ...(rules.readiness?.byProduct[name]?.variants.flatMap(v => v.evidence.map(plain)) ?? [])];
  lines.forEach((line, i) => {
    const normalized = plain(line);
    if (!qs.some((q) => normalized.includes(q))) return;
    idx.add(i);
    if (!line.trim().startsWith("|")) return;
    let j = i - 1;
    while (j >= 0 && lines[j].trim().startsWith("|") && !/^\s*\|[\s|:-]+\|\s*$/.test(lines[j])) j--;
    if (j >= 1 && /^\s*\|[\s|:-]+\|\s*$/.test(lines[j])) {
      idx.add(j);
      idx.add(j - 1);
    }
  });
  const keep = [...idx].sort((a, b) => a - b).map((i) => lines[i]);
  // 注释和节选行放在告知章节外。测试与真实成品的告知版本必须相同。
  const excerpt = [
    "# 养夏测试样例 · " + name,
    "仅供自动测试，由 make-fixtures.ts 生成，缺少完整正文，请勿照此训练。未经专业审核，不是医学建议，不能替代医生的判断。",
    ...(safety ? [safety] : []),
    ...(keep.length ? ["## 课程核对用的原文节选", keep.join("\n")] : []),
  ].join("\n\n") + "\n";
  if (safetySection(excerpt) !== safety) throw new Error("节选改变了安全须知：" + name);
  writeFileSync(join(FIX, "products", name + ".md"), excerpt);
  console.log(`${name}：摘了 ${keep.length} 行`);
}
mkdirSync(join(FIX, "data"), { recursive: true });
writeFileSync(join(FIX, "data", "plans.json"), JSON.stringify(plans) + "\n");
writeFileSync(join(FIX, "data", "rules.json"), JSON.stringify(rules, null, 1) + "\n");
const MOTION_CLIPS = ["squat", "plank", "gym-farmer-walk", ...Object.values(GYM_SLOT_SWAPS).map(s => s.to)];
if (!t.motions) {
  throw new Error(existsSync(join(t.dir, "dist", "data", "motions.json"))
    ? "模板的 dist/data/motions.json 读不出（格式不认识或文件坏了）：先更新模板仓库，再运行 python3 tpl.py all"
    : "模板没有 dist/data/motions.json：先在模板仓库运行 python3 tpl.py all");
}
const motionRows = MOTION_CLIPS.map((id) => {
  const clip = t.motions!.clips[id];
  if (!clip) throw new Error("模板缺少样例动图：" + id);
  return `${JSON.stringify(id)}:${JSON.stringify(clip)}`;
});
writeFileSync(join(FIX, "data", "motions.json"),
  `{"format":${JSON.stringify(t.motions.format)},"version":${JSON.stringify(t.motions.version)},"clips":{\n${motionRows.join(",\n")}\n}}\n`);
console.log(`manifest：${manifest.products.length} 份成品、${manifest.exercises.length} 个动作，模板版本 ${m.version}`);
console.log(`训练单：${PLAN_PRODUCTS.length} 份成品`);
