import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { pilot, pendingGuides, sha, textOnly, type Source } from "./motion-coverage-source.ts";

export interface Route {
  scope: string;
  name: string;
  pack: string;
  panels: string[];
  sided: boolean;
  hold?: number;
}

interface Drawing { name: string; views: string[]; frames: number; sided: boolean }
interface Resolver {
  hasGuideFigure: (scope: string, name: string, side: number, still: boolean) => boolean;
  guideDrawing: (scope: string, name: string, side: number, still: boolean) => { panels: Drawing[]; hold?: number } | undefined;
  letterFrames: number[];
}

// 对照原图和出图程序以外，另锁本次两端交接的几何字节。不能通过同时改生成器与产物静默放行。
const geometry: Record<string, string> = {
  recovery: "218683888a2312e9f97ee7f3124fed4b1469dadfa56ae4684139b1c83aa0578b",
  cooldown: "a3cfd7951a6a7389b031ad825ab8c6e7debf9fa675438b879765c33254536da8",
  warmup: "83d38aeebb91bd613cf5b7f82b26d424dfd3a17921e282fdfd1152f66194e799",
  preview: "b5b430020b93db6d75c244b6f6026834340badb22b157968cef376deee125f91",
  standing: "1e90b2b35e8cb6d9702cf0a91478cd297ecd6fe0de7c5c268d71ff7d3c4d6ccd",
};

// 先从实收原表反推位置。只核图包能做什么，宿主何时准入、是否实际呈现另验。
export function guideExpectations(src: Source) {
  const spec = src.rules.readiness!.byProduct[pilot];
  const routes = new Map<string, Route>();
  const omitted = new Map<string, string>();
  const original = new Set(spec.stretches!.rest.steps.map(s => s.name));
  const add = (scope: string, name: string, sided = false) => {
    const key = scope + "/" + name;
    if (textOnly.includes(name) || pendingGuides.includes(name)) {
      omitted.set(key, pendingGuides.includes(name) ? "缺图待核" : "按原卡仅文字");
      return;
    }
    const panels = name === "猫牛式和婴儿式" ? ["猫牛式", "婴儿式"] :
      name === "手腕" ? ["先让指尖朝前", "适应了：指尖朝向膝盖"] : [name];
    const pack = scope === "rest" || (scope === "cooldown" && original.has(name)) ||
      (scope === "warmup" && name === "猫牛式") ? "recovery" : scope;
    const hold = ["rest", "cooldown"].includes(scope) && ["背阔肌", "婴儿式"].includes(name);
    const entry = { scope, name, pack, panels, sided, ...(hold ? { hold: 0 } : {}) };
    if (routes.has(key) && !isDeepStrictEqual(routes.get(key), entry)) throw Error(key + " 侧别或用途冲突");
    routes.set(key, entry);
  };
  for (const [day, seq] of Object.entries(spec.stretches!)) {
    for (const step of seq.steps) add(day === "rest" ? "rest" : "cooldown", step.name, !!step.perSide);
  }
  for (const seq of Object.values(spec.warmups!)) {
    for (const step of seq.steps) add("warmup", step.name, !!step.perSide);
    for (const name of ["侧向摆腿", "空手肩外旋"]) if (seq.notes.some(n => n.includes(name))) add("warmup", name);
  }
  for (const key of ["dead-bug", "shoulder-tap", "ytw"]) add("preview", key);
  for (const key of ["站姿弓步", "站姿猫牛式", "站姿穿针"]) {
    if (key === "站姿猫牛式" && !src.resolveImage("wu-standing-cat.svg"))
      omitted.set("standing/" + key, "缺图待核");
    else add("standing", key);
  }
  return { routes, omitted };
}

export function compareRoutes(routes: Map<string, Route>, actual: Route[]) {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const route of actual) {
    const key = route.scope + "/" + route.name;
    if (seen.has(key)) errors.push(key + " 重复映射");
    seen.add(key);
    if (!isDeepStrictEqual(routes.get(key), route))
      errors.push(key + " 应为 " + (JSON.stringify(routes.get(key)) ?? "无图") + " 实为 " + JSON.stringify(route));
  }
  for (const key of routes.keys()) if (!seen.has(key)) errors.push(key + " 缺图");
  return errors;
}

