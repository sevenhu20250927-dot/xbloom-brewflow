# xBloom 骨架判读器（独立抽取版）

从 xBloom 工作台里单独抽出来的「骨架命中规则」部分，逻辑一行未改，去掉了大模型、历史库、HTTP 依赖。
零第三方依赖，`python skeleton_rules.py` 直接跑。

## 文件

`skeleton_rules.py` 一个文件，四块：

| 部分 | 作用 |
|---|---|
| `diagnose_expression(bean, target)` | 两轴分诊：表达轴（干净↔发酵）× 耐萃轴（AG 代理）→ 允许骨架 + 闸门理由 |
| `grind_window(bean, skeleton)` | 研磨允许区间 = 锚点（无锚点用品类基准 水洗50/日晒52）+ 骨架偏移 + 豆况偏移，容差 ±2 格 |
| `check_violations(draft, diag, bean)` | 出方案后的硬校验：骨架是否在 allowed 内、备选是否写了反证、段数、③ 驻留 ≥40 s、研磨越界 |
| `SKELETON_HINTS` | 七套骨架的完整参数文本（段量/温度/驻留/研磨/验收线），提示词原文 |

## bean 字段

```python
bean = {
    "process": "水洗",          # 处理法：日晒 / 水洗 / 厌氧日晒 / CM水洗 / 酵母水洗 / 蜜处理 …
    "roastLevel": 92,           # AG 色值：85–95 浅度、>95 极浅、<85 浅中、<75 中烘以上
    "flavor": "茉莉 佛手柑 红茶", # 风味描述原文
    "ageDays": 20,              # 豆龄天数（≥90 视为陈豆）
    "anchorGrind": 50,          # 可选：本机锚点研磨，没有就删掉这行
}
```

## 跑一遍

```bash
python skeleton_rules.py
```

输出 18 组内置用例，每种豆落在哪套骨架、研磨区间多少。想加自己的豆，改文件末尾 `CASES` 即可。

单次调用：

```python
from skeleton_rules import diagnose_expression, grind_window

bean = {"process": "水洗", "roastLevel": 92, "flavor": "茉莉 佛手柑 红茶"}
d = diagnose_expression(bean)
print(d["allowed"], d["gate"], d["reason"])
print(grind_window(bean, d["allowed"][0]))
```

## 两个必须知道的约束

1. **分诊是 if/elif 短路**：顺序就是优先级，一旦命中就停，不会继续往下判。改规则时插错位置会静默改变结果（陈豆分支曾经插在「保留水洗结构」之前，导致 CM 重酵陈豆漏掉 ⑤）。
2. **研磨是相对值**，锚点跟着自己的磨豆机走。换机器必须重定锚点，直接抄数字会偏。
