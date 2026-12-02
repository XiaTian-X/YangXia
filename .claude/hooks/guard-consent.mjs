// Claude Code PreToolUse hook：不让 agent 替人做"有记录的确认"（安全与适配 S1 细化方案 3.6、决定 17）。只用 Node 自带功能。
//
// 拦：
//   - 命令里运行确认命令（npm run profile -- consent …、cli.ts profile consent …），中间夹着选项、续行、引号、反斜杠的也拦，
//     包在 script、expect、sh -c、python、spawnSync 数组、命令替换、喂给 bash 的 heredoc 里的也拦；
//   - 命令里写、改 确认.json（重定向的目标是它、不是只读的命令提到它）；
//   - 用 node -e 这类现写的代码碰确认模块；
//   - Write、Edit、MultiEdit、NotebookEdit 写到 确认.json。
// 不拦：提交说明、git 和 gh 的文字、搜索源码里提到这几个字；跑测试；读确认文件。
// 这是约定加钩子，做不到强制（比如先写一个脚本文件再运行、用变量拼字）；规矩写在 AGENTS.md：
// 确认只能本人或监护人自己在自己开的终端里做。
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const RUN_REASON = "确认命令要本人（或监护人）在自己开的终端里运行，agent 不能代跑";
const FILE_REASON = "确认.json 只能由本人运行确认命令写，agent 不能写、不能改（要看缺什么，跑 npm run profile -- check）";

