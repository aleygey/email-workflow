# 安装、运行与故障排查

这份文档面向实际运行。架构取舍与无损迁移分别见 [`full-design.md`](full-design.md) 和 [`legacy-win-console-baseline.md`](legacy-win-console-baseline.md)。

## 1. 运行前提

- Core/MCP：Node.js 24 或更高版本。
- Outlook connector：Windows x64、经典版桌面 Outlook、已配置并能正常打开的 Outlook profile。
- OpenCode：能执行 `opencode serve`，默认地址 `http://127.0.0.1:4096`。

经典 Outlook 与 connector 必须运行在同一个已登录 Windows 用户会话中。connector 不是 Windows Service，因为 Outlook COM 自动化不能可靠地在无桌面的服务会话中工作。

## 2. 初始化 Core 密钥

从 GitHub Release 下载 runtime zip 并解压。**在启动 OpenCode 之前**，先在解压目录初始化：

```powershell
node dist/src/cli.js init --output .env
```

`init` 会生成 `.env`、32 字节随机 `MAILFLOW_API_TOKEN` 和另一套不同的 `MAILFLOW_CONNECTOR_TOKEN`，且默认不会覆盖已有文件。Core 启动时强制两者非空、不同、UTF-8 编码各自至少 32 字节，并拒绝示例中的公开 `replace-...` 占位符。

MCP 使用 API 侧凭据，不使用 connector 凭据。把 API token 放进将要启动 OpenCode 的进程环境，不能写入 OpenCode JSON：

```powershell
$env:MAILFLOW_MCP_TOKEN = "<复制 .env 中 MAILFLOW_API_TOKEN 的值>"
```

`MAILFLOW_CONNECTOR_TOKEN` 只复制到 connector 配置。不要把任一 token 提交到仓库、Issue、日志或截图。

## 3. 合并安全 agent/MCP 配置，再启动 OpenCode

将 runtime 中 [`../examples/opencode-mailflow-complete.json`](../examples/opencode-mailflow-complete.json) 的两个顶层成员合并进已有 OpenCode 配置：

- 合并 `agent.mailflow-email`；
- 合并 `mcp.mailflow`；
- 保留原有 provider、model、agent、plugin 和其他 MCP。

不要复制整个示例去覆盖现有 `opencode.json`/`opencode.jsonc`。runtime zip 用户还要把 `mcp.mailflow.command` 改成本机绝对路径：

```jsonc
"command": ["node", "C:\\Mailflow\\email-workflow\\dist\\src\\mcp\\cli.js"]
```

示例通过 `{env:MAILFLOW_MCP_TOKEN}` 取密钥，并把 Core 地址设为 `http://127.0.0.1:8798`。默认 `mailflow-email` agent 的有效权限是：

- 先建立 catch-all `*` deny 的 fail-closed 边界；
- 只允许 workspace 内 `read`、`glob`、`grep`、`list`，且任意目录层级的 `*.env`/`*.env.*` 显式 deny；
- 只允许 `mailflow_mail_search`、`mailflow_mail_get`、`mailflow_mail_list_attachments`、`mailflow_mail_get_run` 以及纯读取的兼容别名 `mailflow_outlook_search`、`mailflow_outlook_read`；
- 不允许附件导出、创建/修改草稿、申请发送、shell、写文件、网络或子任务工具。

从已设置 `MAILFLOW_MCP_TOKEN` 的同一个终端启动：

```powershell
opencode serve --hostname 127.0.0.1 --port 4096
```

Core 默认使用 `OPENCODE_MAILFLOW_AGENT=mailflow-email` 和 `OPENCODE_REQUIRE_SAFE_AGENT=true`。每次提交 prompt 前，它都会读取 `/agent` 并重新验证 agent 存在、可作为主 agent 使用、权限边界仍满足上面的白名单；缺失或变宽时任务 fail closed，绝不回退到默认 build agent。prompt 请求还会再次关闭副作用工具。

如果设置了 OpenCode server 密码，让 `.env` 中的 `OPENCODE_USERNAME` 和 `OPENCODE_PASSWORD` 与服务端配置一致。Core 使用 `POST /session` 创建会话，再使用 `POST /session/:id/prompt_async` 异步提交 prompt；OpenCode 短时不可用时，run 留在 SQLite 中按退避策略重试。

