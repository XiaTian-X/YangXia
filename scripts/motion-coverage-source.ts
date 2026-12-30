// 主仓只核对受控发布物。核准表不由此脚本生成，不读档案，不给模板增补图号。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Templates } from "../packages/course-core/src/node.ts";
import { allowedLevels, figureFor, startLevel } from "../packages/course-core/src/plan.ts";
import type { Course, CourseItem } from "../packages/course-core/src/types.ts";
import { motionAt, type MotionClip, type MotionSpan } from "../packages/course-core/src/figure-motion.ts";

export type Source = Templates & { [K in "motions" | "plans" | "rules"]: NonNullable<Templates[K]> };
export function complete(src: Templates): src is Source {
  return !!(src.motions && src.plans && src.rules?.motion && src.rules.readiness?.byProduct);
}

export const pilot = "18-39岁-居家版";
export const textOnly = ["升温", "关节绕环", "收尾深呼吸"];
export const pendingGuides = ["空蹲", "臀桥", "站姿弓步", "站姿穿针"];
export const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export type Bindings = Record<string, string>;
// e581116 的整套模板摘要及交接表（含所有 SVG、文档与级别）。它可以验证旧课退路，
// 但缺少新站姿图，不能拿这份旧件为当前交付签收。混搭旧清单和新图也不适用。
export function previousEdition(templateHash: string, bindings: Bindings) {
  return templateHash === "b71a9079c2630a48faf71869d0014b0d1aa19c215eec1877b6f207d1517d439d" &&
    sha(JSON.stringify(Object.entries(bindings).sort())) === "3ac23540ec54750e7e239cb054b8adb9e6f37fea335330807249ab305d4111dd";
}
export function differences(expected: Bindings, actual: Bindings): string[] {
  const errors: string[] = [];
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (expected[key] !== actual[key]) {
      errors.push([key, "应为", expected[key] ?? "未登记", "实为", actual[key] ?? "缺失"].join(" "));
    }
  }
  return errors;
}

// 用核心库实际取帧函数核对首中末及环接前后。这里用的是片段内归一化时间，不规定训练时长。
export function frameErrors(id: string, clip: MotionClip): string[] {
  const errors: string[] = [];
  const { frames, dur, phases, loop, hold } = clip;
  const animation = clip.lottie as { ip?: number; op?: number; w?: number; h?: number } | undefined;
  if (!Number.isInteger(frames) || frames < 1 || !Number.isFinite(dur) || dur <= 0 ||
      animation?.ip !== 0 || animation.op !== frames + 1 || animation.w !== clip.w || animation.h !== clip.h ||
      !clip.exercises?.length || new Set(clip.exercises).size !== clip.exercises.length ||
      [!!phases, !!loop, hold !== undefined].filter(Boolean).length !== 1 ||
      (phases && !(phases.up && phases.down)) ||
      (hold !== undefined && (!Number.isInteger(hold) || hold < 0 || hold >= frames))) return [id + " 片段规格不符"];
  const item: CourseItem = {
    exercise: clip.exercises[0], figure: id, name: id, mode: phases ? "reps" : "timed",
    tempo: phases ? { start: "up", up: 1, down: 1 } : undefined, rest: 0, quote: [],
  };
  const course: Course = {
    schema: "yangxia.course/1", id, name: id, age: "a18", source: { product: "取帧核对", plan: "yangxia.plans/1", week: 1 },
    blocks: [{ kind: "sets", items: [item] }],
  };
  const base = { itemIndex: 0, start: 0, end: 1, note: "doing" as const };
  const sample = (span: MotionSpan, first: number, count: number) => {
    const points = new Set([0, .5, 1]);
    for (let i = frames; i < first + count; i += frames) {
      for (const offset of [-.01, 0, .01]) points.add((i - first + offset) / count);
    }
    for (const t of points) {
      const result = motionAt({ motion: [span] }, course, { [id]: clip }, t * span.end);
      const wanted = (first + count * t) % frames;
      if (result?.clip !== id || !(result.frame >= 0 && result.frame < frames) ||
          Math.abs(result.frame - wanted) > 1e-6)
        errors.push([id, span.kind === "phase" ? span.phase : "timed", t, "取帧不符"].join(" "));
    }
  };
  if (phases) {
    for (const phase of ["up", "down", "top", "bottom"] as const) {
      const [i, n] = phases[phase] ?? [NaN, NaN];
      if (!phases[phase]) {
        const [a, len] = (phase === "top" ? phases.up : phases.down)!;
        sample({ ...base, kind: "phase", phase }, (a + len) % frames, 0);
      } else if (!Number.isInteger(i) || i < 0 || i >= frames || !Number.isInteger(n) || n < 1 || n > frames) {
        errors.push(id + " " + phase + " 起帧或长度无效");
      } else sample({ ...base, kind: "phase", phase }, i, n);
    }
  } else sample({ ...base, kind: "timed", end: 2 * dur }, hold ?? 0, loop ? 2 * frames : 0);
  return errors;
}

