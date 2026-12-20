import { checkDeclaration, DECLARATION } from "@yangxia/course-core";

export interface DocumentDraft {
  content: string;
  hasBody: boolean;
  error?: string;
}

// 仅由声明分句构成的行可能漏了中间一句或末句。带有其他文字的普通句子原样保留。
const clauses = DECLARATION.replace(/^> /, "").replace(/。$/, "").split("，");
function malformedDeclaration(line: string): boolean {
  const parts = line.replace(/^[>\s]+/, "").split(/[，,。.、…]/).map(s => s.trim()).filter(Boolean);
  return parts.some(s => clauses.includes(s)) &&
    parts.every((s, i) => clauses.includes(s) || (i === parts.length - 1 && clauses.some(c => c.startsWith(s))));
}

/** 两个写入接口均返回业务记录编号及本次档案更新后的版本。预览不含这些字段。 */
export function savedDocument(value: unknown, expectedVersion: number): value is {ok: true; id: string; version: number} {
  if (!value || typeof value !== "object") return false;
  const saved = value as Record<string, unknown>;
  return saved.ok === true && typeof saved.id === "string" && !!saved.id.trim() && saved.version === expectedVersion + 1;
}

/** 只用于新稿。历史资料、更正和命令生成的计划单均保留原文。 */
export function newDocumentDraft(input: string): DocumentDraft {
  const lines = input.split(/\r?\n/);
  let title = "";
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (!title && /^#{1,6}[ \t]/.test(line)) {
      title = line;
      continue;
    }
    if (!checkDeclaration("新稿", line).length) continue;
    if (malformedDeclaration(line)) {
      return { content: "", hasBody: false, error: `第 ${i + 1} 行的声明不完整或引用符重复。请核对这一行，可删去声明后由系统添加。` };
    }
    break;
  }
  const body = lines.slice(i).join("\n");
  return { content: [DECLARATION, title, body].filter(Boolean).join("\n\n"), hasBody: !!body };
}
