import { render } from "preact";
import { RecoveryFigure } from "../src/pages/RecoveryFigure.tsx";
import type { RecoveryFigureProps } from "../src/pages/recovery-figure.ts";
import "../src/styles.css";

// 只编入离线组件测试，无额外页面入口。
export function show(props: RecoveryFigureProps) {
  render(<details open><summary>原动作说明</summary><RecoveryFigure {...props} /></details>, document.body);
}
