import { render } from "preact";
import { GuideFigure, RecoveryFigure } from "../src/pages/RecoveryFigure.tsx";
import type { GuideFigureProps, RecoveryFigureProps } from "../src/pages/recovery-figure.ts";
import "../src/styles.css";

// 只编入离线组件测试，无额外页面入口。
export function show(props: RecoveryFigureProps) {
  render(<details open><summary>原动作说明</summary><RecoveryFigure {...props} /></details>, document.body);
}

export function guide(props: Omit<GuideFigureProps, "beforePlay">, allow = true) {
  render(<details open><summary>本次原文</summary>
    <GuideFigure {...props} beforePlay={() => allow}/>
  </details>, document.body);
}

export function chapter(allow: boolean) {
  render(<details open><summary>同章示意</summary>
    <GuideFigure scope="rest" name="股四头肌"/>
    <GuideFigure scope="rest" name="腘绳肌" beforePlay={() => allow}/>
    <GuideFigure scope="preview" name="ytw"/>
    <GuideFigure scope="rest" name="猫牛式和婴儿式"/>
  </details>, document.body);
}
