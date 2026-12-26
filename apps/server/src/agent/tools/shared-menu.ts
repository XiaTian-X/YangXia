import { DECLARATION } from "@yangxia/course-core";

/** 仅供助手自动保存受限菜单。按当前发布物的共用菜名核对，不能靠拦几个词判断自由文本的意思。 */
export function isSharedMenu(title: string, markdown: string, family: string | null): boolean {
  if (!family || !/^(?:第[1-9]\d*周|全家一周菜单)$/.test(title.trim())) return false;
  const example = family.split(/^## 四、一周菜单\s*$/m)[1]?.split(/^### 空白菜单/m)[0];
  const meals = example?.split(/\r?\n/).filter(line => /^\| 第 [1-7] 天 \|/.test(line));
  if (meals?.length !== 7) return false;
  const names = new Set<string>();
  for (const row of meals) {
    const cells = row.split("|");
    if (cells.length !== 6) return false;
    for (const cell of cells.slice(2, 5)) {
      // 只取菜名，去掉菜号、备餐说明与份量。如表格更换了格式，不推算缺失菜名。
      for (const dish of cell.split("+")) {
        const name = dish.trim().replace(/^[①-⑳㉑-㉗]\s*/, "").replace(/（[^）]*）$|\s+\d+ 片$/, "").trim();
        if (/^\p{Script=Han}+$/u.test(name)) names.add(name);
      }
    }
  }
  const lines = markdown.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (lines.shift() !== DECLARATION) return false;
  if (lines[0] === "# 全家一周菜单") lines.shift();
  return !!lines.length && lines.every(line => {
    const match = /^- 周[一二三四五六日](?:早|午|晚)餐：(.+)$/.exec(line);
    return !!match && match[1].split("、").every(name => names.has(name));
  });
}
