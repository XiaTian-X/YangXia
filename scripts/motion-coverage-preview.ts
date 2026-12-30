// 使用训练单的合成导出，分别走服务端和离线编排器的原件判定。只核当前部分，不造数据库记录或离线文件。
import { verifiedDayFigures, verifiedStretchGuides } from "../apps/server/src/domain/friday-recovery.ts";
import { coursePreview } from "../apps/sequencer/src/figure/guide.ts";
import { courseItems } from "../packages/course-core/src/figure-motion.ts";
import { exportCourse } from "../packages/course-core/src/plan.ts";
import { positionedFollow } from "../packages/course-core/src/split.ts";
import { makeProfile } from "../packages/course-core/test/sweep.ts";
import { pilot, type Source } from "./motion-coverage-source.ts";

const body = "18-39岁-纯徒手版";
// 成品、段型、当天安排、肩点级别、预期示例、原热身、原整理。不能靠同名步骤或总课时相同推演。
const examples = [
  [pilot, "标准", "A", 0, "dead-bug", true, true],
  [pilot, "标准", "B", 0, undefined, true, true],
  [pilot, "标准", "C", 0, "ytw", true, true],
  [pilot, "标准", "D", 0, undefined, false, true],
  [pilot, "减量", "B+C", 0, "ytw", false, false],
  [body, "标准", "B", 1, undefined, false, false],
  [body, "标准", "B", 2, "shoulder-tap", false, false],
  [body, "标准", "B", 3, undefined, false, false],
  [pilot + "（稳定期）", "稳定", "A", 0, undefined, false, false],
] as const;

export function scanPreviews(src: Source) {
  const { plans, rules, manifest } = src;
  const errors: string[] = [];
  const checks: { key: string; part: number; expected?: string; server?: string; sequencer?: string }[] = [];
  const guides = rules.readiness!.byProduct[pilot].stretches!;
  const altered = { ...guides, rest: { ...guides.rest, notes: [...guides.rest.notes, "合成变更"] } };
  if (!verifiedStretchGuides(guides, true)?.rest || verifiedStretchGuides(altered, true)?.rest ||
      verifiedStretchGuides(guides, false)?.rest || !verifiedStretchGuides(altered, true)?.A)
    errors.push("原整套与整理的摘要或条件没有隔离");
  for (const [product, type, day, level, expected, warmup, cooldown] of examples) {
    const plan = plans.products[product], spec = rules.readiness!.byProduct[product];
    const week = 3;
    const profile = makeProfile(src, product, plan, type, 2, week, true);
    if (level) profile.progress["shoulder-tap"] = { level };
    for (const half of [false, true]) {
      const key = [product, type, day, level, half ? "半量" : "整量"].join("/");
      const training = !half && type !== "稳定";
      const r = exportCourse({ plans, rules, manifest, profile, week, day, half,
        ...(training ? { training: { keep: true, group: "training" } } : {}) });
      if (!r.course || r.issues.some(i => i.level === "error")) { errors.push(key + " 未出课"); continue; }
      const courses = r.parts ?? [r.course];
      const follow = courses.map((_, i) => positionedFollow(r.follow, courses, i).map(f => ({
        ...f, name: manifest.exercises.find(ex => ex.id === f.name)?.short || f.name,
      })));
      const parts = courses.map((c, i) => ({
        n: i + 1, minutes: 0, moves: courseItems(c).map(item => item.name),
        follow: follow[i].map(f => f.name + " · " + f.reason),
      }));
      const preview = { ...parts[0], training, parts: r.parts ? parts : null };
      const args = [plan, spec, r.course, r.parts ?? null, r.follow, preview] as const;
      const marked = verifiedDayFigures(src.templateHash, ...args);
      if (verifiedDayFigures("", ...args) || !!marked?.warmup !== warmup ||
          !!marked?.cooldown !== (cooldown && !(half && day === "D")) ||
          (marked?.examples?.length ?? 0) !== Number(!!expected)) errors.push(key + " 服务端原件或引导不符");
      for (const [i, course] of courses.entries()) {
        const wanted = expected === "dead-bug" && i + 1 !== courses.length ? undefined : expected;
        const offline = { ...course, source: { ...course.source, offlineId: "0".repeat(32) },
          offlineFollow: follow[i].filter(f => f.name !== "平板肩点") };
        const version = course.source.templates ?? null;
        const server = marked?.examples?.find(e => e.part === i + 1)?.exercise;
        const sequencer = coursePreview(offline, version);
        checks.push({ key, part: i + 1, expected: wanted, server, sequencer });
        if (server !== wanted || sequencer !== wanted || coursePreview(offline, null) ||
            coursePreview({ ...offline, offlineFollow: undefined }, version))
          errors.push(key + " 第 " + (i + 1) + " 部分实收错位、缺示例或旧件误配");
      }
    }
  }
  return { checks, errors };
}
