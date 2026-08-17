const state = {
  token: localStorage.getItem("mailflow-token") || "",
  runs: [],
  rules: [],
  approvals: [],
}

const $ = (selector) => document.querySelector(selector)
const $$ = (selector) => [...document.querySelectorAll(selector)]
const titles = {
  overview: "工作流总览",
  runs: "运行记录",
  rules: "自动规则",
  approvals: "待审批",
  manual: "手动触发",
  settings: "连接设置",
}

function headers(extra = {}) {
  return {
    "content-type": "application/json",
    ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
    ...extra,
  }
}

async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: headers(options.headers) })
  const text = await response.text()
  const body = text ? JSON.parse(text) : null
  if (!response.ok) throw new Error(body?.detail || body?.error?.message || body?.message || `HTTP ${response.status}`)
  return body
}

function notify(message, error = false) {
  const el = $("#notice")
  el.textContent = message
  el.classList.toggle("error", error)
  el.classList.remove("hidden")
  clearTimeout(notify.timer)
  notify.timer = setTimeout(() => el.classList.add("hidden"), 5000)
}

function showView(name) {
  $$(".view").forEach((view) => view.classList.toggle("active", view.id === `view-${name}`))
  $$("#nav button").forEach((button) => button.classList.toggle("active", button.dataset.view === name))
  $("#page-title").textContent = titles[name] || "Mailflow"
  if (name === "runs") loadRuns()
  if (name === "rules") loadRules()
  if (name === "approvals") loadApprovals()
  if (name === "settings") loadHealth()
}

function date(value) {
  if (!value) return "—"
  const number = typeof value === "number" && value < 10_000_000_000 ? value * 1000 : value
  return new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" }).format(new Date(number))
}

function badge(status) {
  const labels = {
    queued: "等待处理", dispatching: "正在派发", running: "正在运行", retry_wait: "等待重试",
    awaiting_approval: "待审批", succeeded: "已完成", sent: "已发送", failed: "失败",
    dead_letter: "需人工处理", send_unknown: "发送待确认", rejected: "已拒绝",
  }
  return `<span class="badge ${status || ""}">${labels[status] || status || "未知"}</span>`
}

function runActions(run) {
  if (["failed", "dead_letter"].includes(run.status)) {
    return `<button data-retry="${escapeHtml(run.id)}">重试</button>`
  }
  if (run.status !== "send_unknown") return ""
  return `<div class="run-actions">
    <button data-reconcile="${escapeHtml(run.id)}" data-resolution="inspect">检查 Outlook</button>
    <button data-reconcile="${escapeHtml(run.id)}" data-resolution="sent">确认已发送</button>
    <button data-reconcile="${escapeHtml(run.id)}" data-resolution="not-sent">确认未发送</button>
  </div>`
}

function isConnected(value) {
  if (typeof value === "string") return ["connected", "online", "ok", "healthy"].includes(value)
  return value?.ok ?? ["connected", "online", "ok", "healthy"].includes(value?.status)
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char])
}

async function loadHealth() {
  try {
    const health = await api("/v1/health")
    $("#live-dot").className = "dot ok"
    $("#live-label").textContent = "实时连接"
    let services = health.services || health.connections || {}
    try {
      const connections = await api("/v1/connections")
      services = {
        ...services,
        outlook: connections.outlook,
        opencode: connections.opencode,
      }
    } catch (error) {
      services = { ...services, diagnosticError: error.message }
    }
    for (const name of ["core", "outlook", "opencode"]) {
      const el = $(`[data-service="${name}"]`)
      const value = name === "core" ? true : isConnected(services[name])
      el.classList.toggle("ok", Boolean(value))
      el.classList.toggle("error", value === false)
    }
    $("#diagnostics").innerHTML = ["core", "outlook", "opencode"].map((name) => {
      const value = name === "core" ? true : isConnected(services[name])
      return `<div class="diag"><span>${name}</span><strong>${value ? "已连接" : "未连接"}</strong></div>`
    }).join("") + (services.diagnosticError ? `<small class="muted">${escapeHtml(services.diagnosticError)}</small>` : "")
  } catch (error) {
    $("#live-dot").className = "dot error"
    $("#live-label").textContent = "连接失败"
    $("#diagnostics").textContent = error.message
  }
}

