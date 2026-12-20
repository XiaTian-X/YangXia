import { DECLARATION_TEXT } from "../types.ts";

/** 仅普通登录和系统管理使用。正式交付、身份核对和授权保持全文可见。 */
export function DeclarationHelp() {
  return <details>
    <summary style={{ cursor: "pointer", color: "var(--accent-strong)", fontWeight: 600 }}>使用说明与风险告知</summary>
    <strong>{DECLARATION_TEXT}</strong>
  </details>;
}