const resources = new URL("../apps/android/app/src/main/resources/", import.meta.url);
const file = (pack: string) => new URL(pack === "recovery" ? "recovery-figures.json" : "guide-figures-" + pack + ".json", resources);
export async function scanGuides(src: Source) {
  const { routes, omitted } = guideExpectations(src);
  const errors: string[] = [], pending: string[] = [];
  const packs = new Set([...routes.values()].map(r => r.pack));
  const evidence: Record<string, { hash: string; drawings: number; frames: number }> = {};
  const tests: { key: string; expected: boolean; resolved: boolean }[] = [];
  const byUse: Record<string, { required: number; matched: number; wrong: number; hidden: number; leaked: number; missing: number }> = {};
  const report = { errors, pending, evidence, tests, byUse, omitted: Object.fromEntries(omitted), routes: [...routes.values()] };
  for (const pack of [...packs, "index"]) if (!existsSync(file(pack))) pending.push(pack + " 离线资源未就绪");
  if (pending.length) return report;

  const python = spawnSync("python3", ["-B", "scripts/recovery-figures.py"], {
    cwd: new URL("../", import.meta.url), encoding: "utf8",
  });
  if (python.error) pending.push("未完成模板图与离线几何逐帧核对，请核实 python3 环境");
  else if (python.status !== 0) errors.push("模板图与离线几何核对失败 " + python.stderr.trim());
  errors.push(...compareRoutes(routes, JSON.parse(readFileSync(file("index"), "utf8"))));
  const web: Resolver = await import(new URL("../apps/web/src/pages/recovery-figure.ts", import.meta.url).href);
  if (!isDeepStrictEqual(web.letterFrames, [14, 44, 74])) errors.push("Y、T、W 三姿帧不符");
  const source = new Map<string, Drawing>();
  for (const pack of packs) {
    const data = readFileSync(file(pack));
    const drawings: Drawing[] = JSON.parse(data.toString("utf8"));
    for (const d of drawings) {
      const k = pack + "/" + d.name;
      if (!Array.isArray(d.views) || d.views.length !== 2 || !Number.isSafeInteger(d.frames) || d.frames < 2 ||
          source.has(k) || ![...routes.values()].some(r => r.pack === pack && r.panels.includes(d.name) && r.sided === d.sided))
        errors.push(k + " 视角、帧数、唯一性或侧别不符");
      source.set(k, d);
    }
    evidence[pack] = { hash: sha(data), drawings: drawings.length, frames: drawings.reduce((n, d) => n + d.frames, 0) };
    if (evidence[pack].hash !== geometry[pack]) errors.push(pack + " 几何字节变化，须重新核图 " + evidence[pack].hash);
  }

  // 交叉查错分区、错误侧、重复和越权静帧。替代背阔肌使用原预览，不能把手腕或收尾切图理解为侧别。
  const names = new Set([...routes.values()].map(r => r.name).concat(textOnly, pendingGuides, "未登记"));
  for (const scope of ["rest", "cooldown", "warmup", "preview", "standing", "未知"]) {
    for (const name of names) {
      const route = routes.get(scope + "/" + name);
      for (const side of [-1, 0, 1, 2, 3]) for (const still of [false, true]) {
        const expected = !!route && (side === 0 || (side === 1 && route.sided)) && (!still || route.hold === 0);
        const resolved = web.hasGuideFigure(scope, name, side, still);
        const art = web.guideDrawing(scope, name, side, still);
        const key = [scope, name, side, still ? "静帧" : "预览"].join("/");
        if (route || omitted.has(scope + "/" + name)) tests.push({ key, expected, resolved });
        const use = scope + (still ? "/静帧" : "/预览");
        const stat = byUse[use] ??= { required: 0, matched: 0, wrong: 0, hidden: 0, leaked: 0, missing: 0 };
        if (expected) stat.required++;
        else stat.hidden++;
        if (expected !== resolved || expected !== !!art) {
          if (expected) stat.missing++;
          else stat.leaked++;
          errors.push(key + (expected ? " 应有图却缺失" : " 应隐藏却出图"));
        } else if (art && route && (art.hold !== route.hold ||
            !isDeepStrictEqual(art.panels, route.panels.map(p => source.get(route.pack + "/" + p))))) {
          stat.wrong++;
          errors.push(key + " 解析到错误的图、静帧或分栏顺序");
        } else if (expected) stat.matched++;
      }
    }
  }
  return report;
}
