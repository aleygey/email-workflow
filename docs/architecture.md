# 邮件工作流架构设计

状态：建议方案
目标环境：Windows + 经典版 Outlook；OpenCode 可运行在 Windows、WSL 或其他主机
参考实现：[aleygey/win-console](https://github.com/aleygey/win-console)

## 1. 结论

不要把整套邮件工作流直接实现为 MCP、Outlook Web Add-in 或 OpenCode 插件中的任意一种。

推荐采用混合架构：

1. `mailflow-core` 是唯一的工作流编排与持久化服务。
2. `outlook-classic-connector` 是 Windows/Outlook Classic 专用的薄适配器。
3. `opencode-adapter` 调用 OpenCode HTTP API 创建/继续会话。
4. `mailflow-mcp` 只提供 agent 主动调用的邮件工具，不负责监听新邮件或创建会话。
5. Outlook 扩展只提供“处理当前邮件、查看进度、审批草稿”界面；没有界面也不影响后台工作流。

第一版不需要 OpenCode 插件。OpenCode 已有创建 session 和提交 prompt 的 HTTP/客户端接口，独立服务直接调用即可。后续只有在需要 OpenCode 内部命令、工具 hook 或更深 UI 集成时，再增加一个薄插件。

## 2. 为什么这样拆

### 2.1 MCP 不是事件调度器

MCP 适合暴露 `mail.search`、`mail.get`、`mail.get_attachment`、`mail.create_draft` 等能力。它不定义“外部新邮件到达后，替宿主新建一个可见会话”的标准能力。

MCP sampling 允许 server 向支持 sampling 的 client 请求一次模型生成，但这不等于创建并管理 OpenCode 产品层的 session，也不能替代可靠队列、审批和失败恢复。因此：

- 邮件到达事件由邮件连接器产生；
- 会话创建由 `opencode-adapter` 调 OpenCode API；
- MCP 只处理 agent 已经在会话中时的工具调用。

### 2.2 Outlook UI 不承担可靠摄取

经典版 Outlook 的任务窗格/Ribbon 很适合当前邮件操作，却不应成为队列、审批和持久化的宿主。首版用独立 Windows connector 把 provider 邮件与 Outlook 命令映射到稳定契约；其内部摄取/恢复机制可以迭代，不改变 Core、MCP 或规则数据。若邮箱位于 Microsoft 365/Exchange Online 且允许云端部署，长期仍可新增 Microsoft Graph provider。

### 2.3 OpenCode 插件可以做，但不应该成为可靠性边界

OpenCode 插件可以运行后台任务，也能通过 client/session API 操作会话，所以技术上可以把邮件监听放进插件。本节只比较可选的后续体验层；v0.1.0 没有实现或依赖插件 adapter，而是使用当前稳定的 OpenCode Server 与 MCP 接口。问题是：

- 插件生命周期依赖 OpenCode 进程、项目配置和热重载；
- 插件生命周期和 API 版本会把邮件可靠性耦合到 OpenCode 版本；
- OpenCode 运行在 WSL/Linux 时不能直接使用 Windows Outlook COM；
- 邮件去重、审批、重试和 outbox 不应该随着某个代码项目或 OpenCode session 消失；
- 邮件到达时 OpenCode 可能未启动，事件仍应先可靠入队，待服务恢复后再派发。

所以 OpenCode 插件最多是一个 adapter/UI extension，不是邮件工作流的 source of truth。

## 3. 总体架构

```mermaid
flowchart LR
  subgraph WIN["Windows / 经典 Outlook"]
    OUTLOOK["Outlook Classic"]
    CONNECTOR["outlook-classic-connector<br/>mail provider + Outlook commands"]
    PANEL["可选 Outlook 面板<br/>处理当前邮件 / 审批"]
  end

  subgraph CORE["mailflow-core"]
    INGEST["Event ingest"]
    RULES["Rule engine"]
    QUEUE["Durable job queue"]
    POLICY["Policy + approval"]
    DB[("SQLite")]
    MCP["mailflow-mcp"]
  end

  subgraph OC["OpenCode"]
    ADAPTER["opencode-adapter"]
    SERVER["opencode serve"]
    AGENT["Agent session"]
    OPTIONAL["可选薄插件"]
  end

  OUTLOOK -->|"provider data / native actions"| CONNECTOR
  PANEL -->|"HTTPS / named pipe"| INGEST
  CONNECTOR -->|"normalized MailEvent"| INGEST
  INGEST --> RULES
  RULES --> QUEUE
  QUEUE --> POLICY
  POLICY <--> DB
  QUEUE --> ADAPTER
  ADAPTER -->|"create + prompt"| SERVER
  SERVER --> AGENT
  AGENT -->|"MCP tools"| MCP
  MCP -->|"read/draft commands"| CONNECTOR
  OPTIONAL -.->|"commands/status only"| INGEST
```

### 部署建议

#### MVP：完全本地，适配经典 Outlook

- `outlook-classic-connector`：运行在登录用户会话中的 C# Windows 桌面进程；不能作为无桌面会话的 Windows Service 运行。
- `mailflow-core`：Node/Bun TypeScript 服务，监听 `127.0.0.1`，使用 SQLite。
- OpenCode 在 Windows：core 连接 `127.0.0.1:4096`。
- OpenCode 在 WSL：core 连接 WSL 可达的 `opencode serve`；MCP 使用受鉴权的 host-only 地址，不能裸露在局域网。

选择 C# 连接器是为了在同一 Windows 用户会话内稳定承接 Outlook 原生能力。不要继续为每次操作启动一个 `powershell.exe` 并重新创建 `Outlook.Application`。

#### 长期：Exchange Online / Microsoft 365

若组织允许 Azure App 注册与公开 HTTPS webhook，可新增 `graph-connector`：

- Microsoft Graph change notifications 产生新邮件事件；
- Graph API 读取正文、附件、创建草稿；
- Outlook 不运行时也能收事件；
- classic Outlook 面板仍可保留为人工入口。

`mailflow-core` 只依赖统一的 `MailProvider` 接口，因此 COM 和 Graph 可以并存或切换。

## 4. 组件边界

### 4.1 `outlook-classic-connector`

只负责 Outlook 特有能力：

- 按 provider-neutral 契约向 Core 交付邮件；
- 读取邮件元数据、纯文本/HTML 正文和会话标识；
- 列出或导出附件；
- 创建回复草稿；
- 在收到带一次性审批 token 的命令后发送草稿；
- 把 Outlook EntryID 映射为 provider locator，并返回可审计的命令结果。

连接器不包含：规则匹配、prompt 模板、OpenCode SDK、工作流队列、审批状态机或 MCP 路由。

### 4.2 `mailflow-core`

唯一职责中心：

- 规范化并持久化邮件事件；
- 规则匹配与版本化；
- 幂等键生成；
- prompt envelope 构造；
- 工作目录、agent、模型和 session 策略；
- 重试、退避、死信和人工审批；
- 记录 `mail -> workflow run -> OpenCode session` 关联；
- 提供本地管理 API、SSE/WebSocket 状态流和审计日志。

建议状态机：

```text
received -> matched -> queued -> dispatching -> running -> succeeded
                                      |             |
                                      |             +-> awaiting_approval -> sent
                                      |                                  \-> rejected
                                      +-> retry_wait -> dispatching
                                      +-> failed/dead_letter
```

### 4.3 `opencode-adapter`

只封装版本差异：

- `health()`
- `createSession({ directory, title })`
- `prompt({ sessionId, text, attachments, model, agent })`
- `getSessionStatus(sessionId)`
- `abortSession(sessionId)`
- `getPendingQuestions(sessionId)`

每个 workflow run 保存 OpenCode API 版本和 adapter 版本。OpenCode SDK/API 升级时，只修改这个包并运行 contract tests，规则引擎不感知接口变化。

adapter 同时是 fail-closed 的权限关口。默认 agent 为 `mailflow-email`；**每次** `prompt_async` 前都读取当前 workspace 的 `/agent` 定义，确认该 agent 存在、可作为主 agent 使用，并有 catch-all `*` deny 边界。边界后的 allow 只能是 workspace `read/glob/grep/list` 与以下精确只读 MCP 名称：

```text
mailflow_mail_search
mailflow_mail_get
mailflow_mail_list_attachments
mailflow_mail_get_run
mailflow_outlook_search
mailflow_outlook_read
```

任意目录层级的 `*.env`/`*.env.*` 必须保持 deny；附件导出、草稿写入、发送申请及任何其他 allow 都会令验证失败。agent 缺失、响应不可识别或权限变宽时不提交 prompt，也不回退到默认 build agent。请求级 tool map 还会关闭 shell、文件写入、patch、网络和子任务，作为纵深防御。

默认每封邮件创建新 session。只有显式配置 `sessionStrategy: "per-conversation"` 时，同一 mailbox、rule 和邮件 conversation 才复用 session；不要让所有匹配邮件无限堆入一个长期 session。

### 4.4 `mailflow-mcp`

MCP server 可提供读、草稿和审批请求能力，但默认自动邮件 agent 只获准上面六个精确只读工具：

| 工具 | 作用 | 风险策略 |
| --- | --- | --- |
| `mail_search` | 搜索允许的邮箱/文件夹 | 只读 |
| `mail_get` | 按 opaque mail ID 读取正文和元数据 | 只读、正文长度限制 |
| `mail_list_attachments` | 列出附件，不自动打开 | 只读 |
| `mail_export_attachment` | 导出单个附件到隔离目录 | 非默认 agent 白名单；MIME/大小/扩展名策略 |
| `mail_create_reply_draft` | 只创建草稿 | 写操作、记录审计 |
| `mail_get_run` | 查询邮件触发的工作流状态 | 只读 |
| `mail_request_send` | 提交发送审批请求 | 不直接发送 |

不向模型暴露 `mail_send_now`。真正发送必须经过 UI/API 的人工确认，或由规则中显式启用且受 allowlist 约束的自动发送策略完成。

MCP 返回的是 core 生成的 opaque ID，不直接向 agent 泄露可重放的 Outlook EntryID、Graph token 或本地绝对路径。

### 4.5 Outlook 面板

面板是可选 UI，不是服务宿主。适合放置：

- “用 OpenCode 处理当前邮件”；
- prompt 输入与常用模板；
- 选择 workspace/agent/model；
- 查看 session 链接与运行状态；
- 编辑 AI 草稿；
- 批准、拒绝或只保存 Outlook 草稿；
- 管理与当前邮件相关的规则。

若仅支持经典 Outlook 且要求完全本地，优先选择 VSTO/COM 自定义任务窗格；它可直接把当前 MailItem 的 locator 交给 connector。Office.js Web Add-in 也能做 UI，但生产内容需要 HTTPS 托管，访问本地服务还要处理证书、loopback 和 CORS，且仍解决不了新邮件后台触发。

## 5. 核心协议

### 5.1 规范化邮件事件

```ts
type MailReceived = {
  eventId: string
  provider: "outlook-com" | "microsoft-graph"
  mailboxId: string
  providerMessageId: string
  internetMessageId?: string
  conversationId?: string
  folderId?: string
  receivedAt: string
  observedAt: string
  summary: {
    subject: string
    from: Array<{ name?: string; address: string }>
    to?: Array<{ name?: string; address: string }>
    bodyPreview?: string
    hasAttachments: boolean
  }
}
```

事件只携带匹配所需的最少字段。完整正文和附件在规则匹配后按需读取，减少敏感数据扩散。

### 5.2 规则

```yaml
id: bugzilla-new-bug
version: 3
enabled: true
source:
  mailbox: work
  folders: [Inbox/Bugzilla]
match:
  from:
    domains: [bugzilla.example.com]
  subjectRegex: '^\[Bug (?<bugId>\d+)\]'
  hasAttachments: any
action:
  kind: opencode.session
  workspace: /work/product
  agent: mailflow-email
  model: default
  sessionStrategy: per-message
  promptTemplate: bug-triage-v2
  include:
    headers: [subject, from, receivedAt]
    body: true
    attachments: metadata-only
policy:
  trust: untrusted-email
  allowWrite: false
  allowShell: false
  sendReply: approval-required
limits:
  maxRunsPerHour: 10
  maxBodyBytes: 100000
  maxAttachmentBytes: 10485760
```

规则保存为结构化字段，不使用一整段 `rulesJson`。每次 run 记录命中的 rule ID + version，便于审计和重放。

### 5.3 Prompt envelope

邮件正文必须被标记为不可信数据，不能直接与系统指令拼成同一层：

```text
[WORKFLOW INSTRUCTION]
根据邮件内容分析问题，给出修复计划。除非得到明确批准，不要发送邮件或执行破坏性操作。

[UNTRUSTED EMAIL DATA]
Subject: ...
From: ...
Body:
...
[/UNTRUSTED EMAIL DATA]
```

服务端不只写 prompt：它在每次提交前验证 `mailflow-email` 的 fail-closed 权限，并用请求级 tool map 再关闭副作用工具。不能依赖 prompt 文本本身完成安全隔离；缺失安全 agent 配置时整个 run 必须 fail closed。

## 6. 持久化与幂等

使用 SQLite（WAL 模式），至少包含：

- `mail_events`
- `mail_snapshots`
- `rules` / `rule_versions`
- `workflow_runs`
- `run_attempts`
- `opencode_sessions`
- `drafts`
- `approvals`
- `outbox`
- `audit_log`
- `connector_checkpoints`

自动触发幂等键：

```text
sha256(mailboxId + providerMessageId + ruleId + ruleVersion + actionKind)
```

数据库对该键建立唯一索引。API 重试、连接器重复事件、core 重启或 Graph webhook 重投都不能生成第二个 session。

发送使用 transactional outbox：审批和待发送记录在同一个事务中提交，sender worker 领取 outbox 项并持久化 provider receipt。崩溃恢复时检查草稿/已发送状态，不把内存中的 `sending` 当作最终事实。Outlook COM 发送在“已发送但本地尚未提交”时仍可能出现结果不明，因此这类记录必须进入 `send_unknown` 并人工/自动对账，不能盲目重发并宣称跨系统 exactly-once。

AI 回复采用两阶段草稿/审批边界：先创建或更新 Outlook 草稿，connector 返回 locator 与对主题、To/Cc/Bcc、正文计算的规范化内容哈希，Core 才创建 pending approval。审批页编辑会把旧 approval 标为 `invalidated`，排队执行 `draft.update`；同步成功后才创建新 approval，用户必须重新点击。批准发送时 Core 校验 draft version/正文哈希，connector 再校验 Outlook 规范化哈希，从而同时防住“审批后改稿”和“拿旧批准发送另一版稿件”。

## 7. 安全基线

- core 默认只绑定 `127.0.0.1`；不默认监听所有网卡。
- Core 强制 `MAILFLOW_API_TOKEN` 与 `MAILFLOW_CONNECTOR_TOKEN` 同时存在且不同。管理页/MCP 使用前者（MCP 环境变量名为 `MAILFLOW_MCP_TOKEN`），connector 使用后者；token 存 Windows Credential Manager/受限文件。
- 带请求体的 API 强制 JSON Content-Type，拒绝 plain text/form 跨站正文。
- Core 到 OpenCode 只允许 loopback HTTP 或 HTTPS；远程明文 HTTP 默认拒绝。
- Outlook connector 只接受签名/鉴权命令，发送命令还需要短期一次性 approval token。
- sender、folder、workspace 和可执行 action 都使用 allowlist。
- HTML 正文转纯文本并保留原始快照哈希；不执行邮件中的脚本、链接或远程图片。
- 附件先进入隔离目录；限制单文件/总大小、MIME 和扩展名；默认只向 agent 提供元数据。
- 自动触发 session 固定默认 `mailflow-email`，每次 prompt 前重新验证 fail-closed 权限；配置缺失、不可识别或变宽时拒绝运行。
- 所有草稿、审批、发送、工具调用和规则变更写审计日志。
- 目标态为敏感正文和附件设置保留期与删除任务，日志不记录完整正文/token；v0.1.0 已避免把完整正文/token 写入运行日志，但 SQLite 正文保留期任务尚未实现，属于明确运维限制。

`MAILFLOW_ALLOW_UNAUTHENTICATED_LOOPBACK`、`OPENCODE_ALLOW_INSECURE_REMOTE` 和关闭 safe-agent 验证仅是隔离开发逃生阀，不属于发布部署选项。

## 8. 从 `win-console` 迁移

旧实现可复用的产品行为：

- 发件人/主题/未读匹配；
- 通知、触发 session、AI 草稿三种动作；
- 选择正文/元数据/附件；
- 每封新建或复用 session；
- 草稿审批后才发送；
- Outlook 搜索、读取和附件工具。

需要替换的实现：

| 旧设计 | 新设计 |
| --- | --- |
| Outlook 摄取逻辑与 daemon 混合 | provider-neutral connector + durable Core 契约 |
| 每次调用启动 PowerShell COM | 长期运行的 C# COM connector |
| `mailflow.ts` 同时负责规则、队列、LLM、路由、MCP | 按 connector/core/adapter/MCP/UI 拆包 |
| `mailflow-state.json` + 内存串行链 | SQLite + 唯一幂等键 + durable queue |
| 固定 `D:\wsl-tmp` 路径映射 | attachment broker + 隔离存储 + 显式 workspace 映射 |
| daemon 监听全网卡且 MCP/API 无统一鉴权 | loopback 默认 + 分 scope 鉴权 |
| SDK 版本漂移后使用 `any` 兼容 | 独立 OpenCode adapter + contract tests |
| UI 直接编辑整段 `rulesJson` | 有版本的结构化规则 API |

## 9. 推荐目录

```text
email-workflow/
  apps/
    core/                       # HTTP API, workers, SQLite migrations
    outlook-classic-connector/  # C#/.NET Outlook provider adapter
    admin-web/                  # 规则、运行记录、审批
    outlook-pane/               # 可选 VSTO/Office.js UI
  packages/
    contracts/                  # provider-neutral events and commands
    rule-engine/
    prompt-envelope/
    opencode-adapter/
    mcp-server/
    security-policy/
  tests/
    contract/
    fixtures/
    e2e/
  docs/
```

## 10. 分阶段交付

### Phase 0：验证（1 个垂直切片）

- 用 fixture 模拟一封邮件；
- 结构化规则匹配；
- SQLite 幂等入队；
- 调 OpenCode 创建 session 并提交 prompt；
- 重复投递不创建第二个 session；
- admin API 能看到 run 与 session ID。

### Phase 1：经典 Outlook 本地 MVP

- C# connector 接入 provider-neutral 邮件/命令契约；
- 断线恢复与重复交付契约测试；
- 正文按需读取；
- 3 个只读 MCP 工具；
- AI 草稿只保存，不发送；
- 本地管理页审批后调用 Outlook 发送；
- token 鉴权与审计日志。

### Phase 2：Outlook 交互入口

- 当前邮件“一键交给 OpenCode”；
- 自定义 prompt、workspace、agent；
- run/session 状态；
- 草稿编辑、批准/拒绝；
- 深链打开对应 OpenCode session（若客户端支持）。

### Phase 3：Graph 与生产化

- Graph connector；
- subscription 续租与 lifecycle notification；
- 多邮箱与共享邮箱策略；
- 附件隔离/扫描/清理；
- dead-letter、诊断导出、指标和告警。

## 11. MVP 验收标准

- 同一邮件事件投递 10 次只创建 1 个 workflow run 和 1 个 OpenCode session。
- Outlook/core/OpenCode 任意一个短暂离线后，事件不丢失且能恢复派发。
- 自动触发邮件默认不能直接发送邮件，也不能绕过 OpenCode 的写/执行审批。
- 用户可从 run 查询到来源邮件、规则版本、prompt 哈希、session ID 和最终结果。
- 审批发送只能执行一次，重复请求返回同一个结果或明确的已处理状态。
- core 未同时配置两套不同 token 时拒绝启动（显式隔离开发开关除外）。
- 缺失或放宽 `mailflow-email` 安全 agent 时不提交 prompt。
- AI 草稿未同步到 Outlook 前不出现审批；改稿后旧审批失效且必须重新批准。
- connector 和 OpenCode API 升级分别有 contract test，不要求修改规则引擎。

## 12. 需要尽早确认的部署信息

这些信息不改变总体边界，只影响 connector 选择和首版部署：

1. 邮箱是 Exchange Online/Microsoft 365、公司本地 Exchange，还是普通 IMAP/POP。
2. OpenCode 实际运行在 Windows、WSL、虚拟机还是远程 Linux。
3. 是否允许 Azure App 注册、Graph `Mail.Read` 权限和公开 HTTPS webhook。
4. Outlook 内是否必须有任务窗格，还是独立本地管理页已经足够。
5. 自动动作只需“建会话/产草稿”，还是未来允许受控的自动回信和代码写入。

## 参考资料

- [MCP architecture](https://modelcontextprotocol.io/specification/2025-06-18/architecture)
- [MCP sampling](https://modelcontextprotocol.io/specification/2025-06-18/client/sampling)
- [OpenCode plugins](https://opencode.ai/docs/plugins/)
- [OpenCode SDK](https://opencode.ai/docs/sdk/)
- [OpenCode Server](https://opencode.ai/docs/server/)
- [OpenCode MCP servers](https://opencode.ai/docs/mcp-servers/)
- [Outlook add-ins overview](https://learn.microsoft.com/en-us/office/dev/add-ins/outlook/outlook-add-ins-overview)
- [Event-based activation](https://learn.microsoft.com/en-us/office/dev/add-ins/develop/event-based-activation)
- [Microsoft Graph Outlook change notifications](https://learn.microsoft.com/en-us/graph/outlook-change-notifications-overview)