## 4. 启动 Core

检查 `.env` 中的 OpenCode 地址后启动：

```powershell
node --env-file=.env dist/src/cli.js serve
```

`OPENCODE_URL` 只接受 loopback HTTP 或 HTTPS；远程明文 HTTP 默认被拒绝。默认管理页为 `http://127.0.0.1:8798`。浏览器第一次打开时，在“设置”中填写 `MAILFLOW_API_TOKEN`；token 只保存在当前浏览器的 localStorage。

所有有请求体的 Core API 请求必须带 `Content-Type: application/json`（或 `application/*+json`），否则返回 `415`。`MAILFLOW_ALLOW_UNAUTHENTICATED_LOOPBACK=1`、`OPENCODE_ALLOW_INSECURE_REMOTE=1`、`OPENCODE_REQUIRE_SAFE_AGENT=false` 只允许用于隔离的本地开发诊断，不能用于真实邮件。

源码开发方式：

```bash
npm ci
npm run check
npm run dev
```

## 5. 安装 Outlook Classic connector

从 Release 下载 `outlook-classic-win-x64.zip` 并解压。复制包内 `connector.example.json` 到：

```text
%LOCALAPPDATA%\Mailflow\OutlookConnector\connector.json
```

按包内示例设置唯一 `connectorId`、`coreBaseUrl=http://127.0.0.1:8798`、与 `.env` 完全相同的 `MAILFLOW_CONNECTOR_TOKEN` 以及需要接入的邮箱/文件夹，然后运行：

```powershell
.\mailflow-outlook-connector.exe
```

也可以显式指定配置：

```powershell
.\mailflow-outlook-connector.exe --config C:\Mailflow\connector.json
```

连接器状态与诊断数据默认位于 `%LOCALAPPDATA%\Mailflow\OutlookConnector\state`。MCP 使用 stdio，标准输出只承载 JSON-RPC，诊断日志写入标准错误；可用 `opencode mcp list` 检查注册状态。

## 6. 首次规则验证

1. 打开管理页并进入“规则”。
2. 新建一条规则，保持关闭。
3. 使用“测试匹配”粘贴一封示例邮件，确认匹配原因和渲染后的 prompt。
4. 启动 OpenCode 与 connector，先在“手动触发”中运行一封测试邮件。
5. 确认 OpenCode 会话标题、prompt 的数据边界、run 审计均正确。
6. 再启用自动规则。

回复类规则采用严格的两阶段流程：

1. AI 结果先进入 Core draft，随后同步到 Outlook；只有 connector 返回 Outlook locator 和规范化内容哈希后，管理页才显示待审批。
2. 用户点击批准后，Core 绑定当前 draft 版本/正文哈希，connector 在发送前再校验 Outlook 草稿的主题、To/Cc/Bcc 和正文规范化哈希。

如果用户在审批界面编辑正文，当前 pending approval 会立即变为 `invalidated`，Core 排队执行 `draft.update`；Outlook 同步成功后才创建一条新 approval，用户必须重新点击批准。若用户在 Outlook 里直接改了主题、收件人或正文，发送前哈希不匹配，旧审批不能发送这份新稿。拒绝不会发送。

## 7. 备份与恢复

在 Core 停止写入后备份整个 `MAILFLOW_DATA_DIR`。至少包含 SQLite 主文件以及可能存在的 `-wal`、`-shm` 文件。恢复时使用相同或更高版本的 Mailflow，启动后 migration 会自动向前执行。

不要只复制正在高负载写入的 `.db` 文件。在线备份应使用 SQLite backup API；首版最稳妥的方法是先停止 Core，再复制整个数据目录。

v0.1.0 不会自动清理 SQLite 中的邮件正文、原始 JSON、run、审批或审计记录。`.data` 必须位于专用用户可读的目录并配合全盘加密；备份也按同等敏感级别保存。上线前由运维方确定停机归档与删除周期，只接入规则真正需要的邮箱和文件夹。默认自动 agent 还可读取所选 workspace 以及 Core token 可见的其他邮件；需要严格项目/邮箱隔离时，为规则拆分专用 Core 实例与 token，并关闭不必要的 `mail_search`/`mail_get` allow。

## 8. `win-console` 迁移与回滚

导入命令默认 dry-run，不会修改目标 Core：

