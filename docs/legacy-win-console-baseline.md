# `win-console` 兼容基线

本文锁定新 `email-workflow` 不得丢失的旧行为。它不是让新项目继续复制旧实现，而是迁移和验收的合同。

参考仓库：[aleygey/win-console](https://github.com/aleygey/win-console)
本次核对的 `main` commit：`a4a2e040c28f4d2b16b70a63e6ac11eb8d0d4fe8`
核对日期：2026-08-17

## 保护原则

1. 不修改或删除旧仓库源码。
2. 不原地改写旧 `rulesJson` 或 `mailflow-state.json`。
3. 新 importer 只读旧数据，并保存源哈希和原始快照。
4. 旧触发器停用前，新系统只能 shadow，不执行真实动作。
5. 任何切换步骤都必须能恢复旧 `pollSeconds` 并回退。
6. 非邮件模块继续留在 `win-console`，不属于本次抽取范围。

## 必须保留的邮件行为

### 规则与触发

- Outlook 文件夹选择，包括中文文件夹路径。
- `fromContains`。
- `subjectContains`。
- `subjectRegex`，兼容 JavaScript 正则语义。
- `unreadOnly`。
- `notify`。
- `trigger-session`。
- `ai-review-reply`。
- 新规则首次启用只建立历史 baseline。
- 预览匹配。
- 立即扫描/force scan。
- `maxPerScan`/限流。
- 每规则去重。
- 扫描不重叠。

### Prompt 与 Session

- 每封邮件新建 session。
- 指定旧 `sessionId` 的专用/pinned session。
- 每条规则选择 model。
- 原自定义 prompt 文本。
- `{subject}`、`{from}`、`{received}`、`{body}` 占位符。
- 标题、发件人、时间、正文和附件的 include 开关。
- 默认前四项开启、附件关闭。
- OpenCode 派发超时不能阻塞后续任务。

### Outlook 操作

- 搜索收件箱。
- 通过 EntryID 读取完整邮件。
- 通过文件夹 + 主题查找邮件。
- 查看 conversation history。
- 列出附件名称和大小。
- 导出附件给 Windows/WSL agent。
- 附件失败不阻断正文任务。
- Reply 和 ReplyAll。
- 保存到 Outlook 草稿箱。
- 人工批准后发送。
- 双击批准不能重复发送。
- Exchange X.500 发件人解析为真实 SMTP。
- 中文标题、发件人、正文和附件名不乱码。

### UI、API 与事件

- 规则编辑和文件夹选择。
- 预览匹配、立即处理。
- 待审批队列和草稿编辑。
- 批准、拒绝和历史错误。
- OpenCode session ID/入口。
- `mailflow:queued`。
- `mailflow:session`。
- `mailflow:sent`。
- 旧 HTTP mailflow routes 的兼容 facade。
- `outlook_search`、`outlook_read`、`outlook_attachments` 工具别名。

## 明确保留在旧仓库、暂不迁移的能力

- Spotlight 快速对话和全局热键。
- OpenCode 会话监控、权限和问题回答。
- Taskflow 与 Obsidian Kanban。
- Obsidian 插件。
- 桌面通知通用能力。
- 剪贴板图片。
- 经验库/playbook。
- 外部 Capability 注册平台。
- Electron 托盘与通用控制台。

“暂不迁移”不等于删除。新邮件服务可通过 WinConsole Adapter 继续使用其中的通知、面板和 MCP 汇聚能力。

## 允许替换的旧实现

以下实现可被替换，因为功能由新方案等价或更可靠地保留：

- 15 秒轮询作为唯一新邮件触发方式。
- 每次操作启动 `powershell.exe` 和新 COM 对象。
- 单个 `mailflow.ts` 同时承载规则、队列、OpenCode、HTTP、MCP 和发送。
- `mailflow-state.json` 作为唯一可靠状态。
- 内存 `scanChain` 作为并发控制。
- 固定 `D:\wsl-tmp`。
- 全网卡无统一鉴权。
- 整段 `rulesJson` 作为唯一规则 UI。
- 无效正则被静默忽略。
- `/clear` 删除可审计历史。
- 崩溃后的 `sending` 无法判断是否已发送。

## 迁移最低验收

1. 同一组 fixture 在旧、新 matcher 中结果一致。
2. 导入规则不处理启用前已有邮件。
3. force scan 仍可处理用户确认的当前匹配邮件。
4. 同一事件重复 10 次只创建 1 个 run/session。
5. 旧 pinned session 规则继续同一个 session。
6. 旧 prompt 占位符渲染一致。
7. Exchange 内部发件人仍能按 SMTP 规则命中。
8. 旧 pending 草稿仍可编辑、批准、拒绝。
9. 迁移时 `sending` 项进入 `send_unknown`，不自动重发。
10. 旧 MCP 工具调用仍能工作。
11. 原非邮件功能不受影响。
12. 停新系统、恢复旧 polling 后能继续运行。

## 与完整方案的关系

- 完整产品、系统和实施设计：[full-design.md](full-design.md)
- 原有高层技术边界：[architecture.md](architecture.md)
