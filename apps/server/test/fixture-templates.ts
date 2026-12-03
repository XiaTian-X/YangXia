// 服务端和网页共用。每个测试服务独占临时目录，关闭时一起清理。
// 按正式发布物目录放置离线节选，仍由正式加载器读取正文、计算哈希和重载。
// 小图仅用于核对图片响应头。
import { copyFileSync, cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FIX = fileURLToPath(new URL("../../../contracts/fixtures/", import.meta.url));

export function fixtureTemplateDir(tempDir: string): string {
  const root = join(tempDir, "templates");
  const dist = join(root, "dist");
  cpSync(join(FIX, "products"), dist, { recursive: true });
  copyFileSync(join(FIX, "manifest.json"), join(dist, "manifest.json"));
  cpSync(join(FIX, "data"), join(dist, "data"), { recursive: true });
  mkdirSync(join(dist, "img"));
  writeFileSync(join(dist, "img", "sample.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  return root;
}
