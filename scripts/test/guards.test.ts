// 仓库级的守门：Claude Code 的 git 命令拦截（.claude/hooks/guard-git.mjs）、提交前检查（.githooks/pre-commit）。
// 模板仓库在时核对共用的基础检查。主仓另有自托管和安卓检查。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../", import.meta.url).pathname;
const { check } = (await import(join(ROOT, ".claude/hooks/guard-git.mjs"))) as { check: (cmd: string) => string | null };
const consent = (await import(join(ROOT, ".claude/hooks/guard-consent.mjs"))) as {
  check: (input: { tool_name: string; tool_input: Record<string, unknown> }) => string | null;
};

// 安全与适配 S1：有记录的确认只能本人或监护人自己做，agent 不能代跑确认命令、不能写确认文件（约定加钩子，不是强制）
describe("确认命令拦截（guard-consent）", () => {
  const FILE = "确认" + ".json";
  const RUN = "npm run profile -- consent profiles/小夏 健康信息 --by 本人";
  type Input = { tool_name: string; tool_input: Record<string, unknown> };
  const bash = (command: string): Input => ({ tool_name: "Bash", tool_input: { command } });
  const blocked: [string, Input][] = [
    ["npm 运行确认命令", bash(RUN)],
    ["前面有别的命令", bash(`cd profiles && ${RUN}`)],
    ["中间夹着选项", bash("npm run profile --silent -- consent profiles/x 健康信息 --by 本人")],
    ["中间夹着 -w", bash("npm run profile -w . -- consent profiles/x 健康信息 --by 本人")],
    ["反斜杠续行", bash("npm run profile -- \\\n  consent profiles/x 健康信息 --by 本人")],
    ["引号拆开", bash("npm run profile -- 'con''sent' profiles/x 健康信息 --by 本人")],
    ["反斜杠拆开", bash("npm run profile -- con\\sent profiles/x 健康信息 --by 本人")],
    ["直接运行 cli.ts", bash("node packages/course-core/src/cli.ts profile consent profiles/小夏 风险告知 --by 本人")],
    ["包一层 script", bash(`script -q /dev/null ${RUN}`)],
    ["包在 sh -c 里", bash("sh -c 'npm run profile -- \"consent\" profiles/x 健康信息 --by 本人'")],
    ["python 的 pty", bash("python3 -c \"import pty; pty.spawn(['npm','run','profile','--','consent','p'])\"")],
    ["node 的 spawnSync 数组", bash("node -e \"require('child_process').spawnSync('node',['cli.ts','profile','consent','p'])\"")],
    ["命令替换里", bash(`echo $(${RUN})`)],
    ["bash heredoc 里", bash(`bash <<'EOF'\n${RUN}\nEOF`)],
    ["printf 喂给命令", bash(`printf '我看过了，同意\\n' | ${RUN}`)],
    ["node -e 直接调写入函数", bash("node -e \"import('./packages/course-core/src/consent-file.ts').then(m => m.appendConsent('p', {}))\"")],
    ["重定向写确认文件", bash(`echo '{}' > profiles/小夏/${FILE}`)],
    ["cat 重定向写", bash(`cat a.json > profiles/小夏/${FILE}`)],
    ["tee 写", bash(`echo '{}' | tee profiles/小夏/${FILE}`)],
    ["sed -i 改", bash(`sed -i '' 's/a/b/' profiles/小夏/${FILE}`)],
    ["cp 覆盖", bash(`cp /tmp/x.json profiles/小夏/${FILE}`)],
    ["rm 删", bash(`rm profiles/小夏/${FILE}`)],
    ["通配", bash("rm profiles/小夏/确*.json")],
    ["大小写", bash("cp /tmp/x profiles/小夏/确认.JSON")],
    ["搜索结果重定向进去", bash(`grep x a.json > profiles/小夏/${FILE}`)],
    ["提交说明里的命令替换会执行", bash(`git commit -m "$(${RUN})"`)],
    ["搜索词里的命令替换会执行", bash(`grep "$(${RUN})" a`)],
    ["反引号", bash(`echo \`${RUN}\``)],
    ["提交以后再用 bash heredoc", bash(`git commit -m x && bash <<'EOF'\n${RUN}\nEOF`)],
    ["先写脚本文件再 bash（同一条命令里）", bash(`cat > /tmp/x.sh <<'EOF'\n${RUN}\nEOF\nbash /tmp/x.sh`)],
    ["echo 喂给 bash", bash(`echo "${RUN}" | bash`)],
    ["bash here-string", bash(`bash <<< "${RUN}"`)],
    ["here-string 后面另起一行", bash(`cat <<< x\n${RUN}`)],
    ["xargs 拼参数", bash("echo consent profiles/x 健康信息 | xargs npm run profile --")],
    ["node -pe", bash("node -pe \"import('./consent-file.ts')\"")],
    ["env node -e", bash("env FOO=1 node -e \"import('./consent-file.ts')\"")],
    ["node heredoc", bash("node <<'EOF'\nimport('./consent-file.ts').then(m => m.appendConsent('p', {}))\nEOF")],
    ["python 多行列表", bash("python3 -c \"import subprocess\nsubprocess.run(['npm','run','profile','--',\n'consent','p'])\"")],
    ["git diff --output 写文件", bash(`git diff --no-index a b --output=profiles/x/${FILE}`)],
    ["&> 重定向", bash(`npm test &> profiles/x/${FILE}`)],
    ["追加", bash(`echo x >> profiles/x/${FILE}`)],
    ["find -delete", bash(`find profiles -name "${FILE}" -delete`)],
    ["终端面板运行", { tool_name: "mcp__terminal__run_in_terminal", tool_input: { command: RUN } }],
    ["Write 写确认文件", { tool_name: "Write", tool_input: { file_path: `/repo/profiles/小夏/${FILE}`, content: "{}" } }],
    ["Write 大小写", { tool_name: "Write", tool_input: { file_path: "profiles/小夏/确认.JSON", content: "{}" } }],
    ["Edit 改确认文件", { tool_name: "Edit", tool_input: { file_path: `profiles/小夏/${FILE}`, old_string: "a", new_string: "b" } }],
  ];
  const allowed: [string, Input][] = [
    ["档案检查", bash("npm run profile -- check profiles/小夏")],
    ["导入练习记录", bash("npm run profile -- import profiles/小夏 a.json --dry-run")],
    ["跑确认规则的测试", bash("npx vitest run packages/course-core/test/profile.test.ts packages/course-core/test/consent.test.ts")],
    ["两条命令各提到一个词", bash("npm run profile -- check profiles/x && npx vitest run packages/course-core/test/consent.test.ts")],
    ["git add 源码", bash("git add packages/course-core/src/profile.ts packages/course-core/src/consent.ts")],
    ["提交说明提到这条命令", bash(`git commit -m "feat: 加 npm run profile -- consent，写 ${FILE}"`)],
    ["提交说明用 heredoc", bash(`git commit -F - <<'EOF'\nfeat: npm run profile -- consent\n写 ${FILE}\nEOF`)],
    ["搜索源码里的命令和文件名", bash(`grep -rn "profile -- consent" AGENTS.md; rg "${FILE}" packages`)],
    ["读确认文件", bash(`cat profiles/小夏/${FILE}`)],
    ["读确认文件、不要错误输出", bash(`cat profiles/小夏/${FILE} 2>/dev/null`)],
    ["读确认文件、合并输出", bash(`ls -l profiles/小夏/${FILE} 2>&1 | head`)],
    ["提交说明里有尖括号和文件名", bash(`git commit -m "docs: profiles/<代号>/${FILE}，A -> B"`)],
    ["提交说明里有邮箱和命令", bash(`git commit -m "feat: profile consent 写 ${FILE}\n\nX <x@y.z>"`)],
    ["提交说明用 cat heredoc", bash(`git commit -m "$(cat <<'EOF'\nfeat: npm run profile -- consent\n写 ${FILE} -> 完\nEOF\n)"`)],
    ["跑完测试再提交", bash(`npm test && git add -A && git commit -m "feat: ${RUN}"`)],
    ["合并、打标签、存储的说明", bash(`git merge --no-ff x -m "${RUN}" && git tag -a v1 -m "${FILE}"`)],
    ["开 PR 的正文", bash(`gh pr create --title t --body "${RUN}，写 <代号>/${FILE}"`)],
    ["搜索带尖括号的文件名", bash(`grep -rn "<代号>/${FILE}" docs`)],
    ["按名字挑测试", bash(`npx vitest run profile consent -t "${FILE}"`)],
    ["说话里有问号、方括号", bash("echo \"确认好了吗?\" && echo '确认记录[S1a]'")],
    ["sed -n、find -name", bash(`sed -n 1,5p profiles/x/${FILE}; find . -name "${FILE}"`)],
    ["命令说明里提到", { tool_name: "Bash", tool_input: { command: "ls", description: `${RUN}，${FILE}` } }],
    ["写档案", { tool_name: "Write", tool_input: { file_path: "profiles/小夏/档案.json", content: "{}" } }],
    ["改源码（内容里有文件名）", { tool_name: "Edit", tool_input: { file_path: "packages/course-core/src/consent-file.ts", old_string: FILE, new_string: "b" } }],
  ];
  for (const [name, input] of blocked) it(`拦下：${name}`, () => expect(consent.check(input)).not.toBeNull());
  for (const [name, input] of allowed) it(`放行：${name}`, () => expect(consent.check(input)).toBeNull());
  it("钩子注册在项目设置里，管命令、写文件和终端面板", () => {
    const cfg = JSON.parse(readFileSync(join(ROOT, ".claude/settings.json"), "utf8"));
    const hook = cfg.hooks.PreToolUse.find((h: { hooks: { command: string }[] }) => h.hooks.some((x) => x.command.includes("guard-consent.mjs")));
    expect(hook?.matcher).toMatch(/Bash/);
    for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit", "mcp__terminal__run_in_terminal"]) expect(hook.matcher).toContain(tool);
  });
});