async function loadRuns() {
  try {
    const data = await api("/v1/runs?limit=100")
    state.runs = data.items || data.runs || data || []
    const rows = state.runs.map((run) => `<tr>
      <td><strong>${escapeHtml(run.subject || run.title || run.mail_subject || run.id)}</strong><br><small class="muted">${escapeHtml(run.from || run.mail_from || run.id)}</small></td>
      <td>${escapeHtml(run.rule_name || run.ruleName || run.rule_id || "手动")}</td>
      <td>${badge(run.status)}</td>
      <td>${run.session_id || run.sessionId ? `<code>${escapeHtml(run.session_id || run.sessionId)}</code>` : "—"}</td>
      <td>${date(run.created_at || run.createdAt)}</td>
      <td>${runActions(run)}</td>
    </tr>`).join("")
    $("#runs-body").innerHTML = rows || '<tr><td colspan="6" class="empty">暂无运行记录</td></tr>'
    renderOverview()
  } catch (error) { notify(error.message, true) }
}

async function loadRules() {
  try {
    const data = await api("/v1/rules")
    state.rules = data.items || data.rules || data || []
    $("#rules-list").className = state.rules.length ? "list" : "empty"
    $("#rules-list").innerHTML = state.rules.map((rule) => `<div class="list-item">
      <div class="line"><strong>${escapeHtml(rule.name)}</strong><span>${rule.enabled ? "已启用" : "已停用"}</span></div>
      <small>${escapeHtml(rule.action?.kind || rule.action || "")} · ${escapeHtml(rule.match?.fromContains || rule.match?.subjectContains || "全部")}</small>
      <div class="line"><small>v${rule.version || rule.current_version || 1}</small><button data-toggle-rule="${escapeHtml(rule.id)}" data-enabled="${rule.enabled}">${rule.enabled ? "停用" : "启用"}</button></div>
    </div>`).join("") || "还没有规则"
  } catch (error) { notify(error.message, true) }
}

async function loadApprovals() {
  try {
    const data = await api("/v1/approvals?status=pending")
    state.approvals = data.items || data.approvals || data || []
    $("#approvals-list").className = state.approvals.length ? "" : "empty"
    $("#approvals-list").innerHTML = state.approvals.map((item) => `<div class="approval" data-approval="${escapeHtml(item.id)}">
      <div class="panel-head"><div><strong>${escapeHtml(item.subject || item.mail_subject || "邮件回复")}</strong><br><small class="muted">${escapeHtml(item.to || item.mail_from || "")}</small></div>${badge("awaiting_approval")}</div>
      <textarea data-draft>${escapeHtml(item.body || item.draft || "")}</textarea>
      <div class="approval-actions"><button data-reject="${escapeHtml(item.id)}">拒绝</button><button class="primary" data-approve="${escapeHtml(item.id)}">批准发送</button></div>
    </div>`).join("") || "没有待审批项目"
    renderOverview()
  } catch (error) { notify(error.message, true) }
}

function renderOverview() {
  const counts = (status) => state.runs.filter((run) => status.includes(run.status)).length
  $("#metric-queued").textContent = counts(["queued", "retry_wait"])
  $("#metric-running").textContent = counts(["dispatching", "running"])
  $("#metric-approvals").textContent = state.approvals.length
  const today = new Date().toDateString()
  $("#metric-completed").textContent = state.runs.filter((run) => ["succeeded", "sent"].includes(run.status) && new Date(run.updated_at || run.updatedAt || run.created_at).toDateString() === today).length
  $("#recent-runs").className = state.runs.length ? "list" : "empty"
  $("#recent-runs").innerHTML = state.runs.slice(0, 5).map((run) => `<div class="list-item"><div class="line"><strong>${escapeHtml(run.subject || run.title || run.id)}</strong>${badge(run.status)}</div><small>${date(run.created_at || run.createdAt)}</small></div>`).join("") || "暂无运行记录"
  $("#recent-approvals").className = state.approvals.length ? "list" : "empty"
  $("#recent-approvals").innerHTML = state.approvals.slice(0, 4).map((item) => `<div class="list-item"><strong>${escapeHtml(item.subject || "待审批回复")}</strong><small>${date(item.created_at || item.createdAt)}</small></div>`).join("") || "暂无待审批事项"
}

function ruleFromForm(form) {
  const data = new FormData(form)
  return {
    name: data.get("name"), enabled: false, folder: data.get("folder") || "",
    match: {
      fromContains: data.get("fromContains") || undefined,
      subjectContains: data.get("subjectContains") || undefined,
      subjectRegex: data.get("subjectRegex") || undefined,
      unreadOnly: data.get("unreadOnly") === "on",
    },
    action: {
      kind: data.get("action"),
      prompt: data.get("prompt"),
      workspace: data.get("workspace") || undefined,
      sessionStrategy: "per-message",
    },
    include: { subject: true, from: true, receivedAt: true, body: data.get("includeBody") === "on", attachments: data.get("includeAttachments") === "on" ? "metadata-only" : "none" },
    policy: { permissionProfile: "mail-untrusted", reply: "approval-required" },
  }
}

