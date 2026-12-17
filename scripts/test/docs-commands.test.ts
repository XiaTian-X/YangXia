// 只认仓库内的文档入口和 npm 脚本，不执行示例命令，不访问外部链接。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../../apps/server/src/db/schema.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const pkg = (dir: string) => JSON.parse(read(join(dir, "package.json"))) as {
  name: string; scripts?: Record<string, string>; workspaces?: string[];
};
const root = pkg(".");
const scripts = new Map([["", root.scripts ?? {}]]);
for (const dir of root.workspaces ?? []) {
  const workspace = pkg(dir);
  scripts.set(workspace.name, workspace.scripts ?? {});
}

function markdown(dir: string) {
  return readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter(file => file.isFile() && file.name.endsWith(".md"))
    .map(file => relative(ROOT, join(file.parentPath, file.name)));
}
const files = ["README.md", "AGENTS.md", "CHANGELOG.md", ...markdown("docs"), ...markdown(".claude/skills")];
const docs = new Map(files.map(file => [file, read(file)]));

function missingCommands(source: string) {
  const missing: string[] = [];
  for (const m of source.matchAll(/\bnpm run ([\w:.-]+)(?: (?:-w |--workspace[ =])([@\w/.-]+))?/g)) {
    if (!Object.hasOwn(scripts.get(m[2] ?? "") ?? {}, m[1])) missing.push(m[0]);
  }
  return missing;
}

function withoutFences(text: string) {
  return text.replace(/^```[^\n]*\n[^]*?^```\s*$/gm, "");
}

// 覆盖本仓的 Markdown 标题和保留旧链接用的显式锚点。
function anchors(source: string) {
  source = withoutFences(source);
  const ids = new Set(Array.from(source.matchAll(/<a (?:id|name)="([^"]+)"/g), m => m[1]));
  for (const [, title] of source.matchAll(/^#{1,6} +(.+)$/gm)) {
    ids.add(title.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replaceAll(" ", "-"));
  }
  return ids;
}

const targets = new Map([...docs].map(([file, source]) => [file, anchors(source)]));

function missingLinks(file: string, text: string) {
  const missing: string[] = [];
  // 跳过代码示例。带空格的本地路径用 <...>，首页居中导航用 HTML。
  const prose = withoutFences(text).replace(/`[^`\n]*`/g, "");
  for (const m of prose.matchAll(/\]\((?:<([^>]+)>|([^\s)]+))\)|href="([^"]+)"/g)) {
    const url = m[1] ?? m[2] ?? m[3];
    if (/^[a-z]+:/i.test(url)) continue;
    const [path, fragment] = url.split("#").map(decodeURIComponent);
    const dest = path ? relative(ROOT, resolve(ROOT, dirname(file), path)) : file;
    if (dest.split(sep)[0] === ".." || /^(profiles|data|templates)([\\/]|$)/.test(dest) ||
        !existsSync(join(ROOT, dest)) || (fragment && !targets.get(dest)?.has(fragment))) {
      missing.push(url);
    }
  }
  return missing;
}

describe("开发入口与文档", () => {
  it("按根目录或指定工作区核对脚本，同一行有“不存在”也照查", () => {
    expect(missingCommands("不存在 npm run dev 和 npm run dev -w @yangxia/course-core")).toEqual([
      "npm run dev", "npm run dev -w @yangxia/course-core",
    ]);
    expect(missingCommands("npm run dev -w @yangxia/sequencer")).toEqual([]);
    expect([...docs].flatMap(([file, text]) => missingCommands(text).map(cmd => file + " " + cmd))).toEqual([]);
  });

  it("检查现行、归档文档与维护入口的相对链接、导航和锚点", () => {
    expect(anchors('# 正文\n```sh\n# 注释\n```\n<a id="旧名"></a>')).toEqual(new Set(["正文", "旧名"]));
    expect(missingLinks("README.md", '[失效](#no-such-anchor) <a href="missing.md">入口</a>')).toEqual([
      "#no-such-anchor", "missing.md",
    ]);
    expect([...docs].flatMap(([file, text]) => missingLinks(file, text).map(url => file + " " + url))).toEqual([]);
  });

  it("升级说明与服务端最后一项迁移一致", () => {
    const latest = String(MIGRATIONS.at(-1)!.version).padStart(3, "0");
    const guide = docs.get(join("docs", "双仓独立复审修复方案.md"));
    expect(guide?.match(/服务端顺序迁移至 (\d+)/)?.[1]).toBe(latest);
  });
});
