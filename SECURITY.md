# Security policy

## 支持范围

当前支持最新的 `0.1.x` 版本。安全问题请不要先开公开 Issue；请通过 GitHub 仓库所有者资料中的私下联系方式报告，并附复现步骤、影响范围和建议的临时缓解措施。

## 运行边界

- Core 默认只监听 `127.0.0.1`。只有确实需要 Windows/WSL 跨边界访问时才更改监听地址，并同时配置防火墙与 TLS 反向代理。
- `MAILFLOW_API_TOKEN` 和 `MAILFLOW_CONNECTOR_TOKEN` 是 Core 强制要求的两套独立凭据，必须同时存在、彼此不同，且每个 token 的 UTF-8 编码至少 32 字节。Core 会拒绝短 token 和示例中的公开 `replace-...` 占位符；请用 `mailflow init` 生成两套独立的 32 字节随机值（默认输出为 64 位十六进制）。MCP 的 `MAILFLOW_MCP_TOKEN` 取 API token 的值；connector 只能取 connector token。token 不应写进 OpenCode 配置、仓库、Issue、日志或截图。
- 所有带请求体的 Core API 调用都必须使用 `Content-Type: application/json`（或 `application/*+json`）；否则返回 `415`。这同时阻止浏览器用简单跨站正文绕过 JSON API 边界。
- Core 到 OpenCode 只允许 loopback HTTP 或 HTTPS；远程明文 HTTP 默认在创建 adapter 时拒绝，不能发送邮件内容或 Basic Auth 凭据。
- 邮件主题、正文、发件人名称和附件都属于不可信输入。它们会被包在明确的数据边界中，不能作为系统指令使用。
- 附件默认只向模型提供元数据。导出动作由 Outlook connector 执行，并受大小、扩展名和目标目录限制。
- 自动发送默认不可用。AI 回复必须先同步为 Outlook 草稿，Core 收到 locator 与内容哈希后才创建审批。在审批界面修改会令旧审批失效、下发 `draft.update`，待 Outlook 同步完成后创建新审批，用户必须重新点击批准。
- 发送前 connector 重新计算主题、To/Cc/Bcc 和正文的规范化哈希；任一字段被修改，旧批准对应的哈希就不匹配，发送会被拒绝。Core 同时校验草稿版本/正文哈希，不能用旧审批发送新稿。
- 发送结果不确定时，Core 将 run 标记为 `send_unknown`，只安排 5 次有界延迟 reconciliation。人工“确认未发送”也必须由 connector 返回 `resolved=true`，随后旧批准作废并生成一条全新待审批记录；任何核对路径都不能直接产生第二个 `draft.send`。

## OpenCode agent 边界

- 默认且推荐的 agent 是 `mailflow-email`；`OPENCODE_REQUIRE_SAFE_AGENT=true` 是发布默认值。
- 在**每次**向 OpenCode 提交 prompt 前，Core 都通过 `/agent` 读取该 workspace 的有效 agent 定义。agent 不存在、隐藏/仅 subagent、响应格式不可识别或权限不满足时，任务 fail closed，不会回退到 OpenCode 的默认 build agent。
- 允许的策略必须先建立 catch-all `*` deny 边界，随后只可列举 workspace 内 `read`、`glob`、`grep`、`list`，对任意目录层级的 `*.env`、`*.env.*` 保持显式 deny，并只允许 `mailflow_mail_search`、`mailflow_mail_get`、`mailflow_mail_list_attachments`、`mailflow_mail_get_run`、`mailflow_outlook_search`、`mailflow_outlook_read`。`mailflow_outlook_attachments` 可导出附件，不属于默认只读白名单；任何其他 allow 都会被 Core 拒绝。完整配置见 [`examples/opencode-mailflow-complete.json`](examples/opencode-mailflow-complete.json)。
- prompt 请求还会显式关闭 shell、编辑/写入、patch、子任务、网络搜索/抓取和 skill 工具。这是纵深防御；真正的授权边界仍是被 Core 验证的 agent 权限与 Core/MCP 的审批策略。
- OpenCode 配置示例必须**合并**到现有配置，不能覆盖原文件。`MAILFLOW_MCP_TOKEN` 通过启动 OpenCode 的环境传入，不能硬编码在 JSON。

## 当前数据范围与保留限制

- 默认 `mailflow-email` 是“只读但范围较宽”的 agent：它能读取规则所选 workspace，并能通过 `mail_search`/`mail_get` 查询当前 Core token 可见的邮件；v0.1.0 尚未实现每个 run 独立的 MCP capability。邮件中的 prompt injection 不能获得写入或发送权限，但仍可能诱导模型读取不相关的代码或邮件并把内容送入所配置的模型提供方。请为自动邮件规则使用专用、最小化的 workspace、邮箱/文件夹和模型账号；需要严格跨项目/跨邮箱隔离时，不要给自动 agent 开启这些广域读取工具，等待 per-run capability 后再启用。
- v0.1.0 会把规范化邮件正文、原始邮件 JSON、run、审批和审计数据明文保存在本机 SQLite；目前没有自动正文脱敏或数据库保留期清理任务。应依赖专用 Windows 用户、目录 ACL、全盘加密和受控备份保护 `.data`，并由运维方制定停机归档/删除周期。不要接入超出业务需要的邮箱和文件夹。

以下开关只用于无真实邮件/无真实凭据的隔离开发诊断：`MAILFLOW_ALLOW_UNAUTHENTICATED_LOOPBACK=1`、`OPENCODE_ALLOW_INSECURE_REMOTE=1`、`OPENCODE_REQUIRE_SAFE_AGENT=false`。它们不得出现在生产配置或处理真实邮件的测试环境。

## 密钥轮换

1. 暂停规则与 connector。
2. 生成新的 API token 和 connector token。
3. 先更新 Core，再更新 MCP 和 Outlook connector 配置。
4. 重启各进程，确认 `/v1/health`、connector heartbeat 与 MCP 初始化正常。
5. 删除旧 token，检查审计日志中是否存在异常认证失败。
