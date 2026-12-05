// 退出请求和普通请求分开。即使断网、刷新，也只尝试注销原会话。
const key = "yangxia-pending-logout";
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
  const response = await fetch("/api/auth/logout", {
    method: "POST", credentials: "include", cache: "no-store",
    headers: { "X-YangXia-CSRF": "1", "X-YangXia-Session": id },
  });
  const body = await response.json();
  // 已撤销或已换号时不能再拿新 Cookie 重试。
  const changed = response.status === 409 && body.code === "SESSION_CHANGED";
  const invalid = response.status === 401 &&
    ["UNAUTHENTICATED", "SESSION_INVALID", "SESSION_EXPIRED", "SESSION_REVOKED"].includes(body.code);
  if (!(response.ok && body.ok === true) && !invalid && !changed) throw new Error("退出尚未确认");
  try { if (localStorage.getItem(key) === id) localStorage.removeItem(key); }
  catch { /* 还要清理本标签的备用记录 */ }
  if (sessionStorage.getItem(key) === id) sessionStorage.removeItem(key);
  return changed;
}

// 已结束的页面不自动进入后来写入 Cookie 的账号。仅存固定提示，重新载入后只显示登录。
const loginNotice = "yangxia-login-notice";
export function returnToLogin(message: string) {
  sessionStorage.setItem(loginNotice, message);
  window.location.reload();
}
export function takeLoginNotice() {
  const message = sessionStorage.getItem(loginNotice);
  sessionStorage.removeItem(loginNotice);
  return message;
}
