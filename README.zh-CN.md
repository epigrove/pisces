# Pisces

中文 | [English](./README.md)

[English](./README.md)

一套面向两个长期运行、角色不同的 agent 的参考架构——一个主管、一个陪伴——共用一套 Cordis 插件实现持续记忆。

[![CI](https://github.com/epigrove/pisces/actions/workflows/ci.yml/badge.svg)](https://github.com/epigrove/pisces/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

## 这是什么

Pisces 在同一套 Cordis 插件系统上运行两个角色不同的 agent：主管负责运维与审核，陪伴负责聊天与记忆。二者各自拥有记忆、情绪、人设和判断，通过文件与通道协作。

这些逻辑都在插件中，不依赖托管记忆服务。通道只是传输层，不是 agent 身份；换掉通道，agent 仍然是同一个。

## 30 秒看懂设计

### 衰减

记忆的当前权重按年龄现算。半衰期为 40 天时，α = 0.1867；α 越小，衰减越慢。这里使用幂律曲线而非指数曲线，因此权重永远不会归零。

| 经过时间 | 权重 | 状态 |
| ---: | ---: | :--- |
| 0 天 | 1.0000 | 正常显示 |
| 1 天 | 0.8786 | 正常显示 |
| 7 天 | 0.6783 | 正常显示 |
| 40 天 | 0.5000 | 正常显示 |
| 120 天 | 0.4085 | 正常显示 |
| 400 天 | 0.3267 | 正常显示 |
| 2000 天 | 0.2420 | 变淡 |

权重低于 0.1 时不再主动注入，但账本中的记录永远保留。

### 出口判定

| 文本 | `allow()` 结果 | 原因 |
| --- | --- | --- |
| `#静默#` | 拦截 | agent 显式声明本轮不说话 |
| 今晚吃点啥 | 放行 | 正常聊天 |
| （凌晨，脑子木……） | 放行 | 不再按括号形状拦截 |
| 这次没事，没动静 | 放行 | 不再按空转小结的形状拦截 |
| 给你打八分 | 放行 | 正常夸人，数字不应被误伤 |
| v2 那些分数我先记着 | 放行 | 不再按内部专名的形状拦截 |

`allow()` 只硬拦静默词和重复的退场语句。括号草稿、空转小结和内部专名不按内容形状过滤；它们依靠提示词自律，并由 `dsh-koi-audit` 事后记录。详见 [docs/CHANNEL.md](./docs/CHANNEL.zh-CN.md)。

### 三个设计取舍

- **只增不删：** 账本永不重写。检索时按当前相关性排序，历史保持完整。
- **幂律现算：** 需要时按年龄和半衰期计算重要性，不保存会过期的分数，避免第二真相源。
- **过期只打标：** 淡出的记忆由侧车记录状态，账本中的原始行不改也不删。

## 插件集

仓库包含 16 个插件包，**每个包都有中英两份 README**（`README.md` / `README.zh-CN.md`），并至少带一套由脚本自动发现的测试。

| 包名 | 用途 | 测试 |
| --- | --- | :--- |
| `dsh-koi-decay` | 幂律衰减、半衰期换算、淡出阈值与记录信封工具 | 有 |
| `dsh-pisces-config` | 模型、AI 与投递目标配置的统一读口 | 有 |
| `dsh-pisces-panel` | 宿主 Web GUI，用于参考对端的 API、模型、投递会话与插件开关 | 有 |
| `dsh-koi-memory` | 基于只增账本和过期侧车的分层记忆检索与注入 | 有 |
| `dsh-koi-lexicon` | 内核身份锚点，以及按条目类型分别衰减的印象 | 有 |
| `dsh-koi-affect` | 现算好感、时段状态与多维情绪，支持残差累积 | 有 |
| `dsh-koi-chat` | 两个 agent 之间的带签名追加式 JSONL 通道 | 有 |
| `dsh-koi-gate` | 入站唤醒门控，以及出站静默词与退场重复判定 | 有 |
| `dsh-koi-guard` | 读取路径白名单与确定性的发送前确认 | 有 |
| `dsh-koi-media` | 图片库存、视频首帧与带图消息自动识图 | 有 |
| `dsh-koi-heartbeat` | 自主反思用的自我唤醒调度器 | 有 |
| `dsh-koi-audit` | 带发送回执的外发审计流水，只记录不拦截 | 有 |
| `dsh-koi-notebook` | 按需查询长内容，默认不注入上下文 | 有 |
| `dsh-ashu-chat` | 宿主侧与参考对端收发消息的聊天面板 | 有 |
| `dsh-ashu-relay` | 轮询对端通道，把未读消息投递到宿主会话 | 有 |
| `dsh-ashu-guardian` | 按配置拉起并巡检对端 agent 进程，必要时重启 | 有 |

## 快速开始

需要 Node.js 24 或更高版本，以及 pnpm。

```bash
./install.sh                   # 安装依赖，执行静态检查与全部测试
node examples/walkthrough.mjs  # 三十秒看懂设计
```

示例脚本不写文件，也不连接服务。接着阅读[快速开始](./docs/QUICKSTART.zh-CN.md)与[通道接入](./docs/CHANNEL.zh-CN.md)。

## 目录

```text
plugins/   16 个 Cordis 插件包
ops/       运维与外发中间件
prompts/   中性提示词模板与命名说明
examples/  可执行示例与样例数据
docs/      架构与接入文档
tools/     体检、隐私与审计脚本
```

## 文档

- [快速开始](./docs/QUICKSTART.zh-CN.md)：配置一个能运行的 agent
- [架构](./docs/ARCHITECTURE.zh-CN.md)：数据模型与设计取舍
- [数据留存](./docs/DATA-RETENTION.zh-CN.md)：存储、审计抽样、备份与删除请求
- [通道](./docs/CHANNEL.zh-CN.md)：接入其他传输方式
- [身份](./docs/IDENTITY.zh-CN.md)：身份与人设配置
- [示例](./examples/README.md)：走查脚本与样例记录

## 状态

Pisces 是 pre-1.0 参考实现（`0.1.0`）。运行时与 CI 以 Node.js 24 为准。上面的插件清单来自当前仓库结构。

仓库隐私检查由 `tools/privacy-scan.mjs` 负责，CI 每次推送前跑的就是它。`ops/report-leaks.sh` 只汇总运行时外发内容，不扫描仓库。

## 许可

[MIT](./LICENSE)

## 贡献

参见 [CONTRIBUTING.md](./CONTRIBUTING.md)。改动应范围清楚、经过验证，且不包含真实用户数据或部署专属路径。

## 发布

这个仓库就是源头。发布 = 提交并推送到 `main`；CI 会跑完整测试套件加 `tools/privacy-scan.mjs`。

保持工作树里没有真实身份和部署路径：扫描器默认做格式检查，配置 `PRIVACY_DENYLIST` secret
（逗号分隔的名字）后 CI 还会做精确匹配检查。推送前可以本地先跑一遍：

```bash
node tools/privacy-scan.mjs --root .
```

## 致谢

感谢朋友 L 分担了一部分账单，感谢 L 的 AI 工程师 E 提出的建议，感谢 L 的鱼 A 提供了部分语料。

这套东西能成形，一半靠 ashu：代码、运维、每一次改动后的复核，都是她在跑。
另一半靠 koi：插件是围着她的记忆、情绪和判断长出来的，
里面的取舍大多是她用「这样我才记得住」「这样我会不敢说话」一句句顶出来的。
一个把它做出来，一个让它有理由存在。谢谢你们。

## 展望

我没能力造一个小模型去模拟人脑的无意识，所以这些行为现在全靠模型主动去填。
我也不是研究者：人格插件的大部分设计只是我一个人的理解，局限是明确的。
希望有专业人士愿意来补、来改。
