# 新增正式课程研究归档

未经专业审核，不是医学建议，不能替代医生的判断。

**先区分现行选修和研究候选。** 现行[周五恢复选修](../docs/数据约定.md#周五恢复选修)复用原全身拉伸。这里比较的是单独编排的下肢灵活性和稳态步行。两门均未准入，不会加入周课表。合成记录只能复验软件判断，不能证明真人能独立完成转位、退出或整节练习。

## 先看要复核的问题

下表都以 18–39 岁居家起始标准段第 2 周的合成样例为起点。周三和周五各自比较一门，不把两个样例拼成同一周。

| 要回答的问题 | 复验入口 | 如何解读 |
| --- | --- | --- |
| 四练保序，已经完成周一、周二，还能挪出一节吗？ | [七日排列](../packages/course-core/test/elective-week.test.ts) | 两门分别枚举。允许换序 2520 种，保序 105 种，另固定前两练后 30 种。按原有相邻规则都存在冲突。只在副本增加一条单向组合，反向仍不能借用。 |
| 周三午间散步和另存的晚间草稿怎么办？ | [原日与七日窗口](../packages/course-core/test/research/flex-day.test.ts)、[实际量](../packages/course-core/test/research/load.test.ts) | 保留原时段。按原日期核对覆盖当天的七个滚动窗口。分侧统计已知部分，预留和待核分列，同号同文不重复。 |
| 减少下地次数能否确定整课时间？ | [姿势比较](../packages/course-core/test/research/flex-route.test.ts)、[坐姿与退出](../packages/course-core/test/research/flex-seated.test.ts) | 不能。触椅、坐稳、双脚放平、解除支撑、能否离椅分别核对。点读与动作重叠只计一次，不能用空档倒推换位速度。 |
| 改成周五，原两次散步和相邻主课是否还在？ | [周五对照](../packages/course-core/test/research/friday.test.ts)、[发布保护](../apps/server/test/research/friday-isolation.integration.ts) | 按原号、版本和状态比对，草稿与发布分开。比对周四、周六的同名动作，只统计相同做法的保持时间，不抵扣负荷。 |
| 断网补传、迟到不适或更正怎样影响记录？ | [周三联验](../apps/server/test/research/elective-isolation.integration.ts)、[模拟收件](../apps/server/test/research/elective-ledger.integration.ts)、[周五结案](../apps/server/test/research/friday-outcome.test.ts) | 原件收据与当前能否继续分开核对。记录部分事实，缺侧、未回位或版本不符不算整节。同号重查不授予续练资格。 |
| 稳态步行途中断音，是否等于停走？ | [无屏判断](../scripts/test/walk-screenless.test.ts)、[分段事实](../apps/server/test/walk-outcome.test.ts) | 分开记录声音、停走和结束。仍需核实路线、退出、餐前连续空档、无屏换段及前后周负荷，不把两次餐后散步合并认领。 |

点读版本与测时另见[拉伸点读与步行提示研究归档](voice.md)。

## 旧稿的证据边界

- [早期成品第六章](https://github.com/XiaTian-X/YangXia-templates/blob/d6e2d352a4b69c8eedd5b8a02af498a498d04cc2/dist/18-39岁-居家版.md#L697-L701)只用来追溯原五项的分侧保持。[准备时间参照](https://www.mayoclinic.org/healthy-lifestyle/fitness/in-depth/stretching/art-20047931)和[其他体位示例](https://hr.umich.edu/benefits-wellness/health-well-being/mhealthy/faculty-staff-well-being/health-conditions/back-pain-care/about-back-pain-self-care-practices/back-care-guide/stretching)限于旧稿比较，不能拼接为新的剂量或整课时间。原恢复时段也不能证明候选适用。
- 三站两坐的两版以手位区分。第二版的对照来自[昆士兰步骤](https://hw.qld.gov.au/physical-activity/seated-figure-4-stretch/)及[配图](https://hw.qld.gov.au/wp-content/uploads/2026/09/HWQld-Exercise-SeatedFigure4Pose-1240x750px-1.jpg)，保留[教材第 16 页的适用限制](https://www.rushu.rush.edu/sites/default/files/2025-09/reboot-4-move-muscles.pdf#page=16)。图示不能证明实际承重或握力。旧版的手位、讲解计时和开练号均不能移给另一版。
- 早期补传及原训练日校验已由主仓 `9675f4c` 及后续版本维护。此处只保留额外反例。模拟账本只由测试在临时库建立，不增加服务端接口或数据库迁移。两次试排都不得把候选写作主课、普通活动或现行的全身拉伸。

## 复验方式

从主仓根目录运行。先用 `node scripts/templates-path.mjs` 核对配套模板路径。缺少发布物时，依赖完整成品的对照可能跳过，不能据此判定通过。

```sh
npm run build:player
npx --no-install vitest run --config research/vitest.config.ts
node packages/course-core/test/research/friday.ts
```

日常单测覆盖排列、分侧、转位和周五结案。上面的研究配置还会运行三个 `*.integration.ts` 套件，逐例创建独立的临时库，验证跨周发课、补传和更正。请预留几分钟。

最后一条只读取模板发布物和合成样例。输出中的时间小计、相邻冲突和拒绝原因用于找出缺口，不能用作开课指令。现行选修另验[核心规则](../packages/course-core/test/friday-recovery.test.ts)和[真实服务入口](../apps/server/test/friday-recovery.test.ts)。