type Sheet = { id: string; file: string; title: string; used_by: string[] };
type Position = {
  key: string;
  role: string;
  clip: string | null;
  // 仅示此位置存在的原件，实际展现还须核角色、原包、实收部分及当前设备状态。
  preview?: string;
  still?: number;
};
export function scanSource(src: Source) {
  const { manifest, rules, plans, motions } = src;
  const errors: string[] = [];
  const positions: Position[] = [];
  const byItem = new Map<string, string>();
  const bindings: Bindings = {};
  const bind = (key: string, value: string) => {
    if (Object.hasOwn(bindings, key)) errors.push(key + " 重复登记");
    bindings[key] = value;
  };
  const lock = (key: string, data: unknown) => bind(key, sha(JSON.stringify(data)));
  const counts = { sheets: 0, references: 0, exercises: 0, withClip: 0, phased: 0, wrapped: 0, holds: 0, loops: 0,
    plans: 0, rows: 0, autoLevels: 0, manualLevels: 0, registeredLevels: 0, warmup: 0, cooldown: 0, rest: 0 };
  const sheets = (manifest as typeof manifest & { figures: Sheet[] }).figures;
  const docs = new Map(src.listDocs().map(name => [name, src.readDoc(name)]));
  const seen = new Map<string, Set<string>>();
  for (const [name, doc] of docs) {
    if (!doc) { errors.push(name + " 正文不可读"); continue; }
    const images = [...doc.matchAll(/!\[([^\]]*)\]\((img\/[^)]+)\)/g)];
    if (images.length) lock("引用/" + name, images.map(m => m[0]));
    for (const [, , file] of images) {
      if (!sheets.some(sheet => sheet.file === file)) errors.push(name + " 未登记 " + file);
      if (!seen.has(file)) seen.set(file, new Set());
      seen.get(file)!.add(name);
      counts.references++;
    }
  }
  for (const sheet of sheets) {
    const file = sheet.file === "img/" + sheet.id + ".svg" ? src.resolveImage(sheet.id + ".svg") : null;
    if (!file || !seen.has(sheet.file)) errors.push(sheet.id + " 图源缺失或未引用");
    else bind("阅读图/" + sheet.id, sha(readFileSync(file)));
    lock("分图/" + sheet.id, sheet);
    counts.sheets++;
  }
  const exercises = new Map(manifest.exercises.map(ex => [ex.id, ex]));
  for (const ex of manifest.exercises) {
    lock("动作/" + ex.id, ex);
    if (!sheets.some(sheet => sheet.id === ex.figure)) errors.push(ex.id + " 缺少阅读图 " + ex.figure);
    const clips = Object.keys(motions.clips).filter(key => motions.clips[key].exercises.includes(ex.id)).sort();
    bind("片段归属/" + ex.id, clips.join(",") || "无自动片段");
    if (clips.length) counts.withClip++;
    counts.exercises++;
  }
  for (const [id, clip] of Object.entries(motions.clips)) {
    const bytes = JSON.stringify(clip);
    const hash = sha(bytes);
    bind("片段/" + id, hash);
    if (hash !== src.motionHashes[id] || hash !== src.motionIndex[id]?.hash ||
        src.motionIndex[id]?.sizeBytes !== Buffer.byteLength(bytes) || src.motionIndex[id]?.id !== id)
      errors.push(id + " 服务端片段索引或字节不符");
    errors.push(...frameErrors(id, clip));
    for (const ex of clip.exercises) if (!exercises.has(ex)) errors.push(id + " 未登记动作 " + ex);
    if (clip.phases) {
      counts.phased++;
      if (Object.values(clip.phases).some(([i, n]) => i + n > clip.frames)) counts.wrapped++;
    } else if (clip.loop) counts.loops++;
    else counts.holds++;
  }
  const motion = rules.motion!;
  for (const field of ["variants", "skip", "hide"] as const) lock("规则/" + field, motion[field] ?? []);
  lock("规则/条件", rules.conditions);
  const registered = new Map<string, string>();
  const levels = new Set<string>();
  for (const entry of motion.levels) {
    const key = [entry.family, entry.ladder, entry.level].join("/");
    bind("登记/" + key, entry.name + "/" + entry.clip);
    registered.set(key, entry.clip);
  }
  counts.registeredLevels = registered.size;
  for (const [name, p] of Object.entries(plans.products)) {
    counts.plans++;
    const text = docs.get(name);
    if (!text) errors.push(name + " 缺原件");
    else bind("原件/" + name, sha(text));
    lock("训练单/" + name, p);
    const spec = rules.readiness!.byProduct[name];
    if (!spec) errors.push(name + " 缺引导");
    p.rows.forEach((row, rowIndex) => {
      counts.rows++;
      for (const move of row.moves) {
        const ladder = row.levels ? p.ladders[move] ?? null : null;
        const rounds = new Set([1, 2, ...(ladder ?? []).map(l => l.later?.[p.code] ?? 1)]);
        const usable = new Set([...rounds].flatMap(round => [...allowedLevels(p, { ...row, moves: [move] }, round, rules)]));
        for (const lv of ladder ? ladder.filter(l => usable.has(l.level)) : [null]) {
          const id = lv?.exercise || move;
          const ex = exercises.get(id);
          const key = [name, row.segments.join("+"), row.weeks.join(","), row.day, rowIndex + 1, row.condition ? row.condition.name + "=" + row.condition.value : "原项",
            move, lv?.level ?? "-", id].join("/");
          const role = row.trim.kind === "skip" ? "跳过" : !ex ? "表外文字" : row.alternate ? "交替禁随拍" :
            row.manualAlternate ? "手动交替" : row.manualStand ? "手动坐站" :
            !row.export.ok || (lv && !lv.export.ok) ? "另做文字" :
            p.code === "a13·bw" && id === "table-row" ? "主动禁显" : "随课片段";
          const clip = ex && (role === "主动禁显" || role === "随课片段")
            ? figureFor(rules, p.code, ex, move, lv, ladder, row) : null;
          if (role === "主动禁显" && clip) errors.push(key + " 禁显却映射 " + clip);
          if (role === "随课片段" && (!clip || !motions.clips[clip]?.exercises.includes(id) ||
              (!!motions.clips[clip]?.phases !== (ex?.mode === "reps"))))
            errors.push(key + " 无适配片段 " + (clip ?? "缺图"));
          const preview = (name === pilot && (
            (id === "dead-bug" && row.day === "A" && role === "交替禁随拍") ||
            (id === "ytw" && ["C", "B+C"].includes(row.day) && role === "另做文字")
          )) || (name === "18-39岁-纯徒手版" && row.day === "B" && id === "shoulder-tap" &&
            role === "手动交替" && lv?.level === 2 && lv.name === "标准");
          positions.push({ key, role, clip, ...(preview ? { preview: "preview/" + id } : {}) });
          // 不按动作名猜级。只有同成品、同编号、同实收标题能唯一反查，才允许作导出核对。
          if (ex && clip && role === "随课片段") {
            const title = lv && ladder && lv.level !== startLevel(ladder) && ladder.filter(l => l.exercise === id).length > 1
              ? ex.short + "·" + lv.name : ex.short;
            const k = [name, id, title.length <= 24 ? title : ex.short].join("/");
            if (byItem.has(k) && byItem.get(k) !== clip) errors.push(k + " 标题不足以区分片段");
            byItem.set(k, clip);
          }
          if (!lv || (role !== "随课片段" && role !== "手动交替")) continue;
          const k = [p.code, move, lv.level].join("/");
          const binding = role === "手动交替" ? "手动/" + lv.name : clip ?? "缺图";
          if (levels.has(k)) {
            if (bindings["级别/" + k] !== binding) errors.push(key + " 同级映射冲突");
          } else {
            levels.add(k);
            bind("级别/" + k, binding);
            if (role === "手动交替") counts.manualLevels++;
            else counts.autoLevels++;
          }
        }
      }
    });
  }
  for (const [key, clip] of registered) {
    if (bindings["级别/" + key] !== clip) errors.push(key + " 登记片段未实际匹配 " + clip);
  }
  for (const [name, spec] of Object.entries(rules.readiness!.byProduct)) {
    lock("替代/" + name, [spec.variants, spec.schedule?.fridayRecovery]);
    for (const variant of spec.variants ?? []) {
      const id = variant.to ?? variant.move;
      const ex = id && exercises.get(id);
      if (!ex || !(variant.id.startsWith("swap-") || variant.id === "low-bar")) continue;
      const key = [name, variant.id, ex.id].join("/");
      if (!motions.clips[ex.figure]?.exercises.includes(ex.id)) errors.push(key + " 替代片段不符");
      byItem.set(key, ex.figure);
      positions.push({ key, role: "器材替代", clip: ex.figure });
    }
    for (const [kind, group] of [["warmup", spec.warmups], ["cooldown", spec.stretches]] as const) {
      for (const [day, sequence] of Object.entries(group ?? {})) {
        const scope = day === "rest" ? "rest" : kind;
        const label = [name, scope, day].join("/");
        lock("引导/" + label, sequence);
        if (name === pilot && scope === "warmup") {
          for (const note of ["侧向摆腿", "空手肩外旋", "徒手 YTW"]) {
            if (sequence.notes.some(n => n.includes(note)))
              positions.push({ key: label + "/备注/" + note, role: "只读备注", clip: null,
                preview: note === "徒手 YTW" ? "preview/ytw" : "warmup/" + note });
          }
        }
        sequence.steps.forEach((step, i) => {
          counts[scope]++;
          for (const side of step.perSide ? [1, 2] : [0]) {
            const key = [label, i + 1, step.name, side].join("/");
            const role = name !== pilot ? "不扩展试点" : textOnly.includes(step.name)
              ? "仅文字" : side === 2 ? "第二侧仅文字" : pendingGuides.includes(step.name) ? "缺图待核" : "原项预览";
            const still = role === "原项预览" && scope !== "warmup" && side === 0 && ["背阔肌", "婴儿式"].includes(step.name);
            positions.push({ key, role, clip: null, ...(role === "原项预览" ? { preview: scope + "/" + step.name } : {}),
              ...(still ? { still: 0 } : {}) });
          }
        });
      }
    }
  }
  return { bindings, positions, errors, counts, byItem };
}