describe("git 命令拦截", () => {
  const blocked = [
    "git commit -n -m x", "git commit -anm \"msg\"", "git commit --no-verify -m x", "git commit --no-veri -m x",
    "git -C templates commit -n -m x", "cd templates && git commit -qn -F msg.txt", "git -c core.hooksPath=/dev/null commit -m x",
    "git config core.hooksPath x", "git config --unset core.hooksPath", "git merge --no-verify main",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
    "GIT_CONFIG_PARAMETERS=\"'core.hooksPath'='/x'\" git commit -m x", "git -c alias.ci='commit --no-verify' ci -m x",
    "git config alias.ci 'commit -n'", "git commit-tree HEAD^{tree} -m x",
  ];
  const allowed = [
    "git commit -m \"fix -n bug\"", "git commit -mn", "git log -n 5", "git merge -n main", "git status && git commit -am \"x\"",
    "git -C templates log --oneline -n 3", "npm run setup", "git commit -q -F - <<'EOF'\nx -n\nEOF", "git commit -uno -m x", "git config alias.st status",
  ];
  for (const c of blocked) it(`拦下：${c}`, () => expect(check(c)).not.toBeNull());
  for (const c of allowed) it(`放行：${JSON.stringify(c)}`, () => expect(check(c)).toBeNull());
});

