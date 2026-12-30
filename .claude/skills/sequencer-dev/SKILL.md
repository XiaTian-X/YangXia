---
name: sequencer-dev
description: 维护养夏跟练编排器或课程核心库的代码、格式、声音、界面、时间轴、导出与检查。生成个人计划、导出一节课或仅修订文档时不启动这套构建。
---

# 改编排器和课程核心库

## 先核对范围

- 先按[主仓开发流程](../../../AGENTS.md#开发流程)判断实际影响和授权。只读解释、审查或记录反馈时不构建、不安装、不写入。仅改文档按[测试说明](../../../README.md#测试)验命令和引用。用隔离的合成样例，不读个人资料。`scripts/stop-check.mjs` 可能构建模板、检查档案并写时间戳，`npm run setup` 可能设置两仓的钩子，均不能用作只读核对。
- 涉及导出或规则时，改前用既有配套发布物运行 `npm run snapshot -- write <快照文件>` 留基线，改后用 `npm run snapshot -- compare <快照文件>` 逐项核对，并运行 `npm run snapshot -- check`。快照放在获准的临时位置，不提交。分开报告代表输入、拆课、仅文字、逐课检查和整档拒绝。
- 只用 `node scripts/templates-path.mjs` 定位模板。主仓只消费 `dist/` 发布物。修订共用模板前另核授权和该仓入口，先验模板再验主仓。新成人处方按[扩充时的约束](../../../docs/动作库扩充方案.md#扩充时的约束)办理，先查权威公开依据、经用户确认和方案复审。AI 不能代替专业审核。

## 每次改完

```bash
npm test
npm run typecheck
npm run e2e
```

- `npm test`：先重建核心库播放器，再运行单元测试。包括和原版比对：内置语音逐采样、语音长度、4 个样例课程的时间轴。
- `npm run e2e`：用离线样例的动图打包到 `dist-e2e/`，再用 Playwright 跑一遍导入、跟练（暂停、跳段）、练完、导出 WAV / SRT / WebM，动作示意的显示、节拍和视频读回，以及五种尺寸的排版（`layout.spec.ts`）。按界面操作的共用步骤在 `e2e/ui.ts`。

编排器或核心库改动须通过以上三项。核对是否实际运行了依赖模板或本地原版的用例，跳过项单列。不要凭钩子结束推定通过。网页受影响时加 `npm run e2e:web`。界面先出设计稿。复用现有依赖，不启用虚拟机或模拟器。涉及安卓时按[安卓真机测试](../../../README.md#安卓真机测试)最后集中验收。

## 规则

- **课程格式** `contracts/course.schema.json` 是唯一定义。
  - 改了格式，要同步 `packages/course-core/src/types.ts` 和 `validate.ts`，再加合格和不合格样例到 `contracts/fixtures/courses/`。
  - 破坏性改动才升大版本（`yangxia.course/2`），读的一方要能把上一版升上来。
- **课程检查**与档案、筛查、确认、复盘一起防止无依据出课。`--no-profile` 只供样例和开发，不能据此交付个人课程。
  - 只能加严，不能为了让某个课程通过而放松。
  - 加了规则就加一条"被拦下"的测试（`packages/course-core/test/check.test.ts`）。
- **和原版的一致性**：`apps/sequencer/reference/原版.html` 仅在本地只读使用，不改、不提交。改了时间轴或语音合成，导致 `test/original.test.ts` 不再一致的，先确认是有意的改动，在 `docs/编排器功能清单.md` 写明原因，再更新测试。v4 阶段 8 起，原版比对用时间轴的兼容开关 `legacy: true` 加原版的报法（做完时报数、领 2 次 + 提示音）；新的默认报法、"一，吸"拼句不进原版比对。
- **模板更新后**核对[配套版本和升级要求](../../../docs/双仓独立复审修复方案.md#升级说明)。获准更新离线样例时才执行 `node packages/course-core/test/make-fixtures.ts`，复核 `contracts/fixtures/` 下的差异。
- **不再出现 Keep**（标题、页面文字、选项、文件名、存储键、视频元数据）；冒烟测试会查。打包进来的第三方库和授权全文不算。
- **动作示意**：编排器只认课程的 `figure`，帧号由核心库 `motionAt` 算，实时和导出都走 `src/figure/hud.ts`，不要各写一套。动图引擎必须先 `setWasmUrl` 指向内嵌文件；页面的内容安全策略不放行任何外部地址。升级依赖时同步 `docs/第三方授权.md`。
- **依赖**：选发布超过两周的稳定版本，写死版本号，`package-lock.json` 一起提交。
- **构建与受控副本**。`npm run build:player` 生成的 `packages/course-core/dist/player-runtime.js` 不提交。播放器变化时，核对并按范围同步受版本管理的 `apps/android/app/src/main/assets/player-runtime.js`，两份内容应逐字节一致。编排器的 `apps/sequencer/dist/`、`dist-e2e/` 和导出媒体不提交。
- 新功能、去掉的功能，记进 `docs/编排器功能清单.md`。
- **课程包**（v4 阶段 8c，`docs/数据约定.md` 四之二节）：打包时 `vite.config.ts` 的 `packageMarker` 写打包标记和空嵌入块，各恰好一个；课程包由核心库 `package.ts` 写，编排器只用 DOM 读（`src/live/embedded.ts`），代码里不要出现嵌入块的完整写法（`id="yangxia-course"` 这串字），否则"恰好一个"数不准。改了嵌入格式要同步 `package.ts`、`embedded.ts`、`e2e/package.spec.ts`。源码哈希的范围偏保守：改了课程核心库的命令行代码（`cli.ts` 这类不进编排器的文件）也要重新 `npm run build`，`course export` 才出课程包。
- **界面**（v4 阶段 8b）：照设计画布 <https://claude.ai/artifact/RmVjkphomSGpQ3xd7qAMSE> 还原，颜色、字号都是 `src/styles.css` 开头的变量；改界面先出设计稿再实施。页面在 `src/ui/`（`App.tsx` 接线，`Today`、`LiveView`、`DoneView`、`Settings`、`MoreView`），跟练页显示什么由纯函数 `src/live/view.ts` 算（有单元测试），不在组件里拼。跟练页和导出的视频画面（`src/hud/draw.ts`）分开，视频画面不随界面改。五种尺寸（390×844、844×390、360×800、820×1180、1440×900）和几种手机浏览器带工具栏的实际可视高度都要过 `layout.spec.ts`（跟练页各块两两不重叠）。跟练页的呼吸环按中间一格剩下的空间缩放（`--info-h` 由 `LiveView` 量），不要写死高度。跟练页的声明写全文（未经专业审核，不是医学建议，不能替代医生的判断。疼、头晕、胸闷马上停下）。
