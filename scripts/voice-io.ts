// 所有读写都限本地。拒绝链接、重名键和半写文件；只在空的新目录里交付。
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export function requireVoice(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
export const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
export const pretty = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");

export function readJson(bytes: Uint8Array): unknown {
  const text = new TextDecoder("utf8", { fatal: true }).decode(bytes);
  const value: unknown = JSON.parse(text);
  // 语法以 JSON.parse 为准。再扫描已验证的字符串与对象边界，避免同一键的不同转义覆盖前值。
  const scopes: Set<string>[] = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    const [part] = token;
    if (part === "{") scopes.push(new Set());
    else if (part === "}") scopes.pop();
    else if (part.endsWith(":")) {
      const key: string = JSON.parse(part.slice(0, -1));
      const scope = scopes.at(-1)!;
      requireVoice(!scope.has(key), "清单中存在重复键，请重新导出。");
      scope.add(key);
    }
  }
  return value;
}

export function safePath(dir: string, file: string): string {
  const parts = file.split("/");
  requireVoice(parts.length <= 8 && parts.every(s => /^[a-zA-Z0-9_\u4e00-\u9fff-][a-zA-Z0-9_\u4e00-\u9fff. -]{0,119}$/.test(s)),
    "清单文件必须是目录内的相对路径，不能跨目录或使用链接。");
  let path = resolve(dir);
  for (const name of parts) {
    requireVoice(lstatSync(path).isDirectory(), "请提供普通目录，不要用链接。");
    path = join(path, name);
  }
  return path;
}

export function readLocal(path: string, limit = 1024 * 1024): Buffer {
  const st = lstatSync(path);
  requireVoice(st.isFile() && st.nlink === 1 && st.size > 0 && st.size <= limit, "仅接收大小合适的非空普通文件，不能是链接。");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd);
    requireVoice(before.dev === st.dev && before.ino === st.ino && before.size === st.size, "文件已更换，请重试。");
    const buf = readFileSync(fd);
    const after = fstatSync(fd);
    requireVoice(buf.length === st.size && before.ctimeMs === after.ctimeMs, "读取期间文件已改变，请重新交件。");
    return buf;
  } finally {
    closeSync(fd);
  }
}

export function checkVoiceOutput(path: string) {
  const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
  const dir = resolve(path);
  const canonical = (name: string): string => lstatSync(name, { throwIfNoEntry: false })
    ? realpathSync(name) : join(canonical(dirname(name)), basename(name));
  const out = canonical(dir);
  if (out === root || out.startsWith(root + sep)) {
    requireVoice(out.startsWith(join(root, "local/voices/work") + sep),
      "请在项目外的新目录或 local/voices/work 下交付，不得写入源码、原件或正式资产。");
  }
}

export function saveNewDirectory(path: string, files: ReadonlyMap<string, Buffer>, validate?: (dir: string) => void) {
  const dest = resolve(path);
  checkVoiceOutput(dest);
  const existing = lstatSync(dest, { throwIfNoEntry: false });
  const names = existing ? readdirSafe(dest) : [];
  if (names.length) {
    requireVoice(names.length === files.size && names.every(name => {
      const expected = files.get(name);
      const file = safePath(dest, name);
      return expected && lstatSync(file).size === expected.length && readLocal(file, expected.length).equals(expected);
    }), "目标已有其他内容，请另选新目录。");
    return;
  }
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = mkdtempSync(join(dirname(dest), ".voice-"));
  try {
    for (const [name, bytes] of files) {
      const target = join(tmp, name);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, bytes, { flag: "wx", mode: 0o600 });
    }
    validate?.(tmp);
    renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function readdirSafe(dir: string): string[] {
  requireVoice(lstatSync(dir).isDirectory(), "候选目录不能是链接。");
  const names: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && ["review", "android"].includes(e.name)) {
      const inner = readdirSync(join(dir, e.name), { withFileTypes: true });
      requireVoice(inner.length && inner.every(f => f.isFile()), "候选子目录应只含文件。");
      for (const f of inner) names.push(e.name + "/" + f.name);
    } else {
      requireVoice(e.isFile(), "候选目录含异常文件或目录。");
      names.push(e.name);
    }
  }
  return names;
}
