# dsh-ctrl

个人助理型 Agent 服务端与核心编排仓库（当前以 Windows 本地双插件联调为主，规划后续通过家机常驻 + Cloudflare Tunnel 提供 7×24 在线服务）。

## 项目目标

打造一个**单窗口永续对话（模糊会话）、记忆外置、支持长程任务与事件驱动**的个人助理：
- 用户只需与主 Bot（`Chief`）一个窗口对话，底层按日或按长度自动换段（Part），无需关心会话切换与上下文限制；
- 复杂耗时任务由后端拆解为持久化 Ticket，交由一次性隔离 Worker 静默推进，仅在完成、失败或需要人类拍板时唤醒 `Chief`；
- 记忆与避坑经验沉淀统一由独立平级插件 [`5quan/dsh-memory`](../dsh-memory) 提供，`dsh-ctrl` 单向消费其公开 Cordis 契约，专注做好“外壳、编排、任务、拦截与多端入口”。

## 双包分工（单仓 Monorepo）

| 工作区包 | 职责 |
| :--- | :--- |
| **`packages/dsh-ctrl`（包名 `ds-bot`）** | Bot 外壳与核心编排：模糊会话（Part 换段）、`tickets.sqlite` 长程任务账本、一次性 Worker 调度、Mandate 硬拦截、确定性事件路由、消费 `dshMemory` 契约的薄胶水、Web/IM/移动端接入 |
| **`packages/dsh-memory`** | 独立记忆插件：时间轴日报（`journals/`）、`PROFILE.md`、实体卡（`entities/`）、避坑经验（`lessons/`）、SQLite v6 缓冲区、晨报摘要、OpenViking 历史索引、本地向量检索；对外暴露 `dshMemory` 服务与 `dsh-memory/day-rolled-over` 事件，零 `ds-bot` 依赖 |
| **`5quan/dsh-Go`（外部客户端）** | 手机 App（通过 `POST /api/bot` + `GET /api/bot/feed` 遥控连接） |

## 目录结构

```text
dsh-ctrl/
├── package.json                     # Monorepo 根工作区与统一验证脚本（npm run verify / bench:memory）
├── scripts/
│   ├── verify-all.mjs               # 双包构包、Lint、单测、PBT、跨包 E2E、离线评测与零耦合检查
│   └── test-cross-package.mjs       # 真实 Cordis 环境下双包联调 E2E 验证
├── packages/
│   ├── dsh-ctrl/                    # 上游 ds-bot (v0.3.6) 底座与 dsh-ctrl 定制扩展（package.name = "ds-bot"）
│   │   ├── index.js                 # 插件入口（在 MODULES 中挂载 ctrl 扩展）
│   │   └── src/
│   │       ├── client/ctrl/         # 自研前端模块（记忆治理 / 待我处理 / 工作流 / 决策卡 / 用量 / 时间线）
│   │       └── host/ctrl/           # 自研后端模块（与上游 ds-bot 代码隔离）
│   └── dsh-memory/                  # 独立平级记忆插件（零 ds-bot 依赖，固定 15 个工具）
│       ├── index.js
│       └── src/                     # store / buffer / card-store / entities / lessons / briefing / vector / service ...
├── deploy/                          # bot-dev 双插件联调配置说明
└── docs/                            # 架构、Spec、交接与路线图文档
```

## 快速入口

- **项目总说明书与目标架构**：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- **后续需求清单（P0–P3）**：[docs/ROADMAP.md](docs/ROADMAP.md)
- **上下文生命周期与检索回忆复盘**：[packages/dsh-memory/docs/CONTEXT_LIFECYCLE.md](packages/dsh-memory/docs/CONTEXT_LIFECYCLE.md)
- 开发流程与技术 Spec：[docs/SPEC.md](docs/SPEC.md)
- 交接与环境现场：[docs/HANDOFF.md](docs/HANDOFF.md)
- 本地联调与部署说明：[deploy/README.md](deploy/README.md)
- 已知问题记录：[docs/KNOWN_ISSUES.md](docs/KNOWN_ISSUES.md)
- 当前核心 Epic：[`5quan/dsh-ctrl#2`](https://github.com/5quan/dsh-ctrl/issues/2)
