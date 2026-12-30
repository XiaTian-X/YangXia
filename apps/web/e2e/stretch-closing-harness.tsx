import { render } from "preact";
import type { GuideSequence } from "@yangxia/course-core";
import routes from "../../android/app/src/main/resources/guide-figures-index.json" with { type: "json" };
import { StretchChapters } from "../src/pages/StretchPreview.tsx";

// 仅删去此离线测试页面内的映射。模拟原文完好、图示暂不可用，不改发布资源。
export function show(sequence: GuideSequence) {
  routes.splice(0, routes.length);
  render(<StretchChapters sequence={sequence} recovery illustrated/>, document.body);
}
