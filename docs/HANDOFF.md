# 项目交接文档（2026-12-05）

> **定位**：让新会话在 1 分钟内对齐三仓基线、已完成里程碑、未关 Issue、本地测试命令与硬性红线，直接投入开发。  
> 完整架构见 [ARCHITECTURE.md](ARCHITECTURE.md)，需求拆解见 [ROADMAP.md](ROADMAP.md)，开发流程见 [SPEC.md](SPEC.md)。

---

## 1. 仓库架构基线（2026-12-11 单仓双包 Monorepo）

| 工作区 / 仓库 | 本地路径 | 职责与当前状态 |
|---|---|---|
| **`5quan/dsh-ctrl`（Monorepo 主仓）** | `D:\project\dsh-plguin\dsh-ctrl` | 包含独立双包：`packages/dsh-ctrl`（包名 `ds-bot`）+ `packages/dsh-memory`（零 `ds-bot` 依赖、15 工具）；已完成不变量 PBT（`#35`/`#43`）、SQLite v6 + 写穿缓存性能底座（`#36`/`#44`）及自研层去重（`#45`） |
| **`5quan/dsh-memory`（旧仓备份）** | `D:\project\dsh-plguin\dsh-memory` | 只读历史备份（完整提交记录已通过 `git subtree` 无损合入 `dsh-ctrl/packages/dsh-memory`） |
| **`5quan/dsh-Go`（移动端客户端）** | `D:\project\dsh-plguin\dsh-Go` | Flutter 客户端（通过 `POST /api/bot` + `GET /api/bot/feed` 接入），待多端联调 |

