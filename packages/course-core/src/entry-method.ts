// 仅供已开放的成人入门表单。检查项按规则层原文定位，动作要领只取同一成品、同一动作和级别。
import type { AssessRules } from "./assess.ts";
import type { TemplateBundle } from "./engine.ts";
import type { ProductPlan } from "./plan.ts";

type Test = AssessRules["tests"][number];

export interface EntryMethod {
  product: string;
  section?: string;
  text: string;
  excerpt: boolean;
  how: { label: string; text: string }[];
  points?: string;
  errors?: string;
}

// 同章同一条清单可有多处引文。只读包含引文的完整条目，不带出相邻的体重、拍照等内容。
function checklist(source: string, section: string, quotes: string[]): string | null {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => line.replace(/^##\s+(?:〇、)?/, "") === section && line.startsWith("## "));
  if (start < 0) return null;
  const entries: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(line)) break;
    const item = /^- \[ \] (.+)$/.exec(line);
    if (item) entries.push(item[1]);
  }
  const selected = new Set<string>();
  for (const quote of quotes) {
    const matches = entries.filter((line) => line.replaceAll("**", "").includes(quote));
    if (matches.length !== 1) return null;
    selected.add(matches[0]);
  }
  return entries.filter((item) => selected.has(item)).join("\n\n");
}

function movement(plan: ProductPlan | undefined, id: "pushup-test" | "wallsit-test") {
  const how: EntryMethod["how"] = [];
  const wall = id === "wallsit-test";
  const cue = plan?.cues?.[wall ? "wall-sit" : "pushup"];
  if (!cue || cue.name !== (wall ? "靠墙静蹲" : "俯卧撑")) return { how };
  if (wall) how.push({ label: cue.name, text: cue.how });
  else for (const level of plan?.ladders.pushup ?? []) {
    if (level.exercise !== "pushup") continue;
    const exact = cue.levels?.find((c) => c.ladder === "pushup" && c.level === level.level && c.name === level.name);
    const text = exact?.how ?? (level.start ? cue.how : undefined);
    if (text) how.push({ label: `第 ${level.level} 级 · ${level.name}`, text });
  }
  return { how, points: cue.points, errors: cue.errors };
}

export function entryMethod(t: TemplateBundle, product: string, test: Test): EntryMethod | undefined {
  if (test.id !== "pushup-test" && test.id !== "wallsit-test") return;
  const quotes = test.quotes?.filter((q) => q.section && q.text) ?? [];
  const section = quotes[0]?.section;
  const sameSection = section && quotes.every((q) => q.section === section);
  const text = sameSection ? checklist(t.readProduct(product) ?? "", section, quotes.map((q) => q.text)) : null;
  return {
    product,
    section: sameSection ? section : undefined,
    text: text || quotes.map((q) => sameSection ? q.text : `《${q.section}》${q.text}`).join("\n\n"),
    excerpt: !text,
    ...movement(t.plans?.products[product], test.id),
  };
}
