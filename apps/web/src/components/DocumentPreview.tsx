import type { DocumentDraft } from "../lib/document-draft.ts";

/** 预览显示将要提交的 Markdown 原文，不解析草稿中的链接或图片。 */
export function DocumentPreview({ draft, requireBody = false }: { draft: DocumentDraft; requireBody?: boolean }) {
  if (draft.error) return <div class="banner danger" role="alert">{draft.error}</div>;
  if (requireBody && !draft.hasBody) return <div class="muted" role="status">请填写正文，标题和声明不计入正文。</div>;
  return <details>
    <summary style={{ cursor: "pointer", color: "var(--accent-strong)" }}>预览保存内容</summary>
    <pre class="code-box">{draft.content}</pre>
  </details>;
}