### 最近关键提交与实机验证基线
- `dsh-ctrl` `62fe147`（[`#29`](https://github.com/5quan/dsh-ctrl/issues/29) / PR `#30`）：修复真实 DSH 事件流中 `assignments.token_usage === 0`（兼容 `event.data.usage` 与 `stream` usage chunk，按 `(turn, step, attempt)` 去重并处理 `llm/retry-started`）。
- `dsh-ctrl` `075707c`（[`#27`](https://github.com/5quan/dsh-ctrl/issues/27) / PR `#28`）：修复真实 DSH `ctx.sessionTitle.rename` 同步调用 `.catch()` 报错，并增加 `ticket-queue.js` `onDead` 死信回调，dispatch 耗尽自动标 `dispatch_failed`、Ticket 转 `blocked` 并唤醒 `Chief`。
- `dsh-ctrl` `c0303d4` & `dsh-memory` `d47b25f`：屏蔽跨日换段合成 ack（`SYNTHETIC_ASSISTANT_ACKS`），跨日结保留尾部对话行并同步文档。
- **实机 `bot-dev` + 真实 LLM E2E 已验收通过的场景（12-01 & 12-05）**：
  1. 记忆写入、凭据脱敏拦截、缓冲区审核、Web 侧栏「待我处理」角标与手动日结；
  2. Worker 写文件 + `file_nonempty` 自动验收 `done` + Ticket 用量准确归因；
  3. 只读 Mandate 硬拦截转 `waiting_user`；
  4. `artifact://` 大输出落盘与 `artifact_read` 分段回读 + `memory_forget` 联动清理；
  5. `maxTokens` 熔断（触发 `report_status: 'circuit_broken'` 并阻止越限写盘）；
  6. 首次产出不达标自动打回重做 + Independent Reviewer 独立评审放行 `done`；
  7. `Deadline Watcher` 1 分钟到期测试：即将到期与逾期提醒精准触发且零重复刷屏。

---

## 2. 当前未关 Issue（按推荐推进顺序）

1. **按任务方向推荐模型 & 日结/做梦模型拆分**（需求已敲定，可直接拆 PR 实施）
   - [`5quan/dsh-ctrl#26`](https://github.com/5quan/dsh-ctrl/issues/26)：按任务方向模型推荐表、Worker/Reviewer 角色默认模型与面板配置
   - [`5quan/dsh-memory#19`](https://github.com/5quan/dsh-memory/issues/19)：拆分 `digest.llm` 与 `dream.llm` 独立模型配置（保留 `llm` 通用回退）
2. **家机常驻与多端联调（P3-3）**
   - [`5quan/dsh-ctrl#19`](https://github.com/5quan/dsh-ctrl/issues/19)：家机常驻部署、Cloudflare Tunnel 穿透与 `dsh-Go`/IM 多端联调（可顺手确认并关闭已修复的早期跟踪单 [`5quan/dsh-ctrl#1`](https://github.com/5quan/dsh-ctrl/issues/1)）
3. **上游 `ds-bot` 精准瘦身（P3-2）**
   - [`5quan/dsh-ctrl#18`](https://github.com/5quan/dsh-ctrl/issues/18)：集中清理确认不用的上游 `ds-bot` 模块与死代码
4. **Skill 体系与总控 Epic**
   - [`5quan/dsh-ctrl#24`](https://github.com/5quan/dsh-ctrl/issues/24)：Skill 体系设计与核心能力梳理（含定时任务等工作流规范）
   - [`5quan/dsh-ctrl#2`](https://github.com/5quan/dsh-ctrl/issues/2)：`[Epic]` Chief 个人助理总控单
5. **`dsh-memory` 远期优化**
   - [`5quan/dsh-memory#17`](https://github.com/5quan/dsh-memory/issues/17)：多 `scope` 场景下后台切日与 Dream 遍历 `ingest.includeScopes`
   - [`5quan/dsh-memory#16`](https://github.com/5quan/dsh-memory/issues/16)：可选本地向量检索优化（10 层遗忘零残留、增量同步性能与语义扩展）

---

## 3. 本地开发、构建与测试命令

> 运行环境为 Windows PowerShell 5.1（不支持 `&&`，请用 `; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`）。  
> ⚠️ **前端构建注意**：构建 `ds-bot` 前端请直接跑 `node scripts/build-client.mjs`（校验跑 `--check`），不要跑 `npm run build`（依赖未声明）。

- **一键全量验证**（在 Monorepo 根目录 `D:\project\dsh-plguin\dsh-ctrl`）：
  ```powershell
  npm run verify
  npm run bench:memory
  ```
- **单独调试 `packages/dsh-ctrl`**（注意前端打包校验用 `node scripts/build-client.mjs --check`，不要用 `npm run build`）：
  ```powershell
  Set-Location D:\project\dsh-plguin\dsh-ctrl\packages\dsh-ctrl
  npm run lint
  node scripts/build-client.mjs --check
  npm run test:ctrl
  ```
- **单独调试 `packages/dsh-memory`**：
  ```powershell
  Set-Location D:\project\dsh-plguin\dsh-ctrl\packages\dsh-memory
  npm test
  npm run eval:llm -- --dry-run
  ```
- **启动本地双插件联调（`bot-dev`）**：
  ```powershell
  dsh plugin --profile bot-dev add link:D:/project/dsh-plguin/dsh-ctrl/packages/dsh-ctrl
  dsh plugin --profile bot-dev add link:D:/project/dsh-plguin/dsh-ctrl/packages/dsh-memory
  dsh --profile bot-dev --no-open --port 3085
  ```
  启动后从标准输出获取带一次性 token 的访问链接（`http://127.0.0.1:3085/?token=...`），**切勿把 token 输出到文档、Issue 或聊天记录中**。

---

## 4. 已知环境现象与现场备注

1. **Windows `pwsh` 工具退出码 `3221225794`（`0xC0000142`）**：已定位根因（详见 [KNOWN_ISSUES.md](KNOWN_ISSUES.md) 第 4 节）。DSH Windows 沙箱将子进程降至 Low 完整性且继承父桌面；若在无头代理桌面（`WinSta0\exebox-*`，缺少 `S:(ML;;NW;;;LW)`）中启动 `dsh`，`pwsh` 加载 `user32.dll`/`imm32.dll` 会被 MIC 拒绝。**启动 `bot-dev` 或 `#19` 家机常驻实例时，请从普通交互桌面终端（`WinSta0\Default`）运行**即可恢复正常。
2. **窄屏 UI 细节**：约 `601x790` 窄视口展开左侧栏时，主聊天区左侧边缘略被遮挡；收起侧栏或桌面 `1280x860` 显示正常。
3. **测试现场遗留**：本机 `bot-dev` 侧栏「待我处理」里保留了 2 条 12-01 复测生成的待审记忆缓冲，留待用户自行确认或删除，勿擅自清空。

---

## 5. 新会话绝对红线（必守）

- 严禁修改 `node_modules/@deepseek-ai/dsh` 核心源码。
- 严禁向 `\$DSH_HOME/cordis.patch.yml` 写入 `llm-pi-ai` 或 `agent-default-model`（会导致客户端设置页保存被 home patch 拒绝）。
- 严禁修改或污染用户日常使用的 desktop profile（`~/.dsh/profiles/desktop`）。
- 保持 `dsh-memory` 零 `ds-bot` / `ticket` / `worker` 耦合，所有联动统一通过 `dshMemory` 服务与 `dsh-memory/day-rolled-over` 单向消费。
- 避免多个进程/会话同时操作同一 `bot-dev` 目录下的 `tickets.sqlite` 与 `state.lock`。
- 非单纯文档同步的逻辑改动，按 [SPEC.md](SPEC.md) 先确认或建立 Issue 再开分支提 PR。