```powershell
node dist/src/legacy/cli.js `
  --rules C:\path\to\rules.json `
  --state C:\path\to\mailflow-state.json `
  --dry-run `
  --report C:\path\to\mailflow-migration-report.json
```

`--rules` 和 `--state` 必须同时提供。检查生成的 report 后，再用同一对源文件显式执行：

```powershell
node dist/src/legacy/cli.js `
  --rules C:\path\to\rules.json `
  --state C:\path\to\mailflow-state.json `
  --apply `
  --report C:\path\to\mailflow-migration-applied.json
```

迁移期间只允许旧触发器或新 connector 中的一方启用，避免双触发。回滚时禁用新规则/connector，恢复旧 `pollSeconds`；原仓库、旧状态和旧工具没有被删除。

## 9. 常见故障

### 管理页显示 Core 离线

- 检查 `http://127.0.0.1:8798/v1/health`。
- 确认端口未被占用，`.env` 的 `MAILFLOW_HOST`/`MAILFLOW_PORT` 正确。
- 确认已先运行 `node dist/src/cli.js init --output .env`，两个 token 均非空且不同。
- 非 health API 返回 401 时，在管理页重新保存 API token。

### Connector 未上报邮件

- 确认使用经典版 Outlook，不是“新 Outlook”。
- 确认 Outlook 已打开正确 profile，connector 与 Outlook 属于同一个 Windows 用户。
- 查看 connector `state\connector.log` 与管理页中的 connector 状态/最近错误。
- 检查 connector token 是否与 Core 匹配，配置的文件夹路径是否存在。

### Run 一直处于 retry_wait

- 先访问 OpenCode server 的健康/文档地址，确认端口和 Basic Auth。
- 确认 OpenCode 是从设置了 `MAILFLOW_MCP_TOKEN` 的环境启动，且 `opencode mcp list` 能看到 mailflow。
- 查看错误是否为 safe agent 校验失败；不要关闭 `OPENCODE_REQUIRE_SAFE_AGENT`，应重新合并示例中的 `mailflow-email` 并收紧权限。
- 查看 run 的最近 attempt 和结构化错误码。
- 修复后使用管理页“重试”；幂等键会阻止重复创建同一邮件/规则版本的 run。

### API 返回 415

写请求必须发送 JSON object，并带 `Content-Type: application/json`。不要使用 `text/plain`、表单或省略 Content-Type。

### OpenCode URL 被拒绝

`http://127.0.0.1:*`、`http://localhost:*` 和 `http://[::1]:*` 可直接用于本机；其他主机必须使用 HTTPS。不要用 `OPENCODE_ALLOW_INSECURE_REMOTE=1` 绕过真实邮件环境的传输保护。

### 邮件已经发送但状态未知

不要直接重复发送。Core 会在约 5 秒、30 秒、2 分钟、10 分钟和 30 分钟后各做一次 Outlook reconciliation；5 次后仍不明确就保持 `send_unknown`，不会形成热循环，也不会自动创建第二个发送命令。

管理台的 run 操作提供三种显式选择：

- “检查 Outlook”：只查询草稿、已发送邮件和 send journal；
- “确认已发送”：仅在你已从 Outlook/收件人处确认后使用，connector 会持久化该人工判定；
- “确认未发送”：connector 必须确认草稿仍存在（或明确返回可恢复的未发送结果），Core 才作废旧批准并生成全新审批；若原草稿不在，会先重建并同步，再出现新审批。

“确认未发送”不是重发。你仍要重新查看草稿、再次点击批准，才会产生新的 `draft.send`。也可用带 API token 的 `GET /v1/runs/:id/reconcile` 查看历史，或向同一路径 `POST {"resolution":"inspect|sent|not-sent"}`；重复请求应提供相同 `Idempotency-Key`。

## 10. 端口与网络

| 组件 | 默认地址 | 方向 |
| --- | --- | --- |
| Mailflow Core | `127.0.0.1:8798` | 管理页/MCP/connector 访问 |
| OpenCode server | `127.0.0.1:4096` | Core 访问 |
| Outlook connector | 无独立公共 API | 通过鉴权契约连接 Core |

跨机器部署要求 HTTPS、独立 secret、来源限制和反向代理。不要直接把 Core 或 OpenCode 暴露到公网。
