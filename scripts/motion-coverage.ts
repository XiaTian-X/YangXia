// 只读技术核对。退出码 0 限已运行的检查，1 为实质差异，2 为缺件或参数错误。
// 不用 --sweep 时不枚举导出。两种模式都不推断 UI、试听、动作专业审核或真机结论。
import { loadTemplates, templatesDir } from "../packages/course-core/src/node.ts";
import { complete, differences, previousEdition, scanSource } from "./motion-coverage-source.ts";
import { scanGuides } from "./motion-coverage-guides.ts";
import { sweep } from "./motion-coverage-sweep.ts";
import approved from "./motion-coverage-approved.json" with { type: "json" };

const args = new Set(process.argv.slice(2));
const errors: string[] = [];
const pending: string[] = [];
const untested = {
  网页: "实际可见、示例切换、失焦、替代撤图和提示",
  编排器: "预览、实播与离线导出回读",
  Android: "领取、预计算、离线旧件、换侧、计时、退出、重建与 K60",
  人工: "姿势、支点、方向、语音与实际观感",
};

async function run() {
  if ([...args].some(k => !["--sweep", "--json"].includes(k))) {
    pending.push("仅支持 --json 和 --sweep");
    return;
  }
  if (!await templatesDir()) {
    pending.push("找不到模板，请设置 YANGXIA_TEMPLATES 指向配套模板仓库");
    return;
  }
  const src = await loadTemplates();
  if (!complete(src)) {
    pending.push("缺完整训练单、规则、引导或动作片段，请在模板仓核对发布物");
    return;
  }
  const { templateHash } = src;
  const { bindings, positions, counts, errors: faults, byItem } = scanSource(src);
  const drift = differences(approved, bindings);
  errors.push(...faults);
  // 仅准确匹配上一版才报待验，不能让新版漏图或新旧件混用悄悄退回旧门槛。
  if (previousEdition(templateHash, bindings)) {
    pending.push("旧模板缺站姿猫牛式，请换用配套新版再核");
    return { templateHash, counts, drift };
  }
  errors.push(...drift);
  const guides = await scanGuides(src);
  errors.push(...guides.errors);
  pending.push(...guides.pending);
  const previews = !errors.length && !pending.length
    ? (await import("./motion-coverage-preview.ts")).scanPreviews(src) : undefined;
  if (previews) errors.push(...previews.errors);
  const exports = args.has("--sweep") && !errors.length && !pending.length ? sweep(src, byItem) : undefined;
  if (exports) errors.push(...exports.errors);
  return { templateHash, counts, positions, guides, previews, exports };
}

const result = await run().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("模板还没构建")) pending.push(message);
  else errors.push(message);
  return undefined;
});
process.exitCode = errors.length ? 1 : pending.length ? 2 : 0;
const status = errors.length ? "不通过" : pending.length ? "待验" : "已运行的自动检查通过";
const exported = result?.exports ? "已运行" : "未运行";
if (args.has("--json")) {
  console.log(JSON.stringify({ status, errors, pending, untested, sweep: exported, ...result }));
} else {
  console.log("图示覆盖 · " + status + "，整课枚举" + exported);
  if (result) {
    const c = result.counts;
    console.log("模板摘要", result.templateHash);
    console.log("原图", c.sheets, "引用", c.references, "动作", c.exercises, "有片段关系", c.withClip);
    console.log("分相位", c.phased, "其中含环接", c.wrapped, "保持", c.holds, "循环", c.loops);
    console.log("训练单", c.plans, "行", c.rows, "自动级", c.autoLevels, "专门登记", c.registeredLevels, "肩点手动级", c.manualLevels);
    console.log("热身", c.warmup, "整理", c.cooldown, "非训练日", c.rest);
    if (result.guides) {
      console.log("共用图包预期映射", result.guides.routes.length, "网页纯解析核对", result.guides.tests.length);
      for (const [name, reason] of Object.entries(result.guides.omitted)) console.log(name, reason);
    }
    if (result.previews) console.log("服务端及编排器合成实收核对", result.previews.checks.length, "份");
    if (result.exports) {
      const { errors: _, ...summary } = result.exports;
      console.log("逐课核图", summary);
    }
  }
  for (const item of pending) console.log("待验", item);
  for (const item of errors.slice(0, 20)) console.log("不符", item);
  if (errors.length > 20) console.log("共", errors.length, "项，--json 列全部差异");
  for (const [label, info] of Object.entries(untested)) console.log(label, "另验", info);
}