// 规整以后找："profile" 后面、同一条命令里有 "consent" 这个词
const RUN = /\bprofile\s[^;&|\n]*?\bconsent(?=\s|$)/;
// 文件名；通配（确*.json、确认.*）也算；不分大小写
const FILE = /确认\.json|确[^\s/]*[*?[][^\s/]*(?:json|\*)|确认\.[*?]/i;
const MODULE = /appendConsent|consent-file/;
const GIT_TEXT = new Set(["commit", "add", "log", "show", "diff", "grep", "status", "restore", "blame", "merge", "tag", "stash"]);
const SEARCH = new Set(["grep", "egrep", "fgrep", "rg", "ag"]);
const READ_ONLY = new Set([...SEARCH, "cat", "head", "tail", "less", "more", "wc", "ls", "stat", "file", "jq", "diff", "shasum", "md5", "echo", "printf"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "source", ".", "eval"]);
const RUNNERS = new Set(["node", "tsx", "npx", "bun", "deno"]);
const OTHER_INTERPRETERS = /^(python[\d.]*|perl|ruby|osascript|expect|script|ssh|xargs)$/;
const PREFIX = new Set(["env", "command", "sudo", "time", "nohup", "exec", "then", "do", "else", "!"]);

const isInterpreter = (w) => SHELLS.has(w) || RUNNERS.has(w) || OTHER_INTERPRETERS.test(w);
const base = (w) => w.split("/").pop();

/** 去掉引号和反斜杠，逗号、方括号当空格：['profile','consent'] 还原成词。 */
const normalize = (s) => s.replace(/["'\\]/g, "").replace(/[,[\]{}()]/g, " ");

/**
 * 粗切一条 shell 命令：一段一段（; & | 换行 子 shell 分开），每段有词、重定向目标、heredoc 正文、命令替换的内容、前面是不是管道。
 * 单引号里什么都不展开；双引号里的 $( ) 和反引号照样会执行，所以单独拿出来查。
 */
function parse(cmd) {
  const segs = [];
  const fresh = (piped) => ({ words: [], targets: [], heredocs: [], subs: [], piped });
  let seg = fresh(false);
  let cur = "";
  let has = false;
  let redirect = false;
  const pending = []; // 还没读到正文的 heredoc
  const push = () => {
    if (has) {
      if (redirect) seg.targets.push(cur);
      else seg.words.push(cur);
      redirect = false;
    }
    cur = "";
    has = false;
  };
  const end = (piped) => {
    push();
    redirect = false;
    if (seg.words.length || seg.targets.length || seg.subs.length || seg.heredocs.length) segs.push(seg);
    seg = fresh(piped);
  };
  /** 从 i（$( 或反引号后面）读到配对的结尾，返回 [内容, 结尾之后的位置]。 */
  const substitution = (i, close) => {
    let depth = 1;
    let q = null;
    const start = i;
    for (; i < cmd.length; i++) {
      const c = cmd[i];
      if (c === "\\") i++;
      else if (q) { if (c === q) q = null; }
      else if (c === "'" || (c === '"' && close === ")")) q = c;
      else if (close === ")" && c === "(") depth++;
      else if (c === close && --depth === 0) return [cmd.slice(start, i), i + 1];
    }
    return [cmd.slice(start), cmd.length];
  };
  let q = null;
  for (let i = 0; i < cmd.length; ) {
    const c = cmd[i];
    if (q === "'") {
      if (c === "'") q = null;
      else cur += c;
      i++;
    } else if (c === "$" && cmd[i + 1] === "(") {
      const [inner, next] = substitution(i + 2, ")");
      seg.subs.push(inner);
      has = true;
      i = next;
    } else if (c === "`") {
      const [inner, next] = substitution(i + 1, "`");
      seg.subs.push(inner);
      has = true;
      i = next;
    } else if (c === "\\" && i + 1 < cmd.length) {
      if (cmd[i + 1] !== "\n") { cur += cmd[i + 1]; has = true; }
      i += 2;
    } else if (q === '"') {
      if (c === '"') q = null;
      else cur += c;
      i++;
    } else if (c === "'" || c === '"') {
      q = c;
      has = true;
      i++;
    } else if (c === "<" && cmd.startsWith("<<<", i)) {
      push(); // here-string：后面的词照普通词查
      i += 3;
    } else if (c === "<" && cmd[i + 1] === "<") {
      push();
      const m = /^<<-?\s*(["']?)([^\s"';|&<>()]+)\1/.exec(cmd.slice(i));
      if (m) { pending.push({ seg, word: m[2] }); i += m[0].length; } else i += 2;
    } else if (c === ">") {
      // 2> 这类前面的数字是文件描述符，不是词
      if (/^\d$/.test(cur)) { cur = ""; has = false; }
      push();
      i++;
      while (cmd[i] === ">" || cmd[i] === "|") i++;
      if (cmd[i] === "&" && /[\d-]/.test(cmd[i + 1] ?? "")) i += 2; // 2>&1
      else { if (cmd[i] === "&") i++; redirect = true; }
    } else if (c === "\n") {
      end(false);
      i++;
      while (pending.length) {
        const h = pending.shift();
        const lines = cmd.slice(i).split("\n");
        const stop = lines.findIndex((l) => l.trim() === h.word);
        const body = lines.slice(0, stop < 0 ? lines.length : stop).join("\n");
        h.seg.heredocs.push(body);
        i += lines.slice(0, stop < 0 ? lines.length : stop + 1).join("\n").length + 1;
      }
    } else if (c === "&" && cmd[i + 1] === ">") {
      i++; // &> 重定向，交给 > 处理
    } else if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")") {
      const piped = c === "|" && cmd[i + 1] !== "|";
      end(piped);
      i += c !== ";" && c !== "(" && c !== ")" && cmd[i + 1] === c ? 2 : 1;
    } else if (/\s/.test(c)) {
      push();
      i++;
    } else {
      cur += c;
      has = true;
      i++;
    }
  }
  end(false);
  for (const h of pending) h.seg.heredocs.push("");
  return segs;
}

/** 跳过 VAR=值、env、sudo 这类前缀，剩下的词。 */
function command(words) {
  let i = 0;
  while (i < words.length && (PREFIX.has(words[i]) || /^[A-Za-z_]\w*=/.test(words[i]))) i++;
  return words.slice(i);
}

/** git 的子命令（跳过 -C 目录、-c 配置）。 */
function gitSub(words) {
  for (let i = 1; i < words.length; i++) {
    if (words[i] === "-C" || words[i] === "-c") i++;
    else if (!words[i].startsWith("-")) return words[i];
  }
  return null;
}

/** 一条命令要不要拦；不拦返回 null。 */
export function checkCommand(cmd, depth = 0) {
  if (typeof cmd !== "string") return null;
  if (depth > 4) return RUN_REASON; // 套得太深，看不清的不放
  const segs = parse(cmd);
  const firsts = segs.map((s) => base(command(s.words)[0] ?? ""));
  const anyShell = firsts.some((f) => SHELLS.has(f));
  for (let k = 0; k < segs.length; k++) {
    const { words: all, targets, heredocs, subs } = segs[k];
    const words = command(all);
    const first = firsts[k];
    // 同一条管道
    let lo = k;
    while (segs[lo].piped && lo > 0) lo--;
    let hi = k;
    while (segs[hi + 1]?.piped) hi++;
    const pipeInterp = firsts.slice(lo, hi + 1).some((f, n) => lo + n !== k && isInterpreter(f));

    for (const s of subs) {
      const r = checkCommand(s, depth + 1);
      if (r) return r;
    }
    if (targets.some((x) => FILE.test(x.normalize("NFC")))) return FILE_REASON;

    const test = words.some((w, n) => n < 3 && base(w) === "vitest") || (first === "npm" && /^(test|t)$/.test(words[1] ?? ""));
    const git = first === "git" && GIT_TEXT.has(gitSub(words) ?? "");
    const search = SEARCH.has(first) || first === "echo" || first === "printf";
    const textOnly = git || first === "gh" || test || (search && !pipeInterp);
    const line = words.join(" ");
    const code = OTHER_INTERPRETERS.test(first) || RUNNERS.has(first) ? normalize(line).replace(/\n/g, " ") : normalize(line);
    if (!textOnly && RUN.test(code)) return RUN_REASON;
    if (first === "xargs" && k > 0 && RUN.test(normalize(`${line} ${segs[k - 1].words.join(" ")}`))) return RUN_REASON;

    // heredoc：喂给解释器、或者这条命令里后面还要跑 shell 的当代码查，其余（cat、git commit -F -）当文字
    for (const h of heredocs) {
      if (!(isInterpreter(first) || pipeInterp || (anyShell && !git))) continue;
      const r = SHELLS.has(first) || anyShell ? checkCommand(h, depth + 1) : RUN.test(normalize(h).replace(/\n/g, " ")) ? RUN_REASON : null;
      if (r) return r;
      if (MODULE.test(h)) return RUN_REASON;
    }
    if (RUNNERS.has(first) && words.some((w) => /^-[a-z]*[ep][a-z]*$/.test(w) || w === "-" || /^--(eval|print)/.test(w)) && MODULE.test(line)) return RUN_REASON;

    const readOnly =
      (git && !words.some((w) => /^--output/.test(w) || w === "-o")) || first === "gh" || test ||
      (READ_ONLY.has(first) && !pipeInterp) ||
      (first === "sed" && !words.some((w) => /^-[a-zA-Z]*i/.test(w) || w === "--in-place")) ||
      (first === "find" && !words.some((w) => /^-(delete|exec|execdir|ok|okdir|fprint)/.test(w)));
    if (!readOnly && FILE.test(line.normalize("NFC"))) return FILE_REASON;
  }
  return null;
}

/** 写文件的工具要不要拦。 */
export function checkWrite(path) {
  if (typeof path !== "string") return null;
  return /(^|[\\/])确认\.json$/i.test(path.normalize("NFC")) ? FILE_REASON : null;
}

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const COMMAND_TOOLS = new Set(["Bash", "mcp__terminal__run_in_terminal"]);

/** 照 PreToolUse 的输入判断。命令类工具只看 command（不看说明文字）。 */
export function check(input) {
  const tool = input?.tool_name;
  const args = input?.tool_input ?? {};
  if (WRITE_TOOLS.has(tool)) return checkWrite(args.file_path ?? args.notebook_path);
  if (COMMAND_TOOLS.has(tool)) return checkCommand(args.command);
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = {};
  try {
    input = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    process.exit(0);
  }
  const reason = check(input);
  if (reason) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `${reason}。有记录的确认只能本人或监护人自己做（AGENTS.md、docs/安全与适配 S1 细化方案 3.6）：请使用者自己在终端里运行 npm run profile -- consent <档案目录> <风险告知|健康信息> --by 本人|监护人。`,
      },
    }));
  }
  process.exit(0);
}
