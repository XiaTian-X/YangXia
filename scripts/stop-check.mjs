// Claude Code 每轮结束时的检查（.claude/settings.json 的 Stop hook）。只用 Node 自带功能。
// - 模板仓库的 content/、figures/、tools/ 有未提交改动 → 跑 python3 tpl.py all
// - 主仓源码、工具或构建配置有改动 → npm test（含文档检查）；只改文档 → npm run check:docs
// - profiles/ 下的档案目录有新改动（比上次检查通过的时间新）→ 跑 npm run profile -- check。
//   profiles/ 被 .gitignore 排除，git status 看不到，所以按文件修改时间判断；检查都通过才更新 profiles/.stop-check。
// 有错就把错误交回给 agent 先修；同一轮已经因为检查失败被拦过一次（stop_hook_active）就不再拦，避免死循环。
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, templatesDir } from "./templates-path.mjs";

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {
  /* 没有输入也照常检查 */
}
if (input.stop_hook_active) process.exit(0);

const failures = [];
function changed(cwd, paths) {
  const r = spawnSync("git", ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal", "--", ...paths],
    { cwd, encoding: "utf8" });
  if (r.status !== 0) {
    failures.push(`无法核对${cwd === REPO_ROOT ? "主仓" : "模板仓"}改动，请检查 Git 工作区。`);
    return null;
  }
  return r.stdout.trim().length > 0;
}

function check(cwd, cmd, args) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (r.status !== 0) {
    const tail = [r.stdout, r.stderr, r.error?.code].filter(Boolean).join("\n").trim().split("\n").slice(-25);
    failures.push(`${[cmd, ...args].join(" ")} 未通过\n${tail.join("\n")}`);
  }
}

const tpl = templatesDir();
if (tpl && changed(tpl, ["content", "figures", "tools"])) {
  check(tpl, "python3", ["tpl.py", "all"]);
}
const sources = ["packages", "apps", "contracts", "scripts", ".claude/hooks", ".githooks",
  "package.json", "package-lock.json", "vitest.config.ts", ".claude/settings.json"];
const sourceChanges = changed(REPO_ROOT, sources);
if (sourceChanges) {
  check(REPO_ROOT, "npm", ["test"]);
} else if (sourceChanges === false && changed(REPO_ROOT, ["README.md", "AGENTS.md", "CHANGELOG.md", "docs", ".claude/skills"])) {
  check(REPO_ROOT, "npm", ["run", "check:docs"]);
}

const profiles = join(REPO_ROOT, "profiles");
const stamp = join(profiles, ".stop-check");
function localStat(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error("档案检查不跟随符号链接");
  return stat;
}
const newest = (dir) => readdirSync(dir).reduce((t, f) => {
  const p = join(dir, f);
  const s = localStat(p);
  return Math.max(t, s.isDirectory() ? newest(p) : s.mtimeMs);
}, 0);
function checkProfiles() {
  if (!localStat(profiles)) return;
  const since = localStat(stamp)?.mtimeMs ?? 0;
  const dirs = readdirSync(profiles)
    .map((d) => join(profiles, d))
    .filter((d) => localStat(d).isDirectory() && localStat(join(d, "档案.json")) && newest(d) > since);
  let passed = true;
  for (const d of dirs) {
    const r = spawnSync(process.execPath, ["packages/course-core/src/cli.ts", "profile", "check", d],
      { cwd: REPO_ROOT, stdio: "ignore" });
    if (r.status !== 0) passed = false;
  }
  if (!passed) throw new Error("档案检查未通过");
  writeFileSync(stamp, `${new Date().toISOString()}\n`);
}
// Stop 的回复会进入对话。命令输出和文件系统异常都可能包含档案代号和个人信息。
try {
  if (tpl) checkProfiles();
} catch {
  failures.push("档案检查未通过，请本人在本机核对目录和链接，运行 npm run profile -- check profiles/<代号> 查看。");
}

if (failures.length) {
  process.stdout.write(JSON.stringify({ decision: "block", reason: `${failures.join("\n\n")}\n\n先修好再结束这一轮。` }));
}
process.exit(0);
