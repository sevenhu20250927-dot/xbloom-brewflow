# xBloom 经验库现状盘点

本文件记录小程序 `2.3.4-dev.1` 工作区和内置经验库 `v2.0.1` 的现行实现。云端实际使用的版本和修订需以拟方记录为准。盘点用于确定谁定义、执行和校验每条规则，后续重构以这里记录的行为作为对照。

## 一杯配方经过哪些环节

```text
豆卡、器材、用户要求、同豆杯次和品饮反馈
  ↓
整理本杯上下文，筛选可用历史
  ↓
首杯选骨架和样板，复冲则判读上一杯反馈
  ↓
从样板或实际审核配方生成草案，以及本次允许变动的范围
  ├─ 本地规则 → 草案
  └─ AI → 传入依据、基准和限制 → 校验模型草案
  ↓
用户审核采用 → 设备执行 → 保存实际杯次和品饮反馈
```

[拟方入口](../wechat/miniprogram/lib/planning.js)负责本地规则、个人 AI 和共享云端入口。[拟方资料与校验](../wechat/miniprogram/lib/plan-contract.js)负责建立上下文、选择基准、准备 AI 资料以及校验回来的成稿。草案、审核配方和实际杯次分别存档。

## 已有规则和维护位置

| 要查什么 | 当前执行位置 | 对照资料 |
| --- | --- | --- |
| 实测、袋标、估值及未知 AG 如何进入拟方 | [反馈判读中的 AG 归一](../wechat/miniprogram/lib/feedback-decision.js)、[拟方上下文](../wechat/miniprogram/lib/plan-contract.js) | [经验库选型](../wechat/knowledge/v2.0.1/rulebook.md) |
| 普通首杯选①还是③，哪些依据允许改选 | [骨架选型与校验](../wechat/miniprogram/lib/skeleton-selection.js) | [结构化词表、匹配式、段数](../wechat/knowledge/v2.0.1/evidence.json) |
| 冰冲、中深烘、重酵感、陈豆如何分流 | [反馈判读中的专用结构](../wechat/miniprogram/lib/feedback-decision.js)、[拟方上下文](../wechat/miniprogram/lib/plan-contract.js) | [经验库专用结构](../wechat/knowledge/v2.0.1/rulebook.md) |
| 每段水量、水温、流速、驻留和豆龄调整 | [配方样板与参数调整](../wechat/miniprogram/lib/plan-payload.js) | [经验库参数与各骨架样板](../wechat/knowledge/v2.0.1/rulebook.md) |
| 品饮选项保存成什么值，旧记录如何读取 | [记录页](../wechat/miniprogram/pages/records/index.js)、[品饮字段及校验](../wechat/miniprogram/lib/cup-feedback.js) | [品饮保存与回读测试](../wechat/tests/cup-feedback-v2.test.cjs) |
| 满意、浓淡异常、尾苦尾杂或设备异常怎么处理 | [反馈判读与曲线摘要](../wechat/miniprogram/lib/feedback-decision.js) | [反馈回归用例](../wechat/tests/feedback-decision.test.cjs) |
| AI 实际收到哪些依据，成稿能改哪些字段 | [拟方资料与成稿校验](../wechat/miniprogram/lib/plan-contract.js)、[调整范围比较](../wechat/miniprogram/lib/plan-payload.js) | [手机和云端拟方回归](../wechat/tests/planning-v2.test.cjs) |
| 机器能否执行水量、研磨、段数和驻留 | [设备协议和参数校验](../wechat/miniprogram/lib/protocol.js) | [微信项目说明](../wechat/README.md) |
| 客户端和云端实际采用哪版经验库 | [经验库版本选择](../wechat/miniprogram/lib/knowledge-edition.js)、[拟方入口](../wechat/miniprogram/lib/planning.js) | [经验库发布说明](../wechat/knowledge/v2.0.1/README.md) |
| 修改源文件后如何生成两端产物 | [生成脚本](../wechat/prepare.py) | 正文和 JSON 生成客户端资料，共用逻辑从客户端源文件复制到云函数目录 |

## 样例：前面好，余韵杂

以下是拟方链路的对照样例。沿用历史杯的示例参数，未做新的咖啡机实冲。

| 步骤 | 当前实现 |
| --- | --- |
| 用户填写 | 还行、浓淡刚好、杂 → 前面好，余韵杂 |
| 保存的事实 | `verdict: ok`、`concentration: just`、`defects: [muddy]`、`defect_detail.muddy: stale` |
| 找到基准 | 同一支豆最近适用杯次的已审核配方。例如①四段、50 档，水温 93/92/92/88℃ |
| 判读结果 | 在无设备异常等阻断条件时，规则编号为 `feedback.tail_muddy.lower_temperature`，原原因码仍是 `tune_tail_temperature_less` |
| 本地试验配方 | 四段仍是①，50 档，水温变为 93/92/88/85℃。仅改变末两段温度 |
| 发给 AI | 原基准配方、最后两段的原温、推荐温度和允许区间，以及命中的经验库资料。模型优先使用推荐值，有同豆证据时可在区间内选值 |
| AI 成稿校验 | 末两段均须在对应区间内，前段、研磨及其他非目标参数保持原样 |
| 排查入口 | 用拟方版本核对来源、经验库版本、原因码、依据和审核草案。个人 AI 路径还会保存模型原始回复留存部分，失败时记录阶段 |

## 首轮盘点发现

1. **同一规则有多个维护点。** 例如尾段降温分别出现在经验库正文、反馈判读、参数调整和成稿校验。建议未来给规则分配稳定编号，正文和代码都可以引用。设备约束、默认样板和可解释的判读条件各自维护。
2. **反馈文案和机器收到的值之间需要映射。** 例如「前面好，余韵杂」会保存为 `muddy/stale`，旧「口感浑浊，余韵拖沓不干净」仍可能是 `muddy/murky`。整理时要保留两者原意。
3. **必答项删掉后，依赖旧字段的规则需要逐条核对。** 当前表单已去掉排水追问，但「放温后有甜感」的前两段升温路径仍要求有排水顺畅的证据。缺少记录时当前会保留原方。是否改这条条件要单独确认，避免混入结构重整。
4. **诊断信息已有基础。** 现有拟方版本、原因码、来源与校验结果可以继续复用。下一步先补齐每条规则与数据来源的对应关系，避免重复记录整份用户资料。

## 第一条规则落在哪里

[结构化反馈规则](../wechat/knowledge/rules/feedback.json)记录固定编号、反馈字段、调整轴和方向。生成脚本把同一份定义用于客户端与共享云端。本次沿用已有的设备异常与浓淡分流、冲突检查和同向试调止损。实际降温幅度及设备约束仍由原配方代码计算。规则编号从判读传给拟方资料，保留在草案和适用的拟方档案中。

回归分别检查明确尾杂、旧整体浑浊、设备异常，以及模型只降一段或额外修改研磨的情况。下一步可以把「尾苦」「余韵短」并排建模，检查哪些条件属于共用的尾段处理，哪些必须按反馈保留。
