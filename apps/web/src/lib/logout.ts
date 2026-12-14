import { siteKey, sitePath } from "./site.ts";
// 退出请求和普通请求分开。即使断网、刷新，也只尝试注销原会话。
const key = siteKey("yangxia-pending-logout");
export function pendingLogout(): string {
  try {
    const shared = localStorage.getItem(key);
    if (shared) return shared;
  } catch { /* 本机禁用共享存储时检查本标签 */ }
  return sessionStorage.getItem(key) || "";
}
export function rememberLogout(id: string) {
  try { localStorage.setItem(key, id); }
  catch { sessionStorage.setItem(key, id); }
}
export async function finishLogout(id: string) {
  const response = await fetch(sitePath("/api/auth/logout"), {
    method: "POST", credentials: "include", cache: "no-store",
    headers: { "X-YangXia-CSRF": "1", "X-YangXia-Session": id },
  });
  const body = await response.json();
  // 401 只说明这次带的凭据不可用。它可能已经丢失或被替换，不能据此认定原会话已撤销。
  const changed = response.status === 409 && body.code === "SESSION_CHANGED";
  const unverified = response.status === 401 &&
    ["UNAUTHENTICATED", "SESSION_INVALID", "SESSION_EXPIRED", "SESSION_REVOKED"].includes(body.code);
  if (!(response.ok && body.ok === true) && !unverified && !changed) throw new Error("退出尚未确认");
  // 凭据已不可用时，停止自动重试，让使用者通过原账号核对设备。
  try { if (localStorage.getItem(key) === id) localStorage.removeItem(key); }
  catch { /* 还要清理本标签的备用记录 */ }
  if (sessionStorage.getItem(key) === id) sessionStorage.removeItem(key);
  return changed ? "changed" : unverified ? "unverified" : "revoked";
}

// 已结束的页面不自动进入后来写入 Cookie 的账号。仅存固定提示，重新载入后只显示登录。
const loginNotice = siteKey("yangxia-login-notice");
export function returnToLogin(message: string) {
  sessionStorage.setItem(loginNotice, message);
  window.location.reload();
}
export function takeLoginNotice() {
  const message = sessionStorage.getItem(loginNotice);
  sessionStorage.removeItem(loginNotice);
  return message;
}
