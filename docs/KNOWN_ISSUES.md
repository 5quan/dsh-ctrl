# 已知问题与排查记录（Known Issues）

记录在搭建 **Linux 云服务器 / 本地 `bot-dev`（DSH + DS-Bot）+ `dsh-Go`（SSH 遥控）** 过程中定位到的问题、根因所在层及解决方案。（注：第 1–3 项源自早期 `dsh-Go` 远端搭建。）

---

## 1. Anthropic 兼容端点点击「获取模型」报 `找不到模型列表，检查 Base URL`

- **所属层级**：上游 API 协议层 + `dsh-Go` 客户端报错映射层
- **现象**：填写正确的 Anthropic 兼容 Base URL 和 API Key 后，点击「获取模型」提示 `找不到模型列表，检查 Base URL`。
- **根因**：
  1. 许多 Anthropic 兼容端点（如 DeepSeek `/anthropic` 及多数中转站）只实现了对话接口 `/v1/messages`，未实现 `GET /v1/models`，导致服务端返回 `HTTP 404`。
  2. `dsh-Go` 的 [`providers_state.dart`](../../dsh-Go/app/lib/state/providers_state.dart#L423) 将所有 `404` 统一映射为 `stateProviderModelsMissing`（“找不到模型列表，检查 Base URL”），未提示改用「手动添加」。
- **临时方案**：跳过「获取模型」，直接点模型卡片最下方的 **「手动添加」** 填入模型 ID 并保存。
- **当前状态**：已在个人 fork [`5quan/dsh-Go#1`](https://github.com/5quan/dsh-Go/pull/1) 合入修复。
- **上游 Issue**：[`ccch1mneyyy/dsh-Go#1607`](https://github.com/ccch1mneyyy/dsh-Go/issues/1607)

---

## 2. 保存自定义渠道时提示 `没能保存：没能完成，再试一次`

- **所属层级**：DSH 服务端配置层（Home Patch 保护机制）+ `dsh-Go` 报错映射层
- **现象**：手动添加模型后点「保存」，客户端弹出 `没能保存：没能完成，再试一次`。
- **根因**：
  1. 服务端 `$DSH_HOME/cordis.patch.yml`（压测遗留文件）硬编码了 `- id: llm-pi-ai` 和 `- id: agent-default-model`。DSH 的 `settings/mutate` 规则规定：被 home patch 覆盖的配置节拒绝客户端写入（见 [`features_api.dart`](../../dsh-Go/packages/dsh_client/lib/src/features_api.dart#L646-L648)）。
  2. `dsh-Go` 的 [`providers_state.dart`](../../dsh-Go/app/lib/state/providers_state.dart#L440) 未对该服务端拒绝错误做单独映射，兜底返回 `commonFailedTryAgain`。
- **服务端解决**：将 `$DSH_HOME/cordis.patch.yml` 备份为 `cordis.patch.yml.lab-bak`（`profiles/web/cordis.patch.yml` 同步备份并重置为 `[]`），重启 `ds-bot.service`。
- **当前状态**：`dsh-Go` 报错映射已在个人 fork [`5quan/dsh-Go#1`](https://github.com/5quan/dsh-Go/pull/1) 合入修复；服务端切记勿向 `cordis.patch.yml` 写入 `llm-pi-ai` / `agent-default-model`。
- **上游 Issue**：[`ccch1mneyyy/dsh-Go#1607`](https://github.com/ccch1mneyyy/dsh-Go/issues/1607)

---

## 3. `dsh-Go` 切换兼容协议时 Base URL 不会联动适配

- **所属层级**：`dsh-Go` 客户端表单交互层
- **现象**：在添加/编辑自定义模型渠道页面切换兼容协议（`OpenAI` / `Anthropic` / `Responses`）时，仅更新了 `_api` 和 `hintText`，已填的 `Base URL` 保持原样（如末尾 `/v1` 未去掉、已知端点未联动），需手动修改。
- **根因**：[`provider_form_page.dart`](../../dsh-Go/app/lib/ui/providers/provider_form_page.dart#L387-L391) 中 `SegmentedPill<ProviderApi>.onChanged` 仅调用 `setState(() => _api = v)`。
- **当前状态**：已在个人 fork [`5quan/dsh-Go#1`](https://github.com/5quan/dsh-Go/pull/1) 合入修复。
- **上游 Issue**：[`ccch1mneyyy/dsh-Go#1608`](https://github.com/ccch1mneyyy/dsh-Go/issues/1608)

---

## 4. Windows 本地 `bot-dev` 中 Worker 调用 `pwsh` 返回 `3221225794`（`0xC0000142`）

- **所属层级**：Windows 宿主桌面环境（MIC 完整性标签）× DSH Windows ACL 沙箱运行时（`@deepseek-ai/dsh-sandbox-windows-acl` + `@deepseek-ai/dsh-win32-process`）
- **现象**：2026-12-01 与 2026-12-05 本地 `bot-dev` 实机 E2E 期间，多次让 Worker 调用 `pwsh` 执行命令均直接返回退出码 `3221225794`（`STATUS_DLL_INIT_FAILED` / `0xC0000142`），而内置文件工具（`read` / `write` 等）工作正常。
- **根因（2026-12-06 实机调试已证伪/证实）**：
  1. DSH Windows 沙箱通过 `CreateRestrictedToken`（`WRITE_RESTRICTED`）并将子进程 Token 完整性降至 **Low（`S-1-16-4096`）**，同时 `spawnPipedProcess` 传入 `STARTUPINFOW.lpDesktop = null` 继承父进程桌面。
  2. 当 `dsh --profile bot-dev web` 从代理/无头执行桌面（如 `WinSta0\exebox-*`）拉起时，该桌面**没有 Low Mandatory Label**（默认 Medium `NO_WRITE_UP`）。所有在初始化阶段加载 `user32.dll` → `imm32.dll` 的 Low 完整性子进程（`pwsh.exe`、`powershell.exe`、`node.exe`、`whoami.exe`）都会被 Windows MIC 拒绝访问桌面，导致 `DllMain` 失败并退出 `0xC0000142`；而纯控制台 `cmd.exe`（不加载 `user32.dll`）及进程内文件工具不受影响。
  3. **实机验证对照**：在完全相同的 `WRITE_RESTRICTED` + Low Token 下，`lpDesktop = null`（继承 `exebox-*`）返回 `0xC0000142`，而指定用户交互桌面 `WinSta0\Default`（携带 `S:(ML;;NW;;;LW)`）可正常执行 `pwsh.exe`（精确返回脚本退出码）。
  4. **补充说明（`workspace-write` 权限前提）**：在 `workspace-write` 模式下，`@deepseek-ai/dsh-sandbox-windows-acl` 的 `grantWrite`（`SetNamedSecurityInfoW`）需要当前用户对工作区目录拥有 `WRITE_OWNER` / 完全控制 `(F)` 权限以写入 SACL Low 标签；若目录仅有 `Authenticated Users:(M)`，则会报 `SetNamedSecurityInfoW failed (Win32 5)` 并以 `127` 退出（可交由 DSH 内置 `diagnose-windows-sandbox-acl` 技能修复）。
- **规避与操作规范**：
  - 严禁修改 `node_modules/@deepseek-ai/dsh` 源码；
  - 启动本地 `bot-dev` 或 `#19` 家机常驻服务时，**必须从普通交互式桌面终端（`WinSta0\Default`）或交互登录态计划任务启动**，避免在无头代理桌面（`exebox-*`）或无交互桌面的 Session-0 服务中启动需要执行 `pwsh` 的 DSH 实例。
- **当前状态**：已定位根因（属宿主桌面环境与 DSH Windows 沙箱交互边界，无需改动 DSH 核心源码）。
