import { checkDeclaration, DECLARATION } from "@yangxia/course-core";
import { describe, expect, it } from "vitest";
import { newDocumentDraft, savedDocument } from "../src/lib/document-draft.ts";
import { DECLARATION_TEXT } from "../src/types.ts";

describe("新写菜单、月度总结和复盘", () => {
  it("只接受包括本次档案新版本和记录编号的有效成功回执", () => {
    const result = {ok: true, id: "example", version: 5};
    expect(savedDocument(result, 4)).toBe(true);
    for (const invalid of ["<html>登录</html>", {}, null, {ok:true}, {...result, ok:false},
      {...result, id:" "}, {...result, version:4}, {...result, version:6}, {...result, version:"5"}]) {
      expect(savedDocument(invalid, 4)).toBe(false);
    }
  });
  const text = "第一段\n\n> 保留的引文\n" + DECLARATION;
  it("只去掉开头整行匹配的声明，正文与内部引文原样保留", () => {
    for (const line of [DECLARATION_TEXT, " >\t" + DECLARATION_TEXT + "。 ", DECLARATION, DECLARATION.slice(2)]) {
      const draft = newDocumentDraft("\ufeff " + line + "\r\n\r\n" + DECLARATION + "\r\n" + text);
      expect(draft).toEqual({ content: DECLARATION + "\n\n" + text, hasBody: true });
      expect(checkDeclaration("新稿", draft.content)).toEqual([]);
      expect(newDocumentDraft(draft.content)).toEqual(draft);
    }
  });
  it("仅把开头一个旧标题留在声明之后", () => {
    const title = "## 旧标题";
    const body = "正文\n\n# 另一段\n" + DECLARATION;
    for (const opening of [title, title + "\n" + DECLARATION, DECLARATION + "\n" + title]) {
      const draft = newDocumentDraft(opening + "\n\n" + body);
      expect(draft.content).toBe([DECLARATION, title, body].join("\n\n"));
      expect(newDocumentDraft(draft.content)).toEqual(draft);
    }
  });
  it("能区分空正文，复盘没有另写备注时仍有完整声明", () => {
    for (const raw of ["", " \n", DECLARATION, "# 旧标题\n\n" + DECLARATION, DECLARATION + "\n# 标题"]) {
      const draft = newDocumentDraft(raw);
      expect(draft.hasBody).toBe(false);
      expect(checkDeclaration("复盘", draft.content)).toEqual([]);
    }
  });
  it("不吞掉和声明开头相同的普通句子", () => {
    for (const raw of [DECLARATION_TEXT + "。这是上一次的提示。", "未经专业审核的材料请先核对。", "未经专业审核，请先核对。", "> 本周的记录"]) {
      expect(newDocumentDraft(raw)).toEqual({ content: DECLARATION + "\n\n" + raw, hasBody: true });
    }
  });
  it("开头重复引用或残缺时按粘贴的行号提示，不能静默替换", () => {
    for (const raw of ["> " + DECLARATION, ">>" + DECLARATION_TEXT, "未经专业审核，不是医学建议", "> 不是医学建议。", "未经专业审核",
      "> 未经专业审核，不能替代医生的判断。", "> > 未经专业审核，不能替代医生的判断。", "未经专业审核，不是医学建"]) {
      expect(newDocumentDraft("\n# 标题\r\n\r\n" + raw + "\n正文").error).toContain("第 4 行");
    }
  });
});