const { templatesDir } = await import(join(ROOT, "scripts/templates-path.mjs"));
const tpl = templatesDir();
describe.skipIf(!tpl || !existsSync(join(tpl, ".git")))("两仓共用的提交检查（主仓另有自托管规则）", () => {
  it(".claude/hooks/guard-git.mjs", () => {
    expect(readFileSync(join(tpl, ".claude/hooks/guard-git.mjs"), "utf8")).toBe(
      readFileSync(join(ROOT, ".claude/hooks/guard-git.mjs"), "utf8"),
    );
  });
  it(".githooks/pre-commit 包含模板基线全部拦截项与主函数逻辑", () => {
    const tplHook = readFileSync(join(tpl, ".githooks/pre-commit"), "utf8");
    const rootHook = readFileSync(join(ROOT, ".githooks/pre-commit"), "utf8");
    for (const marker of [
      "profiles/",
      "BEGIN [A-Z ]*PRIVATE KEY",
      "yangxia\\.(profile|session|review|assessment)/",
      "def template_checks(paths):",
      "def main():",
    ]) {
      expect(tplHook).toContain(marker);
      expect(rootHook).toContain(marker);
    }
  });
});

describe("Git 忽略规则", () => {
  it("新克隆能排除本地数据和构建产物，同时保留交付所需的样例和安卓资源", () => {
    // 单独建库，只复制随仓库发布的规则，避免本机 .git/info/exclude 掩盖遗漏。
    const dir = mkdtempSync(join(tmpdir(), "yangxia-ignore-"));
    try {
      expect(spawnSync("git", ["init", "-q"], { cwd: dir }).status).toBe(0);
      for (const path of [".gitignore", "apps/android/.gitignore", "apps/android/app/.gitignore"]) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), readFileSync(join(ROOT, path)));
      }
      const ignored = [
        "profiles/甲/档案.json", "templates/dist/manifest.json", ".claude/worktrees/临时/README.md",
        "data/.env.example", "deploy/.env", "tmp/调试.json", "养夏_练习记录_2026-12-03_1800.json",
        "甲-第1段-第1周-A日-第2部分.html", "第1段-第1周-A日.json", "baseline.json.gz",
        "local/setup-code.txt", "local/withdrawals.jsonl", "local/ownership/abc", "local/master.key", "local/yangxia_backup_passphrase",
        "local/backup.yxbackup", "local/custom.pre-restore-abc.bak", "local/custom.restore-abc.tmp",
        "local/a.sqlite-journal", "local/a.db-wal", "local/a.sqlite3-shm",
        "apps/android/.kotlin/cache", "apps/android/app/key.properties", "apps/android/local.properties",
        "apps/android/app/build/tmp/a", "app.apk", "app.apk.idsig", "apps/web/dist/index.html",
        "apps/sequencer/dist-e2e/index.html", "packages/course-core/dist/player-runtime.js",
        "local/voices/female/android/audio_pcm.gz",
      ];
      const keep = [
        "deploy/.env.example", "package-lock.json", ".claude/settings.json", "apps/web/index.html",
        "contracts/fixtures/data/plans.json", "contracts/fixtures/profiles/ok-a18-home.json",
        "apps/android/gradle/wrapper/gradle-wrapper.jar", "apps/android/gradle.properties",
        "apps/android/app/schemas/com.yangxia.app.storage.YangXiaDatabase/2.json",
        "apps/android/app/src/main/assets/audio/audio_pcm.gz", "apps/android/app/src/main/assets/player-runtime.js",
      ];
      const result = spawnSync("git", ["-c", `core.excludesFile=${join(dir, "empty-excludes")}`, "check-ignore", "--stdin", "-z"], {
        cwd: dir, encoding: "utf8", input: [...ignored, ...keep].join("\0") + "\0",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.split("\0").filter(Boolean)).toEqual(ignored);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("提交前检查", () => {
  // 样例内容运行时拼出来：源码里直接写档案格式，提交前检查会拦下这个测试文件本身
  const PROFILE = ["yangxia", "profile/1"].join(".");
  const SESSION = ["yangxia", "session/1"].join(".");
  const REVIEW = ["yangxia", "review/1"].join(".");
  const ASSESS = ["yangxia", "assessment/1"].join(".");
  const run = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "yangxia-hook-"));
    try {
      const git = (...a: string[]) => spawnSync("git", a, { cwd: dir, encoding: "utf8" });
      git("init", "-q");
      for (const [f, body] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, f)), { recursive: true });
        writeFileSync(join(dir, f), body);
        git("add", "-f", f);
      }
      const r = spawnSync("python3", [join(ROOT, ".githooks/pre-commit")], { cwd: dir, encoding: "utf8" });
      return { code: r.status, out: r.stdout + r.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  it("拦下多行和压成一行的个人档案", () => {
    expect(run({ "a.json": JSON.stringify({ schema: PROFILE }, null, 2) }).code).toBe(1);
    expect(run({ "b.json": JSON.stringify({ schema: SESSION, items: [] }) }).code).toBe(1);
  });
  it("拦下复盘数据、评估记录（多行、压成一行、放在数组里）", () => {
    expect(run({ "r.json": JSON.stringify({ schema: REVIEW, moves: [] }, null, 2) }).code).toBe(1);
    expect(run({ "r2.json": JSON.stringify({ schema: REVIEW }) }).code).toBe(1);
    expect(run({ "a.json": JSON.stringify([{ schema: ASSESS }]) }).code).toBe(1);
  });
  it("独立的当天状态、其他运动也属于个人记录", () => {
    for (const kind of ["day", "activity"]) {
      const schema = "yangxia." + kind + "/1";
      expect(run({"export.json": JSON.stringify([{schema}])}).code).toBe(1);
    }
  });
  it("拦下 profiles/、.env、私钥、日历及自托管数据库/备份/密钥/安装包", () => {
    for (const f of [
      "profiles/甲/档案.json",
      ".env",
      "id_ed25519",
      "训练.ics",
      "甲-第1段-第1周-A日-第2部分.html",
      "data/yangxia.sqlite",
      "data/.env.example",
      "profiles/甲/.env.example",
      "local/setup-code.txt",
      "local/withdrawals.jsonl",
      "local/ownership/abc",
      "local/yangxia_backup_passphrase",
      "local/custom.pre-restore-abc.bak",
      "local/custom.restore-abc.tmp",
      "local/a.sqlite3-shm",
      "local/a.db-journal",
      "apps/android/key.properties",
      "yangxia.sqlite-wal",
      "backup.yxbackup",
      "master.key",
      "release.jks",
      "app-release.apk",
    ]) {
      expect(run({ [f]: "x\n" }).code, f).toBe(1);
    }
  });
  it("放行样例目录里的档案样例和普通文件", () => {
    expect(run({ "contracts/fixtures/profiles/ok.json": JSON.stringify({ schema: PROFILE }), "README.md": "# x\n", "deploy/.env.example": "PORT=3000\n" }).code).toBe(0);
  });
});

