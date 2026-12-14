// 固定使用当前站点的安装目录。代理在 /family/ 下只转发该路径，管理请求也不能跑到域名根站。
const base = new URL(".", window.location.href);
export const siteRoot = base.href.replace(/\/$/, "");
export const sitePath = (path: string) => {
  if (!path.startsWith("/api/")) throw new Error("无法识别养夏服务地址");
  return siteRoot + path;
};
export const siteKey = (name: string) => (base.pathname === "/" ? name : name + "@" + base.pathname);
