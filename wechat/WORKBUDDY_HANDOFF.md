# xbloomBrew · 一一的 WorkBuddy 开发交接手册

**一一从这里开始。** 在 WorkBuddy 新建本地任务，选择一个准备用来放项目的文件夹，把这份文件和下面这段话一起发给 AI。已有项目就选择仓库根目录。[WorkBuddy 工作目录说明](https://www.codebuddy.ai/docs/zh/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Task-Bar)

> 我是烘焙师尹壹壹。请按这份手册接手 xbloomBrew 微信小程序。这次允许你拉取小程序分支、生成本地资料，并用虚构豆卡运行手册里的离线对照。请告诉我拿到的分支和版本，再用两行对比说明：同样是水洗、AG 94、青柠和白茶，仅改变 AG 的来源，为什么一张走四段，另一张走五段？告诉我哪一步实际跑过。改规则、联网调用 DeepSeek、发布或操作咖啡机，等我另行提出。

## 1．先在一一的电脑上打开正确的工程

WorkBuddy 在**仓库根目录**读写。微信开发者工具导入**仓库里的 `wechat/`**，编译类型选「小程序」。仓库另有 `workbench/`，那是 Mac 网页端。下面的命令从全新目录开始，已有检出时先用 `git remote -v` 和 `git status --short --branch` 核对仓库、分支及未提交改动。[GitHub 小程序分支](https://github.com/sevenhu20250927-dot/xbloom-brewflow/tree/codex/wechat-miniprogram)

```sh
git clone --branch codex/wechat-miniprogram --single-branch https://github.com/sevenhu20250927-dot/xbloom-brewflow.git
cd xbloom-brewflow
git status --short --branch
git rev-parse --short HEAD
python3 -X utf8 wechat/prepare.py
```

准备脚本用 Python 3.9 或更高版本。Windows 可将最后一行换成 `py -3 -X utf8 wechat/prepare.py`。它从烘焙师的版本目录生成客户端和云函数使用的资料。首次检出先执行这一步，再运行下面的 Node.js 测试。

## 2．一张新豆卡怎样变成配方

```mermaid
flowchart TD
    A[豆卡、给谁喝、这杯想怎么喝] --> B[制作台选择 DeepSeek 拟方]
    B --> C[读取当前经验库版本和正文]
    C --> D[按处理法、AG 来源和风味选候选骨架]
    D --> E[连同本杯要求、个人偏好、同豆记录交给 DeepSeek]
    E --> F[核对引用、实际注水段数和机器参数]
    F --> G[制作人在手机审方]
```

个人 DeepSeek 路径会取**同一支豆**的冲煮记录和经验，品饮反馈还会筛选到**这位品饮人**。手机优先取云端当前经验库，读取失败时用最近缓存，再无缓存才用随包原版。查某一杯时，以该杯配方上标明的版本和修订为准。制作台还有独立的「本地规则」简易草案；验收这张图里的选型时，使用下面的拟方校验测试。[拟方入口](miniprogram/lib/planning.js) · [经验库取版](miniprogram/lib/published-knowledge.js)

### 第一个离线验收 · 数字相同，来源不同

两张**虚构豆卡**均为普通热饮、水洗、AG 94、青柠与白茶，首杯，没有同豆历史，也没有指定段数。下表是 v1.9.9 的预期行为。

| 只改这一项 | 首选 | 给一一的解释 |
| --- | --- | --- |
| AG 来自估算，或旧卡未注明来源 | ① 四段 | 颜色深浅尚未核实，先用四段。若想改选五段，要有当杯明确指令或支持增加萃取的同豆品饮原话。 |
| AG 由袋标明确给出，或已经实测 | ③ 五段 | 对这张豆卡，可靠的 AG 加上青柠、白茶的风味线索支持五段，首杯也适用。 |

在仓库根目录用 Node.js 运行下面一项即可。它在本地构造模型回复，检查实际注水段数、改选理由和引用。回报时写明测试名、通过或失败，以及实际调用外部服务的情况。

```sh
node --test --test-name-pattern="AG provenance" wechat/tests/brew-knowledge.test.cjs
```

## 3．一一提需求时，WorkBuddy 应该改哪里

| 一一想做什么 | WorkBuddy 从哪里入手 | 一一看什么来验收 |
| --- | --- | --- |
| 改点单、制作台或记录页 | [页面目录](miniprogram/pages/) 下的 `menu`、`studio`、`records` | 对应页面的前后截图，能从原入口完成那一步。 |
| 改经验库的一段说明 | 小程序「AI 设置 → 经验库管理」，由已绑定的管理员预览差异、发布修订 | 在版本历史里看到新旧正文和修订号。 |
| 改什么豆选四段或五段 | [烘焙师选型原文](knowledge/v1.9.9/selection.md)、[骨架参数](knowledge/v1.9.9/skeleton_rules.py)、[风味与证据词](knowledge/v1.9.9/evidence.json) → [程序选型](miniprogram/lib/skeleton-selection.js) → [拟方与校验](miniprogram/lib/plan-contract.js) | 给一一看一张应当改选的豆卡，再看一张仍应照旧选的豆卡。核对草稿实际有几段、引用了哪句话。 |
| 改豆库或账号同步 | [私人豆库云函数](cloudfunctions/privateInventory/) 和[账号隔离测试](tests/private-accounts.test.cjs) | 用两个模拟账号验证，各自只能读写自己的豆卡。点单时切换品饮人只影响这杯给谁喝。 |
| 改设备连接或冲煮记录 | [蓝牙连接](miniprogram/lib/ble.js)、[机器协议](miniprogram/lib/protocol.js)、[设备模拟测试](tests/remembered-device.test.cjs) | 分别说明模拟回执与实机观察。真实研磨、出水或冲煮由现场制作人对当杯明确确认开始。 |

## 4．交付、发布与回退

- **日常开发。** 从最新小程序分支开工作分支，小范围修改。有提交或推送授权后，将变更交回 `codex/wechat-miniprogram`。请给一一看「改了什么、一组前后对照、还有什么只在模拟环境验证」。
- **经验库的新版本。** 仅改说明可发云端文字修订。若改变段数选择等程序行为，保留旧版本目录，新建版本，更新[资料生成脚本](prepare.py)、[内置版本](miniprogram/lib/knowledge-edition.js)和对应选型、校验逻辑，重新生成资料并做新旧版对照。Git 里的源码、已上传的客户端和云端启用的修订分别回读。管理员可在「经验库管理 → 版本历史 → 恢复此版」将旧内容恢复为一条新修订，历史仍可查。客户端代码如也需回退，要另外处理微信版本。
- **权限按操作区分。** 看见「七套冲煮骨架选型图」是普通用户能力。经验库发布和恢复由云函数核对当前微信账号的管理员身份。提交代码、上传微信体验版、部署云函数分别使用相应平台的权限。一一使用自己的账号，密钥和绑定码留在私有配置中。[管理员云函数](cloudfunctions/brewKnowledge/)
- **首次联网联调。** 项目打开时会按[小程序配置](miniprogram/config.js)初始化云服务，个人模式也会同步豆库。只做上述离线对照时运行 Node 命令即可；需要模拟器联网时，先核对本次使用的账号和获准的云环境。[工程与云端说明](README.md)