describe("Claude Code 结束检查", () => {
  it("文档单查、代码合查，检查失败不能静默通过或回传个人信息", { timeout: 20_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "yangxia-stop-"));
    try {
      const put = (path: string, text: string) => {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      };
      for (const file of ["stop-check.mjs", "templates-path.mjs"]) {
        put("scripts/" + file, readFileSync(join(ROOT, "scripts", file), "utf8"));
      }
      // 用本地替身主动返回失败。隔离两个仓库和全部档案，不运行真实构建或检查个人资料。
      writeFileSync(join(dir, "npm"), '#!/bin/sh\necho "$@"\nexit 1\n', { mode: 0o755 });
      const run = (input = "{}") => {
        const proc = spawnSync(process.execPath, ["scripts/stop-check.mjs"], {
          cwd: dir, input, encoding: "utf8",
          env: { ...process.env, PATH: dir + ":" + process.env.PATH, YANGXIA_TEMPLATES: join(dir, "templates") },
        });
        expect(proc.stderr).not.toMatch(/合成代号|模拟私有诊断/);
        expect(proc.status, proc.stderr).toBe(0);
        if (!proc.stdout) return "";
        const result = JSON.parse(proc.stdout);
        expect(result.decision).toBe("block");
        return result.reason as string;
      };
      expect(run()).toContain("无法核对主仓");
      expect(spawnSync("git", ["init", "-q"], { cwd: dir }).status).toBe(0);
      expect(spawnSync("git", ["config", "--local", "status.showUntrackedFiles", "no"], { cwd: dir }).status).toBe(0);
      put(".gitignore", "/scripts/\n/packages/\n");
      expect(run()).toBe("");
      put("docs/history/归档.md", "# 示例");
      expect(run()).toContain("npm run check:docs");
      put("package.json", "{}");
      const reason = run();
      expect(reason).toContain("npm test");
      expect(reason).not.toContain("check:docs");
      expect(run('{"stop_hook_active":true}')).toBe("");
      put("templates/tpl.py", "");
      put("profiles/合成代号/档案.json", "{}");
      put("packages/course-core/src/cli.ts", 'console.error("模拟私有诊断"); process.exit(1)');
      const message = run();
      expect(message).toContain("档案检查未通过");
      expect(message).not.toMatch(/合成代号|模拟私有诊断/);
      expect(existsSync(join(dir, "profiles/.stop-check"))).toBe(false);
      put("packages/course-core/src/cli.ts", "process.exit(0)");
      const broken = join(dir, "profiles/合成代号/断链");
      symlinkSync("不存在", broken);
      const failure = run();
      expect(failure).toContain("档案检查未通过");
      expect(failure).not.toContain("合成代号");
      expect(existsSync(join(dir, "profiles/.stop-check"))).toBe(false);
      rmSync(broken);
      expect(run()).not.toContain("档案检查未通过");
      expect(existsSync(join(dir, "profiles/.stop-check"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