$("#nav").addEventListener("click", (event) => { const view = event.target.dataset.view; if (view) showView(view) })
document.addEventListener("click", async (event) => {
  const jump = event.target.dataset.jump
  if (jump) showView(jump)
  const retry = event.target.dataset.retry
  if (retry) { try { await api(`/v1/runs/${encodeURIComponent(retry)}/retry`, { method: "POST", body: "{}" }); notify("已重新排队"); loadRuns() } catch (error) { notify(error.message, true) } }
  const reconcile = event.target.dataset.reconcile
  if (reconcile) {
    const resolution = event.target.dataset.resolution || "inspect"
    const confirmed = resolution === "inspect" || window.confirm(
      resolution === "sent"
        ? "只有在你已经从 Outlook 或收件人处确认邮件确实发出时，才标记为已发送。继续吗？"
        : "确认 Outlook 中仍有未发送草稿或邮件确实未发出？系统会废弃旧批准并要求重新审批，绝不会自动重发。",
    )
    if (confirmed) {
      try {
        await api(`/v1/runs/${encodeURIComponent(reconcile)}/reconcile`, {
          method: "POST",
          headers: { "idempotency-key": crypto.randomUUID() },
          body: JSON.stringify({ resolution }),
        })
        notify(resolution === "inspect" ? "已请求 Outlook 检查发送状态" : "已提交人工判定，等待 Outlook connector 确认")
        loadRuns()
      } catch (error) { notify(error.message, true) }
    }
  }
  const toggle = event.target.dataset.toggleRule
  if (toggle) { try { const action = event.target.dataset.enabled === "true" ? "disable" : "enable"; await api(`/v1/rules/${encodeURIComponent(toggle)}/${action}`, { method: "POST", body: "{}" }); loadRules() } catch (error) { notify(error.message, true) } }
  const approve = event.target.dataset.approve
  if (approve) { try { const card = event.target.closest(".approval"); const body = card.querySelector("[data-draft]").value; const result = await api(`/v1/approvals/${encodeURIComponent(approve)}/approve`, { method: "POST", body: JSON.stringify({ body }) }); notify(result?.status === "syncing" ? "修改已同步到 Outlook；同步完成后请再次确认新版草稿" : "审批已提交，等待 Outlook 发送"); loadApprovals() } catch (error) { notify(error.message, true) } }
  const reject = event.target.dataset.reject
  if (reject) { try { await api(`/v1/approvals/${encodeURIComponent(reject)}/reject`, { method: "POST", body: "{}" }); notify("已拒绝草稿"); loadApprovals() } catch (error) { notify(error.message, true) } }
})

$("#rule-form").addEventListener("submit", async (event) => {
  event.preventDefault()
  try { await api("/v1/rules", { method: "POST", body: JSON.stringify(ruleFromForm(event.currentTarget)) }); event.currentTarget.reset(); notify("规则已保存为停用状态；测试后再启用"); loadRules() } catch (error) { notify(error.message, true) }
})
$("#preview-rule").addEventListener("click", async () => {
  try { const result = await api("/v1/rules/preview", { method: "POST", body: JSON.stringify({ rule: ruleFromForm($("#rule-form")) }) }); notify(`预览完成：${result.matched ?? result.matchedCount ?? 0} 封邮件会命中`) } catch (error) { notify(error.message, true) }
})
$("#manual-form").addEventListener("submit", async (event) => {
  event.preventDefault(); const data = new FormData(event.currentTarget)
  try {
    const result = await api(`/v1/mails/${encodeURIComponent(data.get("mailId"))}/dispatch`, { method: "POST", headers: { "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ prompt: data.get("prompt"), workspace: data.get("workspace") || undefined, sessionStrategy: data.get("sessionStrategy"), include: { body: true, attachments: "metadata-only" } }) })
    notify(`任务已创建：${result.runId || result.id}`); showView("runs")
  } catch (error) { notify(error.message, true) }
})
$("#token-form").addEventListener("submit", (event) => { event.preventDefault(); const token = new FormData(event.currentTarget).get("token"); localStorage.setItem("mailflow-token", token); state.token = token; notify("Token 已保存"); loadHealth() })
$("#refresh-runs").addEventListener("click", loadRuns)
$("#refresh-rules").addEventListener("click", loadRules)
$("#refresh-approvals").addEventListener("click", loadApprovals)
$("#test-connections").addEventListener("click", loadHealth)

if (state.token) $("#token-form [name=token]").value = state.token
Promise.all([loadHealth(), loadRuns(), loadRules(), loadApprovals()]).catch(() => {})
setInterval(() => { loadHealth(); loadRuns(); loadApprovals() }, 15000)
