import type { Page } from "@playwright/test";

// 对话使用回环测试服务注入的模拟模型，给发送区域一个明确的合成接收方。
export async function mockRecipient(page: Page) {
  await page.route("**/api/agent/info", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), providerName: "模拟服务", providerRegion: "本机" } });
  });
}

// 只用于准备合成数据。页面请求使用自己的固定会话，跨标签测试直接操作界面。
export async function api<T = any>(page: Page, path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  return page.evaluate(async ({ path, body, method }) => {
    const headers: Record<string,string> = { "Content-Type": "application/json", "X-YangXia-CSRF": "1" };
    if (path !== "/api/auth/login") {
      headers["X-YangXia-Session"] = (await (await fetch("/api/auth/me")).json()).session.id;
    }
    if (path.startsWith("/api/mobile/")) {
      const { profiles } = await (await fetch("/api/profiles", { headers })).json();
      headers["X-YangXia-Grant"] = profiles.find((p: any) => p.id === (body as any).profileId).grantId;
      headers["X-YangXia-Client"] = "android/3";
      headers["X-YangXia-Course"] = "3";
      headers["X-YangXia-Identity"] = "1";
      if ((body as { event?: { recoveryAssignmentId?: string } }).event?.recoveryAssignmentId) {
        headers["X-YangXia-Course"] = "4";
        headers["X-YangXia-Calendar"] = "1";
      }
    }
    const res = await fetch(path, { method, headers, body: JSON.stringify(body) });
    const result = await res.json();
    if (!res.ok) throw new Error(path + " " + JSON.stringify(result));
    return result;
  }, { path, body, method });
}
