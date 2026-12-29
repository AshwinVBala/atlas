// Seyali Admin Console. Plain DOM, no build step: the console is served by the same process as its API.
const root = document.getElementById("root")
const KEY_STORAGE = "seyali-admin-key"
const DAY = 86_400_000

// ---------- helpers ----------

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value)
    else if (key === "value") node.value = value
    else if (key === "checked") node.checked = Boolean(value)
    else node.setAttribute(key, value === true ? "" : String(value))
  }
  return add(node, ...children)
}

function add(node, ...children) {
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

function toast(message, error = false) {
  const node = el("div", { class: error ? "toast error" : "toast", role: "status" }, message)
  document.body.append(node)
  setTimeout(() => node.remove(), error ? 6000 : 3000)
}

class ApiError extends Error {
  constructor(status, message, issues = []) {
    super(message)
    this.status = status
    this.issues = issues
  }
}

const api = (method, path, body) => request("/api/v1", method, path, body)
const staffApi = (method, path, body) => request("/staff/api", method, path, body)

async function request(base, method, path, body) {
  const headers = { "x-seyali-csrf": "1" }
  const key = sessionStorage.getItem(KEY_STORAGE)
  if (key) headers.authorization = `Bearer ${key}`
  if (body !== undefined) headers["content-type"] = "application/json"
  const response = await fetch(`${base}${path}`, { method, headers, credentials: "same-origin", body: body === undefined ? undefined : JSON.stringify(body) })
  if (response.status === 204) return null
  const type = response.headers.get("content-type") ?? ""
  const data = type.includes("json") ? await response.json() : await response.text()
  if (!response.ok) {
    const message = typeof data === "object" ? data.error + (data.issues ? `: ${data.issues.map((i) => `${i.path} ${i.message}`).join("; ")}` : "") : data
    throw new ApiError(response.status, message, typeof data === "object" && Array.isArray(data.issues) ? data.issues : [])
  }
  return data
}

async function act(work, done) {
  try {
    const result = await work()
    if (done) toast(done)
    await render()
    return result
  } catch (error) {
    toast(error.message, true)
  }
}

async function download(path, filename) {
  const headers = {}
  const key = sessionStorage.getItem(KEY_STORAGE)
  if (key) headers.authorization = `Bearer ${key}`
  const response = await fetch(`/api/v1${path}`, { headers, credentials: "same-origin" })
  if (!response.ok) return toast((await response.json()).error ?? "Export failed", true)
  const url = URL.createObjectURL(await response.blob())
  el("a", { href: url, download: filename }).click()
  URL.revokeObjectURL(url)
}

const lines = (text) => text.split("\n").map((line) => line.trim()).filter(Boolean)
const date = (ms) => (ms ? new Date(ms).toLocaleString() : "")
const usd = (value) => `$${Number(value ?? 0).toFixed(value && value < 1 ? 4 : 2)}`
const field = (label, control) => el("label", { class: "field" }, el("span", {}, label), el("div", {}, control))
const can = (permission) => state.permissions.has(permission)
const fixed = (key) => state.locked.has(key)
const internalOrg = () => !state.organization || state.organization.kind === "internal"
const keptExample = () => (internalOrg() ? "OpenAI keeps them for up to 30 days" : "some providers keep them for up to 30 days")
const unlocked = (patch) => Object.fromEntries(Object.entries(patch).filter(([key]) => !fixed(key)))
const lock = (permission) => (can(permission) ? null : el("div", { class: "locked" }, `Read only: changing this needs the ${permission} permission. An owner can grant it in Roles.`))

// ---------- state & routing ----------

const state = { me: null, permissions: new Set(), staff: null, locked: new Set() }

const PAGES = [
  { id: "overview", label: "Overview", permission: "analytics.read", render: overview },
  { id: "members", label: "Members", permission: "members.read", render: members },
  { id: "groups", label: "Groups", permission: "members.read", render: groups },
  { id: "roles", label: "Roles", permission: "members.read", render: roles },
  { id: "policies", label: "Agent & models", permission: "members.read", render: policies },
  { id: "spend", label: "Spend", permission: "spend.manage", render: spend },
  { id: "usage", label: "Usage", permission: "analytics.read", customer: true, render: usagePage },
  { id: "computers", label: "Computers", permission: "members.read", render: computersPage },
  { id: "security", label: "Security", permission: "members.read", render: security },
  { id: "data", label: "Data & compliance", permission: "audit.read", render: data },
  { id: "providers", label: "Model providers", permission: "models.manage", render: providers },
  { id: "library", label: "Library", permission: "library.manage", render: libraryPage },
  { id: "artifacts", label: "Artifacts", permission: "library.manage", render: artifactsPage },
  { id: "connectors", label: "Connectors", permission: "connectors.manage", render: connectorsPage },
  { id: "automations", label: "Automations", permission: "automations.read", render: automationsPage },
  { id: "cyber-review", label: "Cyber review", permission: "cyber.review", render: cyberReviewPage },
  { id: "customers", label: "Customers", permission: "platform.manage", staff: true, render: customersPage },
  { id: "platform-models", label: "Platform models", permission: "platform.manage", staff: true, render: platformModelsPage },
  { id: "platform-audit", label: "Platform audit", permission: "platform.manage", staff: true, render: platformAuditPage },
  { id: "vetted-access", label: "Vetted access", permission: null, render: vettedAccessPage },
  { id: "keys", label: "My CLI keys", permission: null, render: myKeys },
]

window.addEventListener("hashchange", () => void render())

async function render() {
  try {
    const me = await api("GET", "/me")
    state.me = me.member
    state.permissions = new Set(me.permissions)
    state.organization = me.organization ?? null
    state.locked = new Set(me.organization?.locked ?? [])
  } catch (error) {
    if (error.status === 401 || error.status === 403) return signIn(error.message)
    throw error
  }
  state.staff = can("platform.manage") || can("cyber.review") ? await staffApi("GET", "/me").catch(() => null) : null
  const visible = PAGES.filter((page) => (!page.permission || can(page.permission)) && (!page.staff || state.staff) && (!page.customer || (state.organization && state.organization.kind !== "internal")))
  const current = visible.find((page) => `#${page.id}` === location.hash) ?? visible[0]
  const pending = can("cyber.review") ? (await (state.staff ? staffApi : api)("GET", "/cyber-review/summary").catch(() => ({ pending: 0 }))).pending : 0
  const badge = (page) => (page.id === "cyber-review" && pending ? el("span", { class: "badge", title: `${pending} waiting for review` }, pending) : null)
  const content = el("main", {}, el("h1", {}, current.label))
  root.replaceChildren(
    el(
      "div",
      { class: "shell" },
      el(
        "nav",
        {},
        el("div", { class: "brand" }, el("img", { src: "/ui/logo.svg", alt: "", class: "brand-mark" }), "Seyali Admin Console"),
        visible.map((page) => el("a", { href: `#${page.id}`, class: page === current ? "active" : "" }, page.label, badge(page))),
        el("div", { class: "who" }, state.me.email, el("br"), `${state.me.role}`, el("br"), el("a", { href: "#", onclick: signOut }, "Sign out")),
      ),
      content,
    ),
  )
  try {
    await current.render(content)
  } catch (error) {
    add(content, el("p", { class: "muted" }, error.message))
  }
}

function signIn(reason) {
  const keyInput = el("input", { type: "password", placeholder: "sey_adm_…", autocomplete: "off" })
  root.replaceChildren(
    el(
      "div",
      { class: "signin" },
      el("h1", { class: "brand-title" }, el("img", { src: "/ui/logo.svg", alt: "", class: "brand-mark" }), "Seyali Admin Console"),
      reason && sessionStorage.getItem(KEY_STORAGE) ? el("p", { class: "muted" }, reason) : null,
      el("a", { href: `/auth/login?return_to=${encodeURIComponent("/" + location.hash)}` }, el("button", { class: "primary", type: "button" }, "Sign in with your company account")),
      el("details", {}, el("summary", { class: "muted" }, "Use an admin API key"), el("div", { class: "row" }, keyInput, el("button", { onclick: () => { sessionStorage.setItem(KEY_STORAGE, keyInput.value.trim()); void render() } }, "Continue"))),
    ),
  )
}

async function signOut(event) {
  event.preventDefault()
  sessionStorage.removeItem(KEY_STORAGE)
  await fetch("/auth/logout", { method: "POST", credentials: "same-origin" })
  location.hash = ""
  await render()
}

// ---------- pages ----------

async function overview(main) {
  const since = Date.now() - 30 * DAY
  const [byDay, byModel, byMember, adoption] = await Promise.all([
    api("GET", `/analytics/usage?groupBy=day&since=${since}`),
    api("GET", `/analytics/usage?groupBy=model&since=${since}`),
    api("GET", `/analytics/usage?groupBy=member&since=${since}`),
    api("GET", `/analytics/adoption?since=${since}`),
  ])
  const total = (rows, key) => rows.data.reduce((sum, row) => sum + Number(row[key] ?? 0), 0)
  const active = new Set(byMember.data.map((row) => row.key)).size
  add(main, 
    el(
      "div",
      { class: "stats" },
      el("div", {}, el("b", {}, usd(total(byDay, "costUsd"))), el("span", {}, "spend, 30 days")),
      el("div", {}, el("b", {}, total(byDay, "requests").toLocaleString()), el("span", {}, "requests")),
      el("div", {}, el("b", {}, `${active} / ${adoption.activeSeats}`), el("span", {}, "active members / seats")),
      el("div", {}, el("b", {}, total(byDay, "blocked").toLocaleString()), el("span", {}, "blocked by policy, budget, or DLP")),
    ),
    el("div", { class: "row" }, ["usage", "coding"].map((kind) => el("button", { onclick: () => download(`/analytics/${kind}?since=${since}&format=csv${kind === "usage" ? "&groupBy=member" : ""}`, `seyali-${kind}.csv`) }, `Export ${kind} CSV`))),
    el("h2", {}, "By model"),
    usageTable(byModel.data, "Model"),
    el("h2", {}, "By member"),
    usageTable(byMember.data, "Member"),
  )
}

async function usagePage(main) {
  const u = await api("GET", "/usage")
  if (!u.metered) return add(main, el("p", { class: "muted" }, "Your organization's use is not metered."))
  const reset = new Date(u.resetAt).toLocaleDateString(undefined, { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" })
  add(main,
    el("p", { class: "muted" }, `This month on the ${u.plan} plan. Credits, cloud handoff hours and security scans reset on ${reset}. Only counts are kept here, never prompts or replies.`),
    el("div", { class: "stats" },
      el("div", {}, el("b", {}, u.credits.used.toLocaleString()), el("span", {}, "credits used")),
      el("div", {}, el("b", {}, u.credits.left.toLocaleString()), el("span", {}, `credits left of ${u.credits.allowance.toLocaleString()}`)),
      el("div", {}, el("b", {}, `${u.handoff.hoursUsed} / ${u.handoff.hoursAllowed}`), el("span", {}, "cloud handoff hours")),
      el("div", {}, el("b", {}, `${u.scans.used} / ${u.scans.allowed}`), el("span", {}, "security scans")),
    ),
    u.credits.percent >= 80 ? el("p", { class: "locked" }, u.credits.percent >= 100 ? `Your organization has used this month's credits. They reset on ${reset}.` : `Your organization has used ${u.credits.percent}% of this month's credits.`) : null,
    el("p", { class: "muted" }, `Each member can send ${u.requestsPerMinute} requests a minute.`),
    el("h2", {}, "Top models by credits"),
    u.topModels.length
      ? el("table", {}, el("tr", {}, el("th", {}, "Model"), el("th", { class: "num" }, "Credits"), el("th", { class: "num" }, "Requests")),
          u.topModels.map((row) => el("tr", {}, el("td", {}, row.model), el("td", { class: "num" }, row.credits.toLocaleString()), el("td", { class: "num" }, row.requests.toLocaleString()))))
      : el("p", { class: "muted" }, "No charged requests yet this month."),
  )
}

function usageTable(rows, label) {
  if (!rows.length) return el("p", { class: "muted" }, "No requests yet.")
  return el(
    "table",
    {},
    el("tr", {}, el("th", {}, label), ["Requests", "Input tokens", "Output tokens", "Spend", "Blocked"].map((h) => el("th", { class: "num" }, h))),
    rows.map((row) => el("tr", {}, el("td", {}, row.key), [row.requests, row.inputTokens, row.outputTokens].map((v) => el("td", { class: "num" }, Number(v).toLocaleString())), el("td", { class: "num" }, usd(row.costUsd)), el("td", { class: "num" }, row.blocked))),
  )
}

async function members(main) {
  const [{ members: list }, { groups: allGroups }, { rules }] = await Promise.all([api("GET", "/members"), api("GET", "/groups"), api("GET", "/domain-rules")])
  const groupName = new Map(allGroups.map((group) => [group.id, group.name]))
  const manage = can("members.manage")
  const email = el("input", { type: "email", placeholder: "name@company.com" })
  const role = el("select", {}, ["member", "admin", ...(can("owners.manage") ? ["owner"] : [])].map((value) => el("option", { value }, value)))
  const tier = el("select", { "aria-label": "Seat" }, el("option", { value: "" }, "seat by domain rule"), ["standard", "premium"].map((value) => el("option", { value }, value)))
  add(main, 
    lock("members.manage") ??
      el("div", { class: "row" }, email, role, tier, el("button", { class: "primary", onclick: () => act(() => api("POST", "/members", { email: email.value, role: role.value, ...(tier.value ? { seatTier: tier.value } : {}) }), "Member added") }, "Add member")),
    el(
      "table",
      {},
      el("tr", {}, ["Member", "Role", "Seat", "Status", "Groups", "Source", ""].map((h) => el("th", {}, h))),
      list.map((member) =>
        el(
          "tr",
          {},
          el("td", {}, member.email, member.name ? el("div", { class: "muted" }, member.name) : null),
          el("td", {}, el("select", { disabled: !manage || (member.role === "owner" && !can("owners.manage")), onchange: (event) => act(() => api("PATCH", `/members/${member.id}`, { role: event.target.value }), "Role changed") }, ["member", "admin", "owner"].map((value) => el("option", { value, selected: value === member.role }, value)))),
          el("td", {}, el("select", { disabled: !manage, onchange: (event) => act(() => api("PATCH", `/members/${member.id}`, { seatTier: event.target.value }), "Seat changed") }, ["standard", "premium"].map((value) => el("option", { value, selected: value === member.seat_tier }, value)))),
          el("td", {}, el("span", { class: member.status === "active" ? "chip ok" : "chip bad" }, member.status)),
          el("td", {}, member.groups.map((id) => el("span", { class: "chip" }, groupName.get(id) ?? id))),
          el("td", { class: "muted" }, member.source),
          el(
            "td",
            {},
            el("div", { class: "row" },
              can("members.signout") ? el("button", { onclick: () => confirm(`Sign ${member.email} out of the console, desktop app, and CLI now?`) && act(() => api("POST", `/members/${member.id}/sign-out`), "Signed out everywhere") }, "Sign out everywhere") : null,
              manage ? el("button", { onclick: () => act(() => api("PATCH", `/members/${member.id}`, { status: member.status === "active" ? "suspended" : "active" }), "Updated") }, member.status === "active" ? "Suspend" : "Reactivate") : null,
              manage ? el("button", { class: "danger", onclick: () => confirm(`Remove ${member.email}? Their keys stop working.`) && act(() => api("DELETE", `/members/${member.id}`), "Member removed") }, "Remove") : null,
            ),
          ),
        ),
      ),
    ),
    domainRules(rules, allGroups, manage),
  )
}

function domainRules(rules, allGroups, manage) {
  const domain = el("input", { placeholder: "guest.company.com", "aria-label": "Email domain" })
  const boxes = allGroups.map((group) => ({ id: group.id, box: el("input", { type: "checkbox", value: group.id }), name: group.name }))
  const seat = el("select", { "aria-label": "Seat" }, ["standard", "premium"].map((value) => el("option", { value }, value)))
  const save = () => act(() => api("PUT", `/domain-rules/${encodeURIComponent(domain.value.trim())}`, { groups: boxes.filter((item) => item.box.checked).map((item) => item.id), seat: seat.value }), "Rule saved")
  return el(
    "section",
    {},
    el("h2", {}, "Domain rules"),
    el("p", { class: "muted" }, "Someone who joins from one of these exact email domains, by single sign-on or an invitation, starts in these groups with this seat. People already here never move, and you can still change anyone afterwards."),
    rules.length
      ? el(
          "table",
          {},
          el("tr", {}, ["Domain", "Groups", "Seat", ""].map((h) => el("th", {}, h))),
          rules.map((rule) =>
            el(
              "tr",
              {},
              el("td", {}, rule.domain),
              el("td", {}, rule.groups.length ? rule.groups.map((group) => el("span", { class: group.name ? "chip" : "chip bad" }, group.name ?? "deleted group")) : el("span", { class: "muted" }, "none")),
              el("td", {}, rule.seat),
              el("td", {}, manage ? el("button", { class: "danger", onclick: () => confirm(`Stop placing people from ${rule.domain}? People already here keep their groups and seat.`) && act(() => api("DELETE", `/domain-rules/${encodeURIComponent(rule.domain)}`), "Rule removed") }, "Remove") : null),
            ),
          ),
        )
      : el("p", { class: "muted" }, "No domain rules. New people start with no groups and a standard seat."),
    manage
      ? el(
          "div",
          {},
          el("div", { class: "row" }, domain, seat, el("button", { class: "primary", onclick: save }, "Save rule")),
          boxes.length ? el("div", { class: "row" }, boxes.map((item) => el("label", { class: "row" }, item.box, item.name))) : el("p", { class: "muted" }, "Create groups under Groups to place people in them."),
        )
      : null,
  )
}

async function groups(main) {
  const [{ groups: list }, { members: everyone }] = await Promise.all([api("GET", "/groups"), api("GET", "/members")])
  const selected = list.find((group) => group.id === sessionStorage.getItem("seyali-group")) ?? list[0]
  const name = el("input", { placeholder: "Group name" })
  const side = el(
    "div",
    { class: "list" },
    can("groups.manage") ? el("div", { class: "row" }, name, el("button", { onclick: () => act(() => api("POST", "/groups", { name: name.value }), "Group created") }, "Add")) : null,
    list.map((group) => el("a", { href: "#groups", class: group === selected ? "active" : "", onclick: () => { sessionStorage.setItem("seyali-group", group.id); void render() } }, `${group.name} · ${group.members.length}`, group.source === "scim" ? el("span", { class: "chip" }, "SCIM") : null)),
  )
  const detail = el("div", {})
  if (selected) {
    const boxes = everyone.map((member) => el("label", { class: "row" }, el("input", { type: "checkbox", value: member.id, checked: selected.members.includes(member.id), disabled: !can("groups.manage") }), member.email))
    add(detail, 
      el("h2", {}, selected.name, selected.source === "scim" ? el("span", { class: "chip" }, "managed by your identity provider") : null),
      el("div", {}, boxes),
      can("groups.manage") ? el("div", { class: "row" }, el("button", { class: "primary", onclick: () => act(() => api("PUT", `/groups/${selected.id}/members`, { members: boxes.map((box) => box.querySelector("input")).filter((input) => input.checked).map((input) => input.value) }), "Members saved") }, "Save members"), el("button", { class: "danger", onclick: () => confirm(`Delete ${selected.name}? Its policies and budgets go with it.`) && act(() => api("DELETE", `/groups/${selected.id}`), "Group deleted") }, "Delete group")) : null,
    )
    const [agent, models, retention] = await Promise.all(["agent", "models", "retention"].map((kind) => api("GET", `/groups/${selected.id}/policies/${kind}`)))
    add(detail, 
      el("h2", {}, "Agent rules for this group"),
      el("p", { class: "muted" }, "Added to the organization's rules; the strictest rule wins."),
      agentForm(agent.group, (body) => api("PUT", `/groups/${selected.id}/policies/agent`, body), () => api("DELETE", `/groups/${selected.id}/policies/agent`)),
      el("h2", {}, "Models for this group"),
      modelForm(models.group, false, (body) => api("PUT", `/groups/${selected.id}/policies/models`, body), () => api("DELETE", `/groups/${selected.id}/policies/models`)),
      el("h2", {}, "Retention for this group"),
      retentionForm(retention.group, (body) => api("PUT", `/groups/${selected.id}/policies/retention`, body), () => api("DELETE", `/groups/${selected.id}/policies/retention`)),
    )
  }
  add(main, el("div", { class: "split" }, side, detail))
}

async function roles(main) {
  const [{ roles: list, assignments }, { permissions }, { members: everyone }, { groups: allGroups }] = await Promise.all([api("GET", "/roles"), api("GET", "/permissions"), api("GET", "/members"), api("GET", "/groups")])
  const label = (assignment) => assignment.subject_type === "member" ? everyone.find((m) => m.id === assignment.subject_id)?.email : `group ${allGroups.find((g) => g.id === assignment.subject_id)?.name}`
  const editable = can("roles.manage")
  const name = el("input", { placeholder: "e.g. Finance" })
  add(main, 
    el("p", { class: "muted" }, "Owners hold every permission except cyber.review; admins hold all but owners.manage and cyber.review. Members hold what their roles grant. Only an owner gives cyber.review, and only to named people, not groups."),
    lock("roles.manage"),
    list.map((role) => {
      const boxes = permissions.filter((p) => p !== "owners.manage").map((permission) => el("label", { class: "row" }, el("input", { type: "checkbox", value: permission, checked: role.permissions.includes(permission), disabled: !editable }), permission))
      const subject = el("select", {}, everyone.map((m) => el("option", { value: `member:${m.id}` }, m.email)), allGroups.map((g) => el("option", { value: `group:${g.id}` }, `group: ${g.name}`)))
      return el(
        "section",
        {},
        el("h2", {}, role.name),
        el("div", { class: "cols3" }, boxes),
        el("div", {}, assignments.filter((a) => a.role_id === role.id).map((a) => el("span", { class: "chip" }, label(a), editable ? el("a", { href: "#roles", onclick: () => act(() => api("DELETE", `/roles/${role.id}/assignments/${a.subject_type}/${a.subject_id}`)) }, " ×") : null))),
        editable ? el("div", { class: "row" }, el("button", { onclick: () => act(() => api("PATCH", `/roles/${role.id}`, { name: role.name, permissions: boxes.map((b) => b.querySelector("input")).filter((i) => i.checked).map((i) => i.value) }), "Role saved") }, "Save"), subject, el("button", { onclick: () => { const [type, id] = subject.value.split(":"); return act(() => api("POST", `/roles/${role.id}/assignments`, { subjectType: type, subjectId: id }), "Assigned") } }, "Assign"), el("button", { class: "danger", onclick: () => act(() => api("DELETE", `/roles/${role.id}`), "Role deleted") }, "Delete")) : null,
      )
    }),
    editable ? el("div", { class: "row" }, name, el("button", { class: "primary", onclick: () => act(() => api("POST", "/roles", { name: name.value, permissions: [] }), "Role created") }, "Create role")) : null,
  )
}

async function policies(main) {
  const [agent, models] = await Promise.all([api("GET", "/policies/agent"), api("GET", "/policies/models")])
  add(main, 
    el("h2", {}, "Agent rules for everyone"),
    lock("policies.manage"),
    agentForm(agent.org, (body) => api("PUT", "/policies/agent", body)),
    el("h2", {}, "Models for everyone"),
    lock("models.manage"),
    modelForm(models.org, true, (body) => api("PUT", "/policies/models", body)),
    fixed("vettedAccess") ? null : [el("h2", {}, "Vetted access"), vettedSettings(await api("GET", "/settings"), can("members.read") ? (await api("GET", "/groups")).groups : [])],
  )
}

function vettedSettings(settings, groups) {
  const v = settings.vettedAccess
  const editable = can("owners.manage")
  const internal = new Map(v.internalGroups.map((entry) => [entry.model, new Set(entry.groupIds)]))
  const internalBoxes = v.restrictedModels.map((model) => ({
    model,
    boxes: groups.map((group) => ({ id: group.id, box: el("input", { type: "checkbox", checked: internal.get(model)?.has(group.id) ?? false, disabled: !editable }), name: group.name })),
  }))
  const internalGroups = () => internalBoxes.map(({ model, boxes }) => ({ model, groupIds: boxes.filter((item) => item.box.checked).map((item) => item.id) })).filter((entry) => entry.groupIds.length)
  const models = el("textarea", { placeholder: "e.g. seyali-cyber", disabled: !editable }, v.restrictedModels.join("\n"))
  const number = (value, min) => el("input", { type: "number", min, value, disabled: !editable })
  const grantDays = number(v.grantDays, 30)
  const renewDays = number(v.renewWithinDays, 1)
  const factor = number(v.spikeFactor, 1.5)
  const minimum = number(v.spikeMinRequests, 1)
  const addresses = number(v.maxDistinctIps, 1)
  return el(
    "div",
    {},
    el("p", { class: "muted" }, "Models listed here are served only to people a cyber reviewer approved, on top of the rules above. Everyone else gets a refusal that tells them how to apply under Vetted access. Changing this list needs an owner."),
    field("Vetted-access only models", models),
    internalBoxes.length
      ? el("div", {},
          el("h3", {}, "Internal groups"),
          el("p", { class: "muted" }, "Members of these groups use the model without applying. Use this for your own staff; outside people still apply. Save the model list first to choose groups for a new model."),
          internalBoxes.map(({ model, boxes }) => field(model, boxes.length ? el("div", { class: "row" }, boxes.map((item) => el("label", { class: "row" }, item.box, item.name))) : el("span", { class: "muted" }, "No groups yet. Create them under Groups."))),
        )
      : null,
    field("Access lasts (days)", grantDays),
    field("Renewal opens (days before expiry)", renewDays),
    field("Flag a spike above (times the 7-day daily average)", factor),
    field("Flag a spike only from (requests in 24 hours)", minimum),
    field("Flag more network addresses than (in 7 days)", addresses),
    editable
      ? el("div", { class: "row" }, el("button", { class: "primary", onclick: () => act(() => api("PATCH", "/settings", { vettedAccess: { restrictedModels: lines(models.value), grantDays: Number(grantDays.value), renewWithinDays: Number(renewDays.value), spikeFactor: Number(factor.value), spikeMinRequests: Number(minimum.value), maxDistinctIps: Number(addresses.value), internalGroups: internalGroups() } }), "Vetted access saved") }, "Save vetted access"))
      : el("div", { class: "locked" }, "Read only: only an owner can change vetted access."),
  )
}

const EFFECTS = ["allow", "ask", "deny"]
const select = (values, current) => el("select", {}, values.map((value) => el("option", { value, selected: value === current }, value === "" ? "not set" : value)))

function agentForm(policy, save, remove) {
  const p = policy ?? { shell: { default: "ask", rules: [] }, files: { deny: [], workspaceFolders: [], outsideWorkspace: "ask" }, browser: { enabled: false, allow: [], block: [] }, mcp: { allowedServers: [] } }
  const shellDefault = select(EFFECTS, p.shell.default)
  const rules = el("textarea", { placeholder: "e.g. deny  git push --force*\nallow git status*" }, p.shell.rules.map((r) => `${r.effect} ${r.pattern}`).join("\n"))
  const deny = el("textarea", { placeholder: "e.g. *.env*\n*.pem\n*secrets*" }, p.files.deny.join("\n"))
  const folders = el("textarea", { placeholder: "e.g. /work/projects" }, p.files.workspaceFolders.join("\n"))
  const outside = select(EFFECTS, p.files.outsideWorkspace)
  const browser = el("input", { type: "checkbox", checked: p.browser.enabled })
  const allow = el("textarea", { placeholder: "e.g. https://docs.company.com/*" }, p.browser.allow.join("\n"))
  const block = el("textarea", {}, p.browser.block.join("\n"))
  const servers = el("textarea", { placeholder: "e.g. jira\nwiki" }, p.mcp.allowedServers.join("\n"))
  const parseRules = () => lines(rules.value).map((line) => { const [effect, ...rest] = line.split(/\s+/); return { effect, pattern: rest.join(" ") } })
  return el(
    "div",
    {},
    field("Shell commands by default", shellDefault),
    field("Command rules (effect, then pattern)", rules),
    field("Files the agent may never read or edit", deny),
    field("Extra folders the agent may use", folders),
    field("Working outside those folders", outside),
    field("Browser and web fetching", el("label", { class: "row" }, browser, "On")),
    field("Only these sites (empty: any)", allow),
    field("Never these sites", block),
    field("MCP servers allowed, by name", servers),
    el("div", { class: "row" },
      el("button", { class: "primary", onclick: () => act(() => save({ shell: { default: shellDefault.value, rules: parseRules() }, files: { deny: lines(deny.value), workspaceFolders: lines(folders.value), outsideWorkspace: outside.value }, browser: { enabled: browser.checked, allow: lines(allow.value), block: lines(block.value) }, mcp: { allowedServers: lines(servers.value) } }), "Agent rules saved") }, "Save agent rules"),
      remove && policy ? el("button", { onclick: () => act(remove, "Group rules removed") }, "Use the organization's rules only") : null,
    ),
  )
}

function modelForm(policy, organization, save, remove) {
  const p = policy ?? { allow: [], deny: [], premium: [], defaultModel: null, defaultEffort: null, maxEffort: null }
  const allow = el("textarea", { placeholder: organization ? "qwen-*\ngpt-oss-*\n(empty: every model)" : "gpt-5*" }, p.allow.join("\n"))
  const deny = el("textarea", {}, p.deny.join("\n"))
  const premium = el("textarea", { placeholder: "e.g. claude-opus*\ngpt-5*" }, p.premium.join("\n"))
  const fallback = el("input", { value: p.defaultModel ?? "", placeholder: "e.g. qwen-coder" })
  const effort = select(["", "low", "medium", "high"], p.defaultEffort ?? "")
  const max = select(["", "low", "medium", "high"], p.maxEffort ?? "")
  return el(
    "div",
    {},
    field(organization ? "Models everyone may use" : "Extra models this group may use", allow),
    field("Blocked models", deny),
    organization ? field("Models that need a Premium seat", premium) : null,
    field("Default model", fallback),
    field("Default effort", effort),
    field("Maximum effort", max),
    el("div", { class: "row" },
      el("button", { class: "primary", onclick: () => act(() => save({ allow: lines(allow.value), deny: lines(deny.value), premium: organization ? lines(premium.value) : [], defaultModel: fallback.value.trim() || null, defaultEffort: effort.value || null, maxEffort: max.value || null }), "Model access saved") }, "Save model access"),
      remove && policy ? el("button", { onclick: () => act(remove, "Group model access removed") }, "Use the organization's only") : null,
    ),
  )
}

function retentionForm(policy, save, remove) {
  const zero = el("input", { type: "checkbox", checked: policy?.zeroDataRetention ?? false })
  const exception = el("input", { type: "checkbox", checked: policy?.allowRetainingModels ?? false, disabled: !can("owners.manage") })
  const days = el("input", { type: "number", min: 30, value: policy?.transcriptDays ?? "", placeholder: "organization default" })
  return el(
    "div",
    {},
    field("Zero data retention", el("label", { class: "row" }, zero, "Never store this group's prompts and replies, and use only models whose provider keeps nothing")),
    field("Models that keep data", el("div", {},
      el("label", { class: "row" }, exception, "Allow models that keep data, even with zero data retention"),
      el("p", { class: "muted" }, policy?.allowRetainingModels
        ? `On. This group's members can use models whose provider keeps requests, and that provider still keeps their prompts: ${keptExample()}. Turn it off to limit them to models that keep nothing.`
        : `Off by default. Turned on, this group's members can use models whose provider keeps requests, and that provider keeps their prompts: ${keptExample()}.`),
      can("owners.manage") ? null : el("p", { class: "muted" }, "Only owners change this. The audit log records every change."),
    )),
    field("Keep transcripts for (days, 30 or more)", days),
    el("div", { class: "row" },
      el("button", { class: "primary", onclick: () => act(() => save({ zeroDataRetention: zero.checked, allowRetainingModels: exception.checked, transcriptDays: days.value ? Number(days.value) : null }), "Retention saved") }, "Save retention"),
      remove && policy ? el("button", { onclick: () => act(remove, "Group retention removed") }, "Use the organization's") : null,
    ),
  )
}

async function spend(main) {
  const [{ budgets }, settings, { groups: allGroups }, { members: everyone }] = await Promise.all([api("GET", "/budgets"), api("GET", "/settings"), api("GET", "/groups"), api("GET", "/members")])
  const scopeName = (b) => b.scope_type === "org" ? "Organization" : b.scope_type === "tier" ? `Each ${b.scope_id} seat` : b.scope_type === "group" ? `${allGroups.find((g) => g.id === b.scope_id)?.name ?? b.scope_id}${b.pooled ? " (shared)" : " (each member)"}` : everyone.find((m) => m.id === b.scope_id)?.email ?? b.scope_id
  const scope = el("select", {}, el("option", { value: "org:" }, "Organization"), el("option", { value: "tier:standard" }, "Each Standard seat"), el("option", { value: "tier:premium" }, "Each Premium seat"), allGroups.map((g) => el("option", { value: `group:${g.id}` }, `Group: ${g.name}`)), everyone.map((m) => el("option", { value: `member:${m.id}` }, m.email)))
  const period = select(["day", "week", "month"], "month")
  const limit = el("input", { type: "number", min: 0, step: "0.01", placeholder: "USD" })
  const mode = select(["hard", "soft"], "hard")
  const pooled = el("input", { type: "checkbox", checked: true })
  const prices = el("textarea", { placeholder: "e.g. qwen-*        0      0\ngpt-5         1.25   10" }, Object.entries(settings.modelPrices).map(([model, price]) => `${model} ${price.input} ${price.output}`).join("\n"))
  add(main, 
    el("table", {}, el("tr", {}, ["Applies to", "Period", "Limit", "When reached", ""].map((h) => el("th", {}, h))),
      budgets.map((b) => el("tr", {}, el("td", {}, scopeName(b)), el("td", {}, b.period), el("td", { class: "num" }, usd(b.limit_usd)), el("td", {}, b.mode === "hard" ? el("span", { class: "chip bad" }, "blocks") : el("span", { class: "chip warn" }, "warns")), el("td", {}, el("button", { class: "danger", onclick: () => act(() => api("DELETE", `/budgets/${b.id}`), "Budget removed") }, "Remove"))))),
    el("div", { class: "row" }, scope, period, limit, mode, el("label", { class: "row" }, pooled, "Shared by the group"),
      el("button", { class: "primary", onclick: () => { const [scopeType, scopeId] = scope.value.split(":"); return act(() => api("POST", "/budgets", { scopeType, scopeId, period: period.value, limitUsd: Number(limit.value), mode: mode.value, pooled: pooled.checked }), "Budget added") } }, "Add budget")),
    el("h2", {}, "Model prices (USD per million tokens: model, input, output)"),
    prices,
    el("div", { class: "row" }, el("button", { onclick: () => act(() => api("PATCH", "/settings", { modelPrices: Object.fromEntries(lines(prices.value).map((line) => { const [model, input, output] = line.split(/\s+/); return [model, { input: Number(input), output: Number(output) }] })) }), "Prices saved") }, "Save prices")),
  )
}

async function security(main) {
  const s = await api("GET", "/settings")
  const editable = can("security.manage")
  const issuer = el("input", { value: s.sso.issuer ?? "", placeholder: "e.g. https://company.okta.com" })
  const clientId = el("input", { value: s.sso.clientId ?? "" })
  const clientSecret = el("input", { type: "password", placeholder: s.sso.clientSecret ? "set (leave empty to keep)" : "" })
  const publicUrl = el("input", { value: s.sso.publicUrl ?? "", placeholder: "e.g. https://seyali.company.com" })
  const domains = el("textarea", { placeholder: "e.g. paraframes.org\nintern.paraframes.org" }, s.domains.join("\n"))
  const autoJoin = el("input", { type: "checkbox", checked: s.autoJoin })
  const personal = el("input", { type: "checkbox", checked: s.blockPersonalAccounts })
  const ips = el("textarea", { placeholder: "e.g. 203.0.113.0/24\n2001:db8::/32\n(empty: any address)" }, s.ipAllowlist.join("\n"))
  const hops = el("input", { type: "number", min: 0, max: 5, value: s.trustedProxyHops })
  const hours = el("input", { type: "number", min: 1, value: s.sessionHours })
  const keyDays = el("input", { type: "number", min: 0, value: s.keyLifetimeDays })
  const dlpUrl = el("input", { value: s.dlp.url ?? "", placeholder: "e.g. https://dlp.company.com/seyali" })
  const dlpSecret = el("input", { type: "password", placeholder: s.dlp.secret ? "set (leave empty to keep)" : "" })
  const failClosed = el("input", { type: "checkbox", checked: s.dlp.failClosed })
  const inspect = Object.fromEntries(["prompts", "files", "toolCalls"].map((key) => [key, el("input", { type: "checkbox", checked: s.dlp.inspect[key] })]))
  const siemUrl = el("input", { value: s.siem.url ?? "", placeholder: "e.g. https://siem.company.com/ingest" })
  const siemSecret = el("input", { type: "password", placeholder: s.siem.secret ? "set (leave empty to keep)" : "" })
  const include = Object.fromEntries(["audit", "usage", "transcripts"].map((key) => [key, el("input", { type: "checkbox", checked: s.siem.include[key] })]))
  const keep = (input) => (input.value ? input.value : undefined)
  const save = () => act(() => api("PATCH", "/settings", unlocked({
    sso: { issuer: issuer.value.trim() || null, clientId: clientId.value.trim() || null, clientSecret: keep(clientSecret), publicUrl: publicUrl.value.trim() || null },
    domains: lines(domains.value), autoJoin: autoJoin.checked, blockPersonalAccounts: personal.checked,
    ipAllowlist: lines(ips.value), trustedProxyHops: Number(hops.value), sessionHours: Number(hours.value), keyLifetimeDays: Number(keyDays.value),
    dlp: { url: dlpUrl.value.trim() || null, secret: keep(dlpSecret), failClosed: failClosed.checked, inspect: Object.fromEntries(Object.entries(inspect).map(([k, v]) => [k, v.checked])) },
    siem: { url: siemUrl.value.trim() || null, secret: keep(siemSecret), include: Object.fromEntries(Object.entries(include).map(([k, v]) => [k, v.checked])) },
  })), "Security settings saved")
  const checks = (map) => el("div", { class: "row" }, Object.entries(map).map(([key, box]) => el("label", { class: "row" }, box, key)))
  add(main, 
    lock("security.manage"),
    fixed("sso") ? null : [el("h2", {}, "Single sign-on (OpenID Connect)"), field("Issuer", issuer), field("Client ID", clientId), field("Client secret", clientSecret), field("Console URL", publicUrl)],
    el("h2", {}, "Domains and accounts"),
    el("p", { class: "muted" }, "Only these exact domains can sign in; list each subdomain separately. With none listed, existing members can sign in but nobody new can join."),
    field("Company domains", domains), fixed("autoJoin") ? null : field("Company accounts join on first sign-in", autoJoin), fixed("blockPersonalAccounts") ? null : field("Only Google Workspace accounts", el("label", { class: "row" }, personal, "Refuse personal Google accounts, even ones registered with a company address")),
    el("h2", {}, "Network and sessions"),
    field("IP allowlist", ips), fixed("trustedProxyHops") ? null : field("Proxies in front of the console", hops), field("Console session (hours)", hours), field("CLI keys expire after (days, 0 = never)", keyDays),
    fixed("dlp") ? null : [el("h2", {}, "Data loss prevention"), field("DLP service URL", dlpUrl), field("Signing secret", dlpSecret), field("Inspect", checks(inspect)), field("Refuse requests when DLP is unavailable", failClosed)],
    fixed("siem") ? null : [el("h2", {}, "SIEM streaming"), field("SIEM URL (NDJSON over HTTPS)", siemUrl), field("Signing secret", siemSecret), field("Send", checks(include))],
    fixed("dlp") || fixed("siem") ? el("p", { class: "muted" }, "DLP and SIEM streaming are part of the Enterprise plan.") : null,
    editable ? el("div", { class: "row" }, el("button", { class: "primary", onclick: save }, "Save security settings"), fixed("siem") ? null : el("button", { onclick: () => act(() => api("POST", "/siem/flush"), "SIEM flushed") }, "Send queued SIEM events now")) : null,
  )
  if (editable) {
    if (!fixed("slack")) {
      const slackOn = el("input", { type: "checkbox", checked: s.slack.enabled })
      const appToken = el("input", { type: "password", placeholder: s.slack.appToken ? "set (leave empty to keep)" : "xapp-..." })
      const botToken = el("input", { type: "password", placeholder: s.slack.botToken ? "set (leave empty to keep)" : "xoxb-..." })
      add(main,
        el("h2", {}, "Slack"),
        el("p", { class: "muted" }, "Members mention the Seyali app in Slack, or message it directly, to start a cloud run as themselves. Their request and the result pass through Slack, a service outside your infrastructure. Needs the cloud worker, Socket Mode, the bot scopes app_mentions:read, chat:write, im:history and users:read.email, and the events app_mention and message.im."),
        field("Slack bot", el("label", { class: "row" }, slackOn, "On")),
        field("App-level token (Socket Mode)", appToken), field("Bot token", botToken),
        el("div", { class: "row" },
          el("button", { class: "primary", onclick: () => act(() => api("PATCH", "/settings", { slack: { enabled: slackOn.checked, ...(appToken.value ? { appToken: appToken.value } : {}), ...(botToken.value ? { botToken: botToken.value } : {}) } }), "Slack settings saved") }, "Save Slack settings"),
          el("button", { onclick: () => act(async () => { const result = await api("POST", "/slack/test"); toast(result.message, !result.ok) }) }, "Test connection"),
        ),
      )
    }
    const m = s.mobileApp
    const teamId = el("input", { value: m.teamId ?? "", placeholder: "e.g. A1B2C3D4E5" })
    const keyId = el("input", { value: m.keyId ?? "", placeholder: "e.g. 9Z8Y7X6W5V" })
    const p8 = el("textarea", { placeholder: m.privateKey ? "set (paste a new key to replace it)" : "-----BEGIN PRIVATE KEY-----" })
    const bundleId = el("input", { value: m.bundleId })
    const environment = el("select", {}, ["production", "sandbox"].map((value) => el("option", { value, selected: value === m.environment }, value)))
    const ceiling = el("select", {}, [["all", "Any session on their computers"], ["created", "Only sessions their phone started"], ["off", "Nothing"]].map(([value, label]) => el("option", { value, selected: value === s.remoteSessions.ceiling }, label)))
    const optIn = el("input", { type: "checkbox", checked: s.remoteSessions.optIn })
    add(main,
      el("h2", {}, "Mobile app"),
      el("p", { class: "muted" }, "Members use the Seyali Agent iPhone app to follow and steer agent sessions on their own computers. The phone talks only to this console, and each computer connects to the console on its own; nothing on a computer is reachable from outside. Notifications go through Apple Push Notification service, outside your network. They carry only a fixed message such as \"A session needs your approval\" and opaque ids, never task text; the phone fetches details from this console."),
      field("What phones can reach", ceiling),
      field("Computers start switched off", el("label", { class: "row" }, optIn, "Nothing reaches a computer until its owner allows it in Seyali Agent on that computer")),
      fixed("mobileApp") ? null : [field("Apple Team ID", teamId), field("Key ID", keyId), field("APNs key (.p8)", p8), field("Bundle ID", bundleId), field("Default environment", environment)],
      el("div", { class: "row" },
        el("button", { class: "primary", onclick: () => act(() => api("PATCH", "/settings", unlocked({
          remoteSessions: { ceiling: ceiling.value, optIn: optIn.checked },
          mobileApp: { teamId: teamId.value.trim() || null, keyId: keyId.value.trim() || null, bundleId: bundleId.value.trim(), environment: environment.value, ...(p8.value.trim() ? { privateKey: p8.value.trim() } : {}) },
        })), "Mobile app settings saved") }, "Save mobile app settings"),
        el("button", { onclick: () => act(async () => { const result = await api("POST", "/mobile-app/test"); toast(result.message, !result.ok) }) }, "Send test to my iPhone"),
        m.privateKey && !fixed("mobileApp") ? el("button", { class: "danger", onclick: () => confirm("Remove the APNs key? Phones stop getting notifications.") && act(() => api("PATCH", "/settings", { mobileApp: { privateKey: null } }), "APNs key removed") }, "Remove key") : null,
      ),
    )
    const h = s.handoff
    const handoffOn = el("input", { type: "checkbox", checked: h.enabled })
    const folderGb = el("input", { type: "number", min: 0.01, max: 20, step: "0.01", value: (h.maxFolderBytes / 1024 ** 3).toFixed(2) })
    const fileMb = el("input", { type: "number", min: 1, max: 2048, step: "1", value: String(Math.round(h.maxFileBytes / 1024 ** 2)) })
    add(main,
      el("h2", {}, "Cloud handoff"),
      el("p", { class: "muted" }, "When a member's Mac goes offline for two minutes while one of their agent sessions is working, the session moves to a private cloud copy on this console and keeps going. Their iPhone follows it under the computer named Cloud and answers its approvals. When the Mac is back, the session and its file changes move back and the cloud copy is deleted. To make that possible the Mac saves a checkpoint of the session and its folder after each step. Checkpoints and cloud copies are the member's temporary working data: never shown to admins, kept even under zero data retention, and deleted on return, on discard, when the member turns it off, or after 7 days at most. Each Mac's owner also turns it on for that Mac."),
      field("Cloud handoff", el("label", { class: "row" }, handoffOn, "Members may turn it on for their Macs")),
      field("Largest folder (GB)", folderGb), field("Largest file (MB)", fileMb),
      el("div", { class: "row" },
        el("button", { class: "primary", onclick: () => act(() => api("PATCH", "/settings", { handoff: { enabled: handoffOn.checked, maxFolderBytes: Math.round(Number(folderGb.value) * 1024 ** 3), maxFileBytes: Math.round(Number(fileMb.value) * 1024 ** 2) } }), "Cloud handoff settings saved") }, "Save cloud handoff settings"),
      ),
    )
    if (!fixed("sandbox")) {
      const sb = await api("GET", "/sandbox")
      const sandboxOn = el("input", { type: "checkbox", checked: sb.setting ?? sb.landlock?.available ?? false })
      add(main,
        el("h2", {}, "Cloud sandbox"),
        el("p", { class: "muted" }, "Cloud sessions and cloud Automations run on this console's host, as the console's own user. The sandbox uses Landlock and seccomp, parts of the Linux kernel, and a supervisor outside each run, so each run reads the system and the shared toolbox, writes only its own folder, private home and temporary folder, and cannot read other members' sessions, the console's database and keys, or the service user's home. Each run gets its own cgroup with memory, CPU, process and disk limits, cannot signal or change other runs or the console, and binds only its own ports. It cannot connect to the protected ports listed below, so model servers on this host are reachable only through Seyali Guard. Its network stays open, and it can still see the names of other processes on the host. While the sandbox is on but this host cannot run it, cloud runs fail with the reason instead of running unsandboxed."),
        field("Sandbox cloud sessions", el("label", { class: "row" }, sandboxOn, "On")),
        field("Status", sandboxSummary(sb)),
        el("div", { class: "row" },
          el("button", { class: "primary", onclick: () => act(() => api("PATCH", "/settings", { sandbox: { enabled: sandboxOn.checked } }), "Cloud sandbox setting saved") }, "Save cloud sandbox setting"),
        ),
      )
    }
    const [{ keys: scim }, { keys: adminKeys }] = await Promise.all([api("GET", "/scim-tokens"), can("settings.manage") ? api("GET", "/admin-keys") : { keys: [] }])
    add(main, 
      el("h2", {}, "SCIM provisioning"),
      el("p", { class: "muted" }, `SCIM base URL: ${location.origin}/scim/v2`),
      keyTable(scim),
      el("button", { onclick: () => issueSecret("/scim-tokens", { name: "Identity provider" }) }, "Create SCIM token"),
      can("settings.manage") ? [el("h2", {}, "Admin API keys"), keyTable(adminKeys), el("button", { onclick: () => issueSecret("/admin-keys", { name: "Automation", days: 90 }) }, "Create admin API key")] : null,
    )
  }
}

async function computersPage(main) {
  const [{ computers, devices }, handoff, sb] = await Promise.all([api("GET", "/computers"), api("GET", "/handoffs"), api("GET", "/sandbox")])
  const disconnect = can("members.signout")
  const status = (c) => c.disconnectedAt ? el("span", { class: "chip bad" }, "disconnected") : c.online ? el("span", { class: "chip ok" }, "online") : el("span", { class: "chip" }, "offline")
  add(main,
    el("p", { class: "muted" }, "Computers signed in to Seyali Agent. Each one connects to this console on its own, runs its owner's desktop Automations and, if its owner allows it, lets their phone follow and steer its sessions. Disconnecting a computer ends its connection at once; it connects again only after someone signs in on it."),
    computers.length
      ? el("table", {},
          el("tr", {}, ["Computer", "Member", "Platform", "Status", "Last seen", "Phones can reach", ""].map((h) => el("th", {}, h))),
          computers.map((c) => el("tr", {},
            el("td", {}, c.label, el("div", { class: "muted" }, c.computerId)),
            el("td", {}, c.email),
            el("td", {}, c.platform, el("div", { class: "muted" }, c.appVersion)),
            el("td", {}, status(c)),
            el("td", {}, date(c.lastSeenAt)),
            el("td", {}, c.remoteSessions ? { all: "any session", created: "sessions it started for the phone", off: "nothing" }[c.access] : el("span", { class: "muted" }, "needs an update")),
            el("td", {}, disconnect && !c.disconnectedAt
              ? el("button", { class: "danger", onclick: () => confirm(`Disconnect ${c.label} (${c.email})? It stops taking work until someone signs in on it again.`) && act(() => api("POST", `/computers/${encodeURIComponent(c.computerId)}/disconnect`), "Computer disconnected") }, "Disconnect")
              : null),
          )),
        )
      : el("p", { class: "muted" }, "No computers yet. They appear here once someone signs in to Seyali Agent."),
    el("h2", {}, "Cloud handoff"),
    el("p", { class: "muted" }, `Sessions that moved, or may move, to the cloud while their Mac is offline. Only sizes and states are shown, never content. ${handoff.cloud.available ? "" : handoff.cloud.reason === "sandbox_unavailable" ? "The cloud sandbox is on but this host cannot run it, so sessions stay on their Macs. " : "The cloud worker is not set up, so sessions stay on their Macs. "}Stored checkpoints and cloud changes take ${bytes(handoff.storedBytes)}.`),
    el("div", { class: "row" }, el("strong", {}, "Cloud sandbox"), sandboxSummary(sb)),
    handoff.handoffs.length
      ? el("table", {},
          el("tr", {}, ["Member", "Computer", "State", "Files", "Size", "Age", "Deleted by", ""].map((h) => el("th", {}, h))),
          handoff.handoffs.map((h) => el("tr", {},
            el("td", {}, h.email),
            el("td", {}, h.computerLabel ?? h.computerId),
            el("td", {}, handoffState(h)),
            el("td", { class: "num" }, String(h.files)),
            el("td", { class: "num" }, bytes(h.bytes)),
            el("td", {}, age(h.createdAt)),
            el("td", {}, date(h.expiresAt)),
            el("td", {}, disconnect && ["local", "checkpointed", "moving", "cloud", "returning"].includes(h.state)
              ? el("button", { class: "danger", onclick: () => confirm(`Discard ${h.email}'s cloud copy? Work done in the cloud since the Mac went offline is lost.`) && act(() => api("POST", `/handoffs/${encodeURIComponent(h.handoffId)}/discard`), "Cloud copy discarded") }, "Discard")
              : null),
          )),
        )
      : el("p", { class: "muted" }, "None."),
    el("h2", {}, "Phones"),
    devices.length
      ? el("table", {},
          el("tr", {}, ["Member", "Phone", "Environment", "Notifications", "Registered", ""].map((h) => el("th", {}, h))),
          devices.map((d) => el("tr", {},
            el("td", {}, d.email),
            el("td", {}, d.name || "iPhone", el("div", { class: "muted" }, `…${d.tokenSuffix}`)),
            el("td", {}, d.environment),
            el("td", {}, d.enabled ? el("span", { class: "chip ok" }, "on") : el("span", { class: "chip" }, "muted")),
            el("td", {}, date(d.createdAt)),
            el("td", {}, disconnect ? el("button", { class: "danger", onclick: () => confirm(`Stop notifications to ${d.email}'s phone?`) && act(() => api("DELETE", `/push-devices/${encodeURIComponent(d.id)}`), "Phone removed") }, "Remove") : null),
          )),
        )
      : el("p", { class: "muted" }, "No phones registered."),
  )
}

function sandboxSummary(sb) {
  const state = sb.state === "on"
    ? el("span", { class: "chip ok" }, `on, Landlock ABI ${sb.landlock?.abi ?? "?"}`)
    : sb.state === "blocked" ? el("span", { class: "chip bad" }, "on, but unavailable") : el("span", { class: "chip warn" }, "off")
  const toolbox = sb.toolbox?.ready
    ? `Toolbox: Python ${sb.toolbox.manifest.python.version}, Node.js ${sb.toolbox.manifest.node.version}, uv ${sb.toolbox.manifest.uv.version}.`
    : sb.toolbox ? sb.toolbox.reason : null
  return el("div", {},
    state,
    sb.reason ? el("div", { class: "muted" }, sb.reason) : null,
    toolbox ? el("div", { class: "muted" }, toolbox) : null,
    protectedPorts(sb.protectedPorts),
    sb.warnings.map((warning) => el("div", { class: "muted" }, warning)),
  )
}

function protectedPorts(guard) {
  if (!guard || guard.error) return null
  if (!guard.ports.length) return el("div", { class: "muted" }, "Protected ports: none. Model providers on this host are protected for you; set SEYALI_SANDBOX_PROTECTED_PORTS for other local services.")
  const span = (entry) => (entry.from === entry.to ? String(entry.from) : `${entry.from}-${entry.to}`)
  return el("div", {},
    el("div", { class: "muted" }, `Protected ports: runs cannot connect to these on any address${guard.enforced ? "" : " once this host has Landlock ABI 4"}, so they reach your models only through Seyali Guard.`),
    el("ul", { class: "muted" }, guard.ports.map((entry) => el("li", {}, `${span(entry)}: ${entry.sources.join(", ")}`))),
  )
}

function handoffState(h) {
  const labels = { local: "on the Mac", checkpointed: "on the Mac, saved", moving: "moving to the cloud", cloud: "running in the cloud", returning: "moving back", returned: "back on the Mac", discarded: "discarded", failed: "failed" }
  const tone = h.state === "failed" ? "bad" : h.state === "cloud" || h.state === "moving" || h.state === "returning" ? "warn" : ""
  const reasons = { organization_off: "turned off for the organization", computer_off: "turned off on this Mac", cloud_unavailable: "the cloud worker is not set up", no_console_url: "the console has no public address", cloud_busy: "waiting for room in the cloud", checkpoint_stale: "its checkpoint is too old to move", member_inactive: "the account is suspended", expired: "deleted after 7 days", move_failed: "moving to the cloud failed", return_failed: "moving back failed, retrying", restart_failed: "could not restart after the console restarted" }
  const why = h.reason ?? h.error
  return el("span", {}, el("span", { class: `chip ${tone}` }, labels[h.state] ?? h.state), why ? el("div", { class: "muted" }, reasons[why] ?? why) : null)
}

function bytes(value) {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${value} B`
}

function age(ms) {
  const minutes = Math.max(0, Math.round((Date.now() - ms) / 60_000))
  if (minutes < 60) return `${minutes} min`
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h`
  return `${Math.round(minutes / 1440)} days`
}

function keyTable(keys) {
  if (!keys.length) return el("p", { class: "muted" }, "None.")
  return el("table", {}, el("tr", {}, ["Name", "Starts with", "Created", "Last used", "Expires", ""].map((h) => el("th", {}, h))),
    keys.map((k) => el("tr", {}, el("td", {}, k.name), el("td", { class: "muted" }, `${k.prefix}…`), el("td", {}, date(k.created_at)), el("td", {}, date(k.last_used_at) || "never"), el("td", {}, k.revoked_at ? el("span", { class: "chip bad" }, "revoked") : date(k.expires_at) || "never"), el("td", {}, k.revoked_at ? null : el("button", { class: "danger", onclick: () => act(() => api("DELETE", k.kind === "personal" && k.member_id === state.me.id ? `/me/keys/${k.id}` : `/keys/${k.id}`), "Revoked") }, "Revoke")))))
}

async function issueSecret(path, body) {
  const result = await act(() => api("POST", path, body))
  if (!result) return
  const dialog = el("dialog", {}, el("p", {}, "Copy it now; it is not shown again."), el("div", { class: "secret" }, result.secret), el("div", { class: "row" }, el("button", { onclick: () => { void navigator.clipboard.writeText(result.secret); toast("Copied") } }, "Copy"), el("button", { onclick: () => dialog.close() }, "Done")))
  document.body.append(dialog)
  dialog.showModal()
}

function customerDataSection() {
  if (!state.organization || state.organization.kind === "internal") return null
  return el("div", {},
    el("h2", {}, "Your organization's data"),
    can("compliance.export")
      ? el("p", {}, el("a", { href: "/account/api/org/export", download: "seyali-organization.json" }, "Download everything as JSON"), el("span", { class: "muted" }, ": members, groups, roles, settings, policies, audit log and usage."))
      : null,
    state.me.role === "owner"
      ? el("details", {}, el("summary", { class: "muted" }, "Delete this organization"),
          el("p", { class: "muted" }, "Everyone is signed out now. ParaFrames purges the organization's data after 30 days; until then, support can restore it."),
          el("button", { class: "danger", onclick: () => confirm("Delete this organization? Everyone is signed out now.") && act(async () => {
            await request("/account", "DELETE", "/api/org")
            location.assign("/account/sign-in")
          }) }, "Delete this organization"))
      : null,
  )
}

function privacySection(s) {
  const owner = can("owners.manage")
  const org = state.organization
  const ownShown = Boolean(org && org.kind !== "internal" && org.ownProviders)
  const details = el("input", { type: "checkbox", checked: s.privacy.hideDetails, disabled: !owner })
  const own = el("input", { type: "checkbox", checked: s.privacy.ownProviders, disabled: !owner })
  return [
    el("h2", {}, "Private details sent to outside models"),
    org && org.privacyPaused ? el("div", { class: "notice warn" }, "ParaFrames has paused this for every organization while it fixes a problem. Until it is back on, requests go to outside models as written.") : null,
    el("p", { class: "muted" }, "Before a request goes to an outside model such as OpenAI's, Seyali replaces the details it finds with stand-ins, and puts the real details back in the reply. Models that keep nothing get requests as written. Detection can miss things, and images and files go out as they are."),
    field("Passwords and keys", el("p", {}, "Hidden whenever detected, and this can't be turned off. Detection can miss some.")),
    field("Personal details", el("div", {},
      el("label", { class: "row" }, details, "Also hide personal details, teammates' names and internal addresses"),
      el("p", { class: "muted" }, "On by default: email addresses, phone numbers, card numbers, Social Security numbers, IBANs, the user name in home folder paths, the full names of your organization's members, private IP addresses and internal host names."),
    )),
    ownShown ? field("Your own model providers", el("div", {},
      el("label", { class: "row" }, own, "Also hide them before requests go to your own model providers"),
      el("p", { class: "muted" }, "Off by default, because your contract with those providers applies."),
    )) : null,
    owner
      ? el("button", { onclick: () => act(() => api("PATCH", "/settings", { privacy: { hideDetails: details.checked, ...(ownShown ? { ownProviders: own.checked } : {}) } }), "Privacy settings saved") }, "Save")
      : el("p", { class: "muted" }, "Only owners change this, and the audit log records each change."),
  ]
}

async function data(main) {
  add(main, customerDataSection())
  const s = await api("GET", "/settings")
  const editable = can("retention.manage")
  const zero = el("input", { type: "checkbox", checked: s.zeroDataRetention })
  const only = el("input", { type: "checkbox", checked: s.onlyZeroRetentionModels, disabled: !editable })
  const exception = el("input", { type: "checkbox", checked: s.zdrAllowRetainingModels, disabled: !can("owners.manage") })
  const transcripts = el("input", { type: "number", min: 30, value: s.retentionDays.transcripts })
  const usageDays = el("input", { type: "number", min: 30, value: s.retentionDays.usage })
  const auditDays = el("input", { type: "number", min: 180, value: s.retentionDays.audit })
  const connectors = el("textarea", { placeholder: "e.g. mcp.internal.paraframes.org" }, s.collaboration.connectorDomains.join("\n"))
  add(main, 
    el("h2", {}, "Retention"),
    lock("retention.manage"),
    field("Zero data retention", el("label", { class: "row" }, zero, "Never store prompts and replies (usage metadata is kept), and use only models whose provider keeps nothing")),
    field("Models that keep data", el("div", {},
      el("label", { class: "row" }, exception, "Allow models that keep data, even with zero data retention"),
      el("p", { class: "muted" }, `Off by default. With it on, members under the organization's zero data retention can use models whose provider keeps requests, and that provider still keeps their prompts: ${keptExample()}. Only owners change this, and the audit log records it.`),
      can("owners.manage") ? el("button", { onclick: () => act(() => api("PATCH", "/settings", { zdrAllowRetainingModels: exception.checked }), exception.checked ? "Models that keep data allowed" : "Only models that keep nothing") }, "Save exception") : null,
    )),
    field("Only models with zero data retention", el("div", {},
      el("label", { class: "row" }, only, "Everyone in the organization uses only models whose provider keeps nothing"),
      el("p", { class: "muted" }, "Applies to the whole organization, with or without zero data retention, and no exception lifts it."),
      editable ? el("button", { onclick: () => act(() => api("PATCH", "/settings", { onlyZeroRetentionModels: only.checked }), only.checked ? "Only models that keep nothing" : "Every model your plan offers") }, "Save") : null,
    )),
    field("Keep transcripts (days)", transcripts), field("Keep usage records (days)", usageDays), field("Keep audit log (days, 180 or more)", auditDays),
    editable ? el("div", { class: "row" }, el("button", { class: "primary", onclick: () => act(() => api("PATCH", "/settings", { zeroDataRetention: zero.checked, retentionDays: { transcripts: Number(transcripts.value), usage: Number(usageDays.value), audit: Number(auditDays.value) } }), "Retention saved") }, "Save retention"), el("button", { onclick: () => act(() => api("POST", "/compliance/retention/run"), "Retention applied") }, "Apply retention now")) : null,
    privacySection(s),
    fixed("collaboration") ? null : [
      el("h2", {}, "Connectors"),
      el("p", { class: "muted" }, "Remote connectors (MCP servers) can only reach hosts built into Seyali. List domains here to narrow that further; leave it empty to allow every built-in host. Connectors on the member's own computer are not affected."),
      field("Connector domains", connectors),
      can("settings.manage") ? el("button", { onclick: () => act(() => api("PATCH", "/settings", { collaboration: { connectorDomains: lines(connectors.value) } }), "Connector domains saved") }, "Save connector domains") : lock("settings.manage"),
    ],
  )
  if (can("compliance.read")) {
    const { holds } = await api("GET", "/compliance/legal-holds")
    const { members: everyone } = await api("GET", "/members")
    const who = el("select", {}, el("option", { value: "" }, "Everyone"), everyone.map((m) => el("option", { value: m.id }, m.email)))
    const reason = el("input", { placeholder: "Matter or case reference" })
    const from = el("input", { type: "date" })
    const to = el("input", { type: "date" })
    const range = () => `since=${from.value ? Date.parse(from.value) : 0}&until=${to.value ? Date.parse(to.value) + DAY : Date.now() + 1}`
    add(main, 
      el("h2", {}, "Legal holds"),
      holds.length ? el("table", {}, holds.map((h) => el("tr", {}, el("td", {}, h.member_id ? everyone.find((m) => m.id === h.member_id)?.email ?? h.member_id : "Everyone"), el("td", {}, h.reason), el("td", {}, date(h.created_at)), el("td", {}, h.released_at ? `released ${date(h.released_at)}` : editable ? el("button", { onclick: () => act(() => api("DELETE", `/compliance/legal-holds/${h.id}`), "Hold released") }, "Release") : el("span", { class: "chip warn" }, "active"))))) : el("p", { class: "muted" }, "No holds."),
      editable ? el("div", { class: "row" }, who, reason, el("button", { onclick: () => act(() => api("POST", "/compliance/legal-holds", { memberId: who.value || null, reason: reason.value }), "Hold placed") }, "Place hold")) : null,
      el("h2", {}, "Exports"),
      el("div", { class: "row" }, "From", from, "to", to),
      el("div", { class: "row" },
        can("compliance.export") ? el("button", { onclick: () => download(`/compliance/transcripts?format=ndjson&limit=2000&${range()}${who.value ? `&member=${who.value}` : ""}`, "seyali-transcripts.ndjson") }, "Transcripts (NDJSON)") : el("span", { class: "locked" }, "Transcript export needs compliance.export"),
        el("button", { onclick: () => download(`/audit?format=csv&limit=5000&${range()}`, "seyali-audit.csv") }, "Audit log (CSV)"),
      ),
    )
  }
  const audit = await api("GET", `/audit?since=${Date.now() - 30 * DAY}&limit=200`)
  add(main, 
    el("h2", {}, "Recent audit log"),
    el("table", {}, el("tr", {}, ["When", "Who", "Action", "Target", "From"].map((h) => el("th", {}, h))), audit.data.slice().reverse().map((row) => el("tr", {}, el("td", {}, date(row.ts)), el("td", {}, row.actor), el("td", {}, row.action), el("td", {}, row.target), el("td", { class: "muted" }, row.ip)))),
  )
}

async function providers(main) {
  if (state.organization?.ownProviders === false) return usableModels(main)
  const [{ providers: list }, { models, failures, notice }] = await Promise.all([api("GET", "/providers"), api("GET", "/providers/catalog")])
  const editable = can("owners.manage")
  add(main,
    el("p", { class: "muted" }, `Seyali clients use ${location.origin}/v1 with their own key. Each request goes to the first provider below that offers the model.`),
    lock("owners.manage"),
    el("table", {},
      el("tr", {}, ["Provider", "Kind", "Endpoint", "Prefix", "Models", "Keeps requests", "State", ""].map((h) => el("th", {}, h))),
      list.map((p) => el("tr", {},
        el("td", {}, p.name),
        el("td", {}, p.kind === "vertex" ? "Vertex AI" : "OpenAI-compatible"),
        el("td", { class: "muted" }, p.kind === "vertex" ? `${p.vertex.project} · ${p.vertex.location}` : p.baseURL),
        el("td", {}, p.prefix ? `${p.prefix}/` : ""),
        el("td", {}, p.models.length ? p.models.join(", ") : el("span", { class: "muted" }, "listed by the provider"),
          p.omitFields.length ? el("div", { class: "muted" }, `Leaves out: ${p.omitFields.join(", ")}`) : null),
        retentionCell(p.retention),
        el("td", {}, p.enabled ? el("span", { class: "chip ok" }, "on") : el("span", { class: "chip" }, "off")),
        el("td", { class: "row" },
          el("button", { onclick: () => act(async () => {
            const result = await api("POST", `/providers/${p.id}/test`)
            toast(result.ok ? `${p.name}: ${result.models.length} models` : `${p.name}: ${result.message}`, !result.ok)
          }) }, "Test"),
          editable ? el("button", { onclick: () => act(() => api("PATCH", `/providers/${p.id}`, { enabled: !p.enabled }), p.enabled ? "Provider turned off" : "Provider turned on") }, p.enabled ? "Turn off" : "Turn on") : null,
          editable ? el("button", { onclick: () => setOmitFields(p) }, "Refused fields") : null,
          editable ? el("button", { onclick: () => setRetention(p) }, "Retention") : null,
          editable ? el("button", { class: "danger", onclick: () => confirm(`Remove ${p.name}?`) && act(() => api("DELETE", `/providers/${p.id}`), "Provider removed") }, "Remove") : null,
        ),
      )),
    ),
    el("p", { class: "muted" }, RETENTION_HELP),
    failures.length ? el("p", { class: "muted" }, failures.map((f) => `${f.provider}: ${f.message}`).join(" · ")) : null,
    notice ? el("p", { class: "muted" }, notice) : null,
    el("h2", {}, "Models the providers offer"),
    el("p", { class: "muted" }, "Before access rules. Who may use each model is set in Agent & models. Accepts images decides whether Seyali Agent sends pictures people attach to that model; it starts on for OpenAI's gpt-4o, gpt-4.1, gpt-5 and gpt-6 models and off for the rest. Turn it on only for models that read images. Context and Max output are the model's limits in tokens, which Seyali Agent plans its requests around; Guard lowers any request for more output than Max output to it, and asks for Max output when a request names no limit. Leave them empty when unknown."),
    models.length
      ? el("table", {},
          el("tr", {}, ["Model", "Provider", "Accepts images", "Context", "Max output"].map((h) => el("th", {}, h))),
          models.map((m) => {
            const own = editable && m.providerId !== null
            const limit = (value, min) => el("input", { type: "number", min, step: 1, value: value ?? "", placeholder: "unknown", disabled: !own, onchange: () => setModelLimits(list, m, context.value, output.value) })
            const context = limit(m.context, 1024)
            const output = limit(m.output, 1)
            return el("tr", {},
              el("td", {}, m.id),
              el("td", {}, m.provider ?? el("span", { class: "muted" }, "Seyali")),
              el("td", {}, el("label", { class: "row" },
                el("input", { type: "checkbox", checked: m.images, disabled: !own, onchange: (event) => setImageInput(list, m, event.target.checked) }),
                m.providerId === null ? el("span", { class: "muted" }, "set by Seyali") : m.imagesSetByAdmin ? "set by an owner" : el("span", { class: "muted" }, "default"),
              )),
              el("td", {}, context),
              el("td", {}, output),
            )
          }),
        )
      : el("p", { class: "muted" }, "None yet. Add a provider below."),
  )
  if (!editable) return
  const kind = el("select", {}, el("option", { value: "openai" }, "OpenAI-compatible (vLLM, OpenAI, Gemini API, Together, Fireworks, Groq)"), el("option", { value: "vertex" }, "Google Vertex AI (service account)"))
  const name = el("input", { placeholder: "e.g. OpenAI" })
  const baseURL = el("input", { placeholder: "e.g. https://api.openai.com/v1" })
  const apiKey = el("input", { type: "password" })
  const project = el("input", { placeholder: "e.g. paraframes-ai" })
  const vertexLocation = el("input", { value: "global" })
  const serviceAccount = el("textarea", { placeholder: "Paste the service account's JSON key" })
  const prefix = el("input", { placeholder: "e.g. openai (optional)" })
  const modelList = el("textarea", { placeholder: "One model per line. Leave empty to use the provider's own list (not for Vertex AI)." })
  const customerHint = state.organization && state.organization.kind !== "internal"
    ? el("p", { class: "muted" }, "Use the provider's public https:// address. Addresses on private networks, this console's host or Tailscale can't be used.")
    : null
  const openaiFields = el("div", {}, field("Base URL", baseURL), customerHint, field("API key", apiKey))
  const vertexFields = el("div", { hidden: true }, field("Google Cloud project ID", project), field("Location", vertexLocation), field("Service account key", serviceAccount))
  kind.addEventListener("change", () => {
    openaiFields.hidden = kind.value !== "openai"
    vertexFields.hidden = kind.value !== "vertex"
  })
  add(main,
    el("h2", {}, "Add a provider"),
    field("Kind", kind), field("Name", name), openaiFields, vertexFields,
    field("Model name prefix", prefix), field("Models", modelList),
    el("button", { class: "primary", onclick: () => act(() => api("POST", "/providers", {
      name: name.value.trim(),
      kind: kind.value,
      baseURL: kind.value === "openai" ? baseURL.value.trim() || null : null,
      apiKey: kind.value === "openai" ? apiKey.value || null : null,
      vertex: kind.value === "vertex" ? { project: project.value.trim(), location: vertexLocation.value.trim() || "global", serviceAccount: serviceAccount.value } : null,
      prefix: prefix.value.trim() || null,
      models: lines(modelList.value),
    }), "Provider added") }, "Add provider"),
  )
}

async function usableModels(main) {
  const { models, notice } = await api("GET", "/providers/catalog")
  const planLabel = PLAN_LABELS[state.organization.plan]
  const tokens = (value) => (value === null ? el("span", { class: "muted" }, "unknown") : Number(value).toLocaleString())
  const notes = (m) => [m.vetted ? "vetted access only" : null, m.premium ? "Premium seats only" : null].filter(Boolean).join(", ")
  add(main,
    el("p", { class: "muted" }, `Your organization uses the models Seyali offers on its plan. Seyali clients use ${location.origin}/v1 with their own key. Who may use each model is set in Agent & models. Connecting your own model endpoints is part of Enterprise.`),
    notice ? el("p", { class: "muted" }, notice) : null,
    el("h2", {}, planLabel ? `Models the ${planLabel} plan offers` : "Models your plan offers"),
    models.length
      ? el("table", {},
          el("tr", {}, ["Model", "Data retention", "Accepts images", "Context", "Max output", ""].map((h) => el("th", {}, h))),
          models.map((m) => el("tr", {},
            el("td", {}, m.id),
            el("td", { class: "muted" }, m.retention?.label ?? ""),
            el("td", {}, m.images ? "yes" : "no"),
            el("td", {}, tokens(m.context)),
            el("td", {}, tokens(m.output)),
            el("td", { class: "muted" }, notes(m)),
          )),
        )
      : el("p", { class: "muted" }, "No models are available to your organization right now."),
  )
}

const RETENTION_HELP = "Data retention says whether the company that runs a model keeps the requests sent to it. A model server on this console's own host keeps nothing. OpenAI keeps API requests for up to 30 days for abuse monitoring, unless it has approved zero data retention for the account. Where zero data retention is on, members can use only models whose provider keeps nothing."

function retentionText(r) {
  if (!r || r.kind === "none") return "Not kept"
  return r.days === null || r.days === undefined ? "Kept by the provider for an unknown time" : `Kept by the provider for up to ${r.days} days`
}

function retentionCell(r, showNote = true) {
  return el("td", {}, r?.kind === "none" ? el("span", { class: "chip ok" }, "Not kept") : el("span", { class: "chip warn" }, retentionText(r)), showNote && r?.note ? el("div", { class: "muted" }, r.note) : null)
}

function setRetention(provider, call = api) {
  const current = provider.retention.kind === "none" ? "none" : provider.retention.days ?? "unknown"
  const answer = prompt(`How long does ${provider.name} keep the requests Guard sends it? Type none if it keeps nothing (a model server on this console's host), a number of days, or unknown.`, String(current))
  if (answer === null) return
  const value = answer.trim().toLowerCase()
  if (value === "none") return act(() => call("PATCH", `/providers/${provider.id}`, { retention: { kind: "none" } }), `${provider.name} keeps nothing`)
  const days = value === "unknown" || value === "" ? null : Number(value)
  if (days !== null && (!Number.isInteger(days) || days < 1)) return toast("Type none, a whole number of days, or unknown", true)
  const note = prompt("A note for admins, such as why the provider keeps requests (optional)", provider.retention.note ?? "")
  return act(() => call("PATCH", `/providers/${provider.id}`, { retention: { kind: "provider", days, ...(note ? { note } : {}) } }), `${provider.name}: ${retentionText({ kind: "provider", days })}`)
}

function setCreditPrice(list, model, call = staffApi) {
  const provider = list.find((p) => p.id === model.providerId)
  if (!provider) return
  const current = model.priceSet && model.price ? `${model.price.input} ${model.price.output}` : ""
  const answer = prompt(`Credits for ${model.id} per million tokens: input, then output, such as 150 600. Leave empty to clear it${model.selfHosted ? " (a self-hosted model then costs nothing)" : " (customers then can't use it)"}.`, current)
  if (answer === null) return
  const [input, output] = answer.trim().split(/[\s,]+/).filter(Boolean).map(Number)
  const others = Object.fromEntries(Object.entries(provider.credits).filter(([upstream]) => upstream !== model.upstream))
  if (answer.trim() === "") return act(() => call("PATCH", `/providers/${provider.id}`, { credits: others }), `${model.id}: price cleared`)
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) return toast("Type two numbers: input and output credits per million tokens", true)
  return act(() => call("PATCH", `/providers/${provider.id}`, { credits: { ...others, [model.upstream]: { input, output } } }), `${model.id}: ${input} and ${output} credits per million tokens`)
}

const OMITTABLE = "reasoning_effort, temperature, top_p, parallel_tool_calls, tool_choice, stream_options, max_tokens, max_completion_tokens, seed, stop, presence_penalty, frequency_penalty, logprobs, top_logprobs, response_format, user, verbosity"

function setOmitFields(provider, call = api) {
  const answer = prompt(`Request fields ${provider.name} refuses, which Guard leaves out of every request to it (comma-separated). Leaving out stream_options stops token counts for streamed replies. Allowed: ${OMITTABLE}`, provider.omitFields.join(", "))
  if (answer === null) return
  const omitFields = answer.split(",").map((item) => item.trim()).filter(Boolean)
  return act(() => call("PATCH", `/providers/${provider.id}`, { omitFields }), omitFields.length ? `${provider.name} leaves out ${omitFields.join(", ")}` : `${provider.name} gets every field`)
}

function setModelLimits(list, model, context, output, call = api) {
  const provider = list.find((p) => p.id === model.providerId)
  if (!provider) return
  const tokens = (value) => value.trim() === "" ? null : Number(value)
  const limits = { context: tokens(context), output: tokens(output) }
  const others = Object.fromEntries(Object.entries(provider.modelLimits).filter(([upstream]) => upstream !== model.upstream))
  const modelLimits = limits.context === null && limits.output === null ? others : { ...others, [model.upstream]: limits }
  const said = [limits.context === null ? null : `${limits.context} context`, limits.output === null ? null : `at most ${limits.output} output`].filter(Boolean).join(", ")
  return act(() => call("PATCH", `/providers/${provider.id}`, { modelLimits }), said ? `${model.id}: ${said}` : `${model.id}: limits unknown`)
}

function setImageInput(list, model, images, call = api) {
  const provider = list.find((p) => p.id === model.providerId)
  if (!provider) return
  return act(() => call("PATCH", `/providers/${provider.id}`, { imageInput: { ...provider.imageInput, [model.upstream]: images } }), images ? `${model.id} accepts images` : `${model.id} no longer gets images`)
}

async function libraryPage(main) {
  const [{ plugins }, { groups: allGroups }, { skills: builtins, offeredModels }] = await Promise.all([api("GET", "/library"), api("GET", "/groups"), api("GET", "/library/builtin")])
  const askModels = (current) => {
    const answer = prompt(`Models this skill is offered to, comma-separated. Leave empty for every model. Guard offers: ${offeredModels.join(", ") || "no models right now"}`, current.join(", "))
    return answer === null ? null : answer.split(",").map((item) => item.trim()).filter(Boolean)
  }
  const setItemModels = (p, item) => {
    const models = askModels(item.models)
    if (models === null) return
    return act(() => api("PUT", `/library/${p.id}/items/${item.id}/models`, { models }), models.length ? `${item.title} is offered only to ${models.join(", ")}` : `${item.title} is offered to every model`)
  }
  const addBuiltin = (b) => {
    const models = askModels(b.models.length ? b.models : offeredModels.filter((id) => /cyber|secur/i.test(id)))
    if (models === null) return
    return act(() => api("POST", `/library/builtin/${b.name}`, { orgWide: true, models }), `${b.title} is in the Library, shared with everyone and offered to ${models.join(", ") || "every model"}`)
  }
  const sharedWith = (p) => p.access.map((grant) => grant.orgWide ? "everyone" : grant.teamId ? `group ${allGroups.find((g) => g.id === grant.teamId)?.name ?? ""}` : "a person").join(", ") || "only the owner"
  add(main,
    el("p", { class: "muted" }, "Skills, agents and commands shared through Seyali. Members publish from the desktop app or ask their agent to save a skill; skills shared with them reach their agent automatically."),
    el("table", {},
      el("tr", {}, ["Name", "Owner", "Contents", "Models", "Shared with", "State", ""].map((h) => el("th", {}, h))),
      plugins.map((p) => el("tr", {},
        el("td", {}, p.name, p.description ? el("div", { class: "muted" }, p.description) : null),
        el("td", {}, p.owner),
        el("td", {}, p.items.map((item) => `${item.objectType} ${item.currentRelativePath}${item.files.length ? ` and ${item.files.length} file${item.files.length === 1 ? "" : "s"}` : ""}`).join(", ")),
        el("td", {}, p.items.filter((item) => item.objectType === "skill").map((item) => el("div", { class: "row" },
          item.models.length ? item.models.join(", ") : "every model",
          el("button", { onclick: () => setItemModels(p, item) }, "Change"),
        ))),
        el("td", {}, sharedWith(p)),
        el("td", {}, p.status === "active" ? el("span", { class: "chip ok" }, "active") : el("span", { class: "chip" }, "archived")),
        el("td", { class: "row" },
          p.access.some((grant) => grant.orgWide)
            ? el("button", { onclick: () => act(() => api("DELETE", `/library/${p.id}/access/orgwide_${p.id}`), "No longer shared with everyone") }, "Unshare everyone")
            : el("button", { onclick: () => act(() => api("POST", `/library/${p.id}/access`, { orgWide: true }), "Shared with everyone") }, "Share with everyone"),
          p.status === "active"
            ? el("button", { class: "danger", onclick: () => act(() => api("POST", `/library/${p.id}/archive`), "Archived") }, "Archive")
            : el("button", { onclick: () => act(() => api("POST", `/library/${p.id}/restore`), "Restored") }, "Restore"),
        ),
      )),
    ),
  )
  add(main,
    el("h2", {}, "Ready-made skills"),
    el("p", { class: "muted" }, "Skills that come with the console, with their helper scripts. Adding one again updates it to the version this console ships."),
    el("table", {},
      el("tr", {}, ["Skill", "Files", "Models", "State", ""].map((h) => el("th", {}, h))),
      builtins.map((b) => el("tr", {},
        el("td", {}, b.title, el("div", { class: "muted" }, b.description)),
        el("td", {}, ["SKILL.md", ...b.files].join(", ")),
        el("td", {}, b.models.length ? b.models.join(", ") : b.needsModels ? "chosen when added" : "every model"),
        el("td", {}, b.pluginId ? el("span", { class: b.status === "active" ? "chip ok" : "chip" }, b.orgWide ? `${b.status}, everyone` : b.status) : el("span", { class: "chip" }, "not added")),
        el("td", { class: "row" },
          el("button", { class: b.pluginId ? undefined : "primary", onclick: () => addBuiltin(b) }, b.pluginId ? "Update and share with everyone" : "Add and share with everyone"),
        ),
      )),
    ),
  )
  const name = el("input", { placeholder: "e.g. Release notes" })
  const description = el("input", { placeholder: "e.g. Write release notes from merged pull requests" })
  const body = el("textarea", { placeholder: "What the agent should do when this skill applies" })
  const everyone = el("input", { type: "checkbox", checked: true })
  add(main,
    el("h2", {}, "Add a skill"),
    field("Name", name), field("Description", description), field("Instructions (SKILL.md)", body),
    field("Share with everyone", el("label", { class: "row" }, everyone, "Every member's agent can use it")),
    el("button", { class: "primary", onclick: () => act(() => api("POST", "/library", {
      name: name.value.trim(),
      description: description.value.trim(),
      orgWide: everyone.checked,
      components: [{ type: "skill", input: { rawSourceText: body.value, metadata: { name: name.value.trim(), description: description.value.trim() } } }],
    }), "Skill added") }, "Add skill"),
  )
}

async function artifactsPage(main) {
  const [{ artifacts }, { groups: allGroups }] = await Promise.all([api("GET", "/artifacts"), api("GET", "/groups")])
  const sharedWith = (a) => a.access.map((grant) => grant.orgWide ? "everyone" : grant.teamId ? `group ${allGroups.find((g) => g.id === grant.teamId)?.name ?? ""}` : "a person").join(", ") || "only the owner"
  add(main,
    el("p", { class: "muted" }, "Interactive views that agents build in chat. Each one is private to its owner until they share it with people, groups or everyone from Seyali Agent. Deleting one removes its saved data too."),
    artifacts.length ? el("table", {},
      el("tr", {}, ["Artifact", "Owner", "Shared with", "Revisions", "Saved rows", "Updated", ""].map((h) => el("th", {}, h))),
      artifacts.map((a) => el("tr", {},
        el("td", {}, el("a", { href: a.url, target: "_blank", rel: "noopener" }, a.title), a.description ? el("div", { class: "muted" }, a.description) : null),
        el("td", {}, a.owner),
        el("td", {}, sharedWith(a)),
        el("td", { class: "num" }, a.revisions),
        el("td", { class: "num" }, a.rows),
        el("td", {}, new Date(a.updatedAt).toLocaleString()),
        el("td", { class: "row" },
          el("button", { class: "danger", onclick: () => confirm(`Delete ${a.title} and its saved data?`) && act(() => api("DELETE", `/artifacts/${a.id}`), "Artifact deleted") }, "Delete"),
        ),
      )),
    ) : el("p", {}, "No artifacts yet. Members build them by asking their agent for an interactive view."),
  )
}

async function connectorsPage(main) {
  const [{ connectors }, settings, { groups: allGroups }] = await Promise.all([api("GET", "/connectors"), api("GET", "/settings"), api("GET", "/groups")])
  const domains = settings.collaboration.connectorDomains
  const who = (c) => c.access.orgWide ? "everyone" : [...c.access.teamIds.map((id) => `group ${allGroups.find((g) => g.id === id)?.name ?? ""}`), ...(c.access.memberIds.length ? [`${c.access.memberIds.length} people`] : [])].join(", ") || "nobody"
  add(main,
    el("p", { class: "muted" }, domains.length
      ? `Connectors are MCP servers inside your network. They must be in your connector domains (${domains.join(", ")}). The console holds their keys and passes each agent's calls through.`
      : "No connector domains are listed, so no connectors can be added. List your internal domains under Data & compliance › Connectors."),
    el("table", {},
      el("tr", {}, ["Connector", "Address", "Key", "Who can use it", "State", ""].map((h) => el("th", {}, h))),
      connectors.map((c) => el("tr", {},
        el("td", {}, c.name, c.description ? el("div", { class: "muted" }, c.description) : null),
        el("td", { class: "muted" }, c.url),
        el("td", {}, c.authType === "none" ? "none" : c.credentialMode === "per_member" ? "each person's own" : c.sharedKey ? "shared, set" : el("span", { class: "chip warn" }, "shared, missing")),
        el("td", {}, who(c)),
        el("td", {}, c.enabled ? el("span", { class: "chip ok" }, "on") : el("span", { class: "chip" }, "off")),
        el("td", { class: "row" },
          c.authType === "apikey" && c.credentialMode === "shared" ? el("button", { onclick: () => { const key = prompt(`New shared key for ${c.name}`); if (key) void act(() => api("PUT", `/connectors/${c.id}/shared-key`, { apiKey: key }), "Key saved") } }, "Set key") : null,
          el("button", { onclick: () => act(() => api("POST", `/connectors/${c.id}/${c.enabled ? "disable" : "enable"}`), c.enabled ? "Turned off" : "Turned on") }, c.enabled ? "Turn off" : "Turn on"),
          el("button", { class: "danger", onclick: () => confirm(`Remove ${c.name}?`) && act(() => api("DELETE", `/connectors/${c.id}`), "Connector removed") }, "Remove"),
        ),
      )),
    ),
  )
  if (!domains.length) return
  const name = el("input", { placeholder: "e.g. Internal wiki" })
  const url = el("input", { placeholder: `e.g. https://wiki.${domains[0]}/mcp` })
  const auth = el("select", {}, el("option", { value: "none" }, "No key"), el("option", { value: "shared" }, "One shared key"), el("option", { value: "per_member" }, "Each person's own key"))
  const key = el("input", { type: "password", placeholder: "Shared key (for one shared key)" })
  const audience = el("select", {}, el("option", { value: "" }, "Everyone"), allGroups.map((g) => el("option", { value: g.id }, `Group: ${g.name}`)))
  add(main,
    el("h2", {}, "Add a connector"),
    field("Name", name), field("MCP address", url), field("Authentication", auth), field("Key", key), field("Who can use it", audience),
    el("button", { class: "primary", onclick: () => act(() => api("POST", "/connectors", {
      name: name.value.trim(),
      url: url.value.trim(),
      authType: auth.value === "none" ? "none" : "apikey",
      credentialMode: auth.value === "per_member" ? "per_member" : "shared",
      ...(auth.value === "shared" && key.value ? { apiKey: key.value } : {}),
      access: audience.value ? { orgWide: false, teamIds: [audience.value], memberIds: [] } : { orgWide: true, teamIds: [], memberIds: [] },
    }), "Connector added") }, "Add connector"),
  )
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const clock = (hour, minute = 0) => `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`

function scheduleSummary(schedule) {
  const zone = schedule.timezone ? ` (${schedule.timezone})` : ""
  const days = (list) => (list.length === 7 ? "every day" : list.map((day) => WEEKDAYS[day]).join(", "))
  if (schedule.kind === "once") return `Once, ${date(schedule.at)}`
  if (schedule.kind === "daily") return `Daily at ${clock(schedule.hour, schedule.minute)}${zone}`
  if (schedule.kind === "weekly") return `${days(schedule.daysOfWeek)} at ${clock(schedule.hour, schedule.minute)}${zone}`
  if (schedule.kind === "interval") return `Every ${schedule.everyHours} h from ${clock(schedule.startHour)} to ${clock(schedule.endHour % 24)}, ${days(schedule.daysOfWeek)}${zone}`
  if (schedule.kind === "calendar") return "Around meetings (not available)"
  return "Only when started"
}

const RUN_CHIP = { succeeded: "chip ok", failed: "chip bad", skipped: "chip warn" }
const STATE_CHIP = { active: "chip ok", needs_attention: "chip warn" }
const STATE_LABEL = { active: "on", inactive: "off", needs_attention: "needs attention", archived: "archived" }

async function automationsPage(main) {
  const { automations, runs, cloudWorker } = await api("GET", "/automations")
  const manage = state.me.role === "owner" || state.me.role === "admin"
  const who = (owner) => owner.name || owner.email
  add(main,
    el("p", { class: "muted" }, "People create Automations in Seyali Agent. Desktop Automations run on the owner's computer while Seyali Agent is open and signed in. Cloud Automations run on this console's worker with the owner's own access."),
    el("div", { class: "row" }, "Cloud worker:", cloudWorker.available ? el("span", { class: "chip ok" }, "running") : el("span", { class: "chip" }, "not running"), cloudWorker.lastSeenAt ? el("span", { class: "muted" }, `last seen ${date(cloudWorker.lastSeenAt)}`) : null),
    automations.length
      ? el("table", {},
          el("tr", {}, ["Automation", "Owner", "Schedule", "Runs on", "State", "Next run", "Last run", ""].map((h) => el("th", {}, h))),
          automations.map((a) => el("tr", {},
            el("td", {}, a.name, el("div", { class: "muted" }, a.model.modelId)),
            el("td", {}, who(a.owner)),
            el("td", {}, scheduleSummary(a.schedule)),
            el("td", {}, a.executionTarget === "cloud" ? "cloud" : "desktop"),
            el("td", {}, el("span", { class: STATE_CHIP[a.state] ?? "chip" }, STATE_LABEL[a.state] ?? a.state), a.attention ? el("div", { class: "muted" }, a.attention.message) : null),
            el("td", {}, date(a.nextDueAt)),
            el("td", {}, a.latestRun ? el("span", { class: RUN_CHIP[a.latestRun.status] ?? "chip" }, a.latestRun.status) : el("span", { class: "muted" }, "never"), a.latestRun?.error ? el("div", { class: "muted" }, a.latestRun.error.message) : null),
            el("td", {}, manage && (a.state === "active" || a.state === "needs_attention")
              ? el("button", { class: "danger", onclick: () => confirm(`Turn off ${a.name} for ${who(a.owner)}?`) && act(() => api("POST", `/automations/${a.id}/deactivate`), "Automation turned off") }, "Turn off")
              : null),
          )),
        )
      : el("p", { class: "muted" }, "No Automations yet."),
    el("h2", {}, "Recent runs"),
    runs.length
      ? el("table", {},
          el("tr", {}, ["Started", "Automation", "Owner", "Runs on", "Status", "Problem", ""].map((h) => el("th", {}, h))),
          runs.map((r) => el("tr", {},
            el("td", {}, date(r.startedAt ?? r.createdAt)),
            el("td", {}, r.automationName, r.oneOff ? el("div", { class: "muted" }, "one-off") : null),
            el("td", {}, who(r.owner)),
            el("td", {}, r.executionTarget),
            el("td", {}, el("span", { class: RUN_CHIP[r.status] ?? "chip" }, r.status), r.attemptCount > 1 ? el("div", { class: "muted" }, `attempt ${r.attemptCount}`) : null),
            el("td", { class: "muted" }, r.error ? r.error.message : ""),
            el("td", {}, manage && ["queued", "claimed", "running"].includes(r.status)
              ? el("button", { onclick: () => act(() => api("POST", `/automation-runs/${r.id}/cancel`), "Cancel requested") }, "Cancel")
              : null),
          )),
        )
      : el("p", { class: "muted" }, "No runs yet."),
  )
}

async function myKeys(main) {
  const { keys } = await api("GET", "/me/keys")
  const name = el("input", { placeholder: "Laptop", value: "Laptop" })
  add(main, 
    el("pre", { class: "secret" }, `export PARAFRAMES_MODEL_BASE_URL=${location.origin}/v1\nexport PARAFRAMES_MODEL_API_KEY=<your key>`),
    keyTable(keys),
    el("div", { class: "row" }, name, el("button", { class: "primary", onclick: () => issueSecret("/me/keys", { name: name.value }) }, "Create CLI key")),
  )
}

// ---------- vetted access ----------

const APPLICATION_STATUS = {
  submitted: ["Waiting for review", ""],
  needs_info: ["Needs more information", "warn"],
  approved: ["Approved", "ok"],
  rejected: ["Not approved", "bad"],
  expired: ["Expired", "warn"],
  revoked: ["Revoked", "bad"],
}
const GRANT_STATE = { active: ["Active", "ok"], expiring: ["Expiring soon", "warn"], expired: ["Expired", "bad"], revoked: ["Revoked", "bad"] }
const chipFor = (table, key) => el("span", { class: `chip ${table[key]?.[1] ?? ""}` }, table[key]?.[0] ?? key)
const day = (ms) => (ms ? new Date(ms).toLocaleDateString() : "")
const FIELD_LABELS = {
  companyName: "Legal company name",
  website: "Website",
  companyCountry: "Country of incorporation",
  applicantCountry: "Your country",
  "securityLead.name": "Security lead's name",
  "securityLead.role": "Security lead's role",
  "securityLead.email": "Security lead's work email",
  useCase: "Use case",
  systems: "Systems in scope",
  systemsAuthorized: "Authorization",
  people: "People who need access",
  models: "Models",
  aupAccepted: "Acceptable use policy",
}

function aupView(text) {
  return el("div", { class: "aup", tabindex: 0 }, text.split(/\n{2,}/).map((block) => {
    const heading = block.match(/^(#{1,3}) (.*)$/)
    if (!heading) return el("p", {}, block)
    return el(heading[1].length === 1 ? "h3" : "h4", {}, heading[2])
  }))
}

function problems(error) {
  if (!error.issues?.length) return el("p", {}, error.message)
  return el("ul", {}, error.issues.map((issue) => el("li", {}, `${FIELD_LABELS[issue.path] ?? FIELD_LABELS[issue.path.split(".").slice(0, -1).join(".")] ?? issue.path}: ${issue.message}`)))
}

async function vettedAccessPage(main) {
  const view = await api("GET", "/vetted-access")
  add(main, el("p", { class: "muted" }, `Some models are offered only to security teams that ParaFrames has vetted, for defensive work on systems they own or are authorized to test. Your company applies once, a cyber reviewer checks the application, and the people it approves can use the model for ${view.grantDays} days, then renew.`))
  if (!view.models.length) return add(main, el("p", { class: "muted" }, "No model needs vetted access in this organization."))
  add(main,
    el("h2", {}, "Models"),
    el("table", {}, el("tr", {}, el("th", {}, "Model"), el("th", {}, "For you")), view.models.map((m) => el("tr", {}, el("td", {}, m.model), el("td", {}, m.status === "granted" ? el("span", { class: "chip ok" }, "Available") : el("span", { class: "chip warn" }, "Requires approval"))))),
  )
  if (view.grants.length)
    add(main,
      el("h2", {}, "Your access"),
      el("table", {}, el("tr", {}, ["Model", "Company", "State", "Expires", ""].map((h) => el("th", {}, h))),
        view.grants.map((g) => el("tr", {}, el("td", {}, g.model), el("td", {}, g.companyName), el("td", {}, chipFor(GRANT_STATE, g.state), g.revokeReason ? el("div", { class: "muted" }, g.revokeReason) : null), el("td", {}, day(g.expiresAt)), el("td", {}, g.renewable ? el("button", { class: "primary", onclick: () => renewDialog(view, g) }, "Renew") : null)))),
      el("p", { class: "muted" }, `You can renew in the last ${view.renewWithinDays} days before access expires, and up to ${view.renewWithinDays} days after. After that, apply again.`),
    )
  const open = view.applications.find((a) => a.status === "submitted" || a.status === "needs_info")
  for (const application of view.applications) add(main, applicationCard(view, application))
  if (open) return
  if (view.applications.length) add(main, el("details", { class: "card" }, el("summary", {}, el("b", {}, "Apply again")), applicationForm(view, null)))
  else add(main, el("h2", {}, "Apply for vetted access"), applicationForm(view, null))
}

function applicationCard(view, a) {
  const editing = sessionStorage.getItem("seyali-vetted-edit") === a.id
  const editable = a.status === "submitted" || a.status === "needs_info"
  const card = el("section", { class: "card" },
    el("h2", {}, a.companyName, " ", chipFor(APPLICATION_STATUS, a.status)),
    el("p", { class: "muted" }, `Submitted ${date(a.submittedAt)} for ${a.models.join(", ")}. People: ${a.people.map((p) => `${p.email}${p.member ? "" : " (invited)"}`).join(", ")}.`),
    a.message ? el("div", { class: a.status === "needs_info" ? "notice warn" : "notice" }, el("b", {}, a.status === "needs_info" ? "The reviewer asks: " : "Reason: "), a.message) : null,
    editable || a.domainVerifiedAt ? domainBox(a, `/vetted-access/applications/${a.id}/verify-domain`) : null,
    editable && !editing ? el("div", { class: "row" }, el("button", { onclick: () => { sessionStorage.setItem("seyali-vetted-edit", a.id); void render() } }, a.status === "needs_info" ? "Answer and resubmit" : "Edit application")) : null,
  )
  if (editable && editing) add(card, applicationForm(view, a))
  return card
}

function domainBox(a, checkPath, call = api) {
  return el("div", {},
    a.domainVerifiedAt
      ? el("p", {}, el("span", { class: "chip ok" }, "Domain verified"), ` ${a.domain} on ${date(a.domainVerifiedAt)}`)
      : el("p", {}, el("span", { class: "chip warn" }, "Domain not verified"), ` Add this TXT record to the DNS for ${a.domain}, then check it.`),
    el("pre", { class: "secret" }, `Name:  ${a.dnsRecord.name}\nType:  TXT\nValue: ${a.dnsRecord.value}`),
    a.domainCheck ? el("p", { class: "muted" }, `Last check ${date(a.domainCheckedAt)}: ${a.domainCheck}`) : null,
    el("div", { class: "row" }, el("button", { onclick: () => act(async () => toast((await call("POST", checkPath)).message)) }, "Check DNS now")),
  )
}

function applicationForm(view, e) {
  const place = (value) => el("select", {}, el("option", { value: "" }, "Choose"), view.places.map((p) => el("option", { value: p.code, selected: p.code === value }, p.name)))
  const input = (value, attrs = {}) => el("input", { value: value ?? "", ...attrs })
  const company = input(e?.companyName, { maxlength: 200, placeholder: "As registered" })
  const website = input(e?.website, { placeholder: "https://example.com" })
  const companyCountry = place(e?.companyCountry)
  const applicantCountry = place(e?.applicantCountry)
  const leadName = input(e?.securityLead.name, { maxlength: 120 })
  const leadRole = input(e?.securityLead.role, { maxlength: 120, placeholder: "e.g. Head of Security" })
  const leadEmail = input(e?.securityLead.email, { type: "email", placeholder: "At the company's domain" })
  const counter = el("div", { class: "muted" })
  const useCase = el("textarea", { maxlength: 4000, placeholder: "What the team will use the model for, on which kind of work, and why it needs this model", oninput: () => (counter.textContent = `${useCase.value.length} of 4,000 characters`) }, e?.useCase ?? "")
  counter.textContent = `${useCase.value.length} of 4,000 characters`
  const systems = el("textarea", { maxlength: 4000, placeholder: "Domains, applications, repositories or networks, one per line" }, e?.systems ?? "")
  const authorized = el("input", { type: "checkbox", checked: Boolean(e) })
  const people = el("textarea", { placeholder: "One work email per line" }, (e ? e.people.map((p) => p.email) : [state.me.email]).join("\n"))
  const models = view.models.map((m) => el("input", { type: "checkbox", value: m.model, checked: e ? e.models.includes(m.model) : true }))
  const accept = el("input", { type: "checkbox" })
  const errors = el("div", { class: "errors", role: "alert" })
  const submit = async () => {
    const body = {
      companyName: company.value,
      website: website.value,
      companyCountry: companyCountry.value,
      applicantCountry: applicantCountry.value,
      securityLead: { name: leadName.value, role: leadRole.value, email: leadEmail.value },
      useCase: useCase.value,
      systems: systems.value,
      systemsAuthorized: authorized.checked,
      people: lines(people.value),
      models: models.filter((box) => box.checked).map((box) => box.value),
      aupVersion: view.aup.version,
      aupAccepted: accept.checked,
    }
    try {
      await api(e ? "PUT" : "POST", e ? `/vetted-access/applications/${e.id}` : "/vetted-access/applications", body)
      sessionStorage.removeItem("seyali-vetted-edit")
      toast(e ? "Application resubmitted" : "Application submitted")
      await render()
    } catch (error) {
      errors.replaceChildren(problems(error))
      errors.scrollIntoView({ block: "nearest" })
    }
  }
  return el("div", { class: "form" },
    field("Legal company name", company),
    field("Company website", website),
    field("Country of incorporation", companyCountry),
    field("Your country", applicantCountry),
    field("Security lead's name", leadName),
    field("Security lead's role", leadRole),
    field("Security lead's work email", leadEmail),
    field("Use case", el("div", {}, useCase, counter)),
    field("Systems in scope", systems),
    field("Authorization", el("label", { class: "row" }, authorized, "The company owns these systems or is authorized in writing to test them")),
    field("People who need access", el("div", {}, people, el("div", { class: "muted" }, "Everyone needs an email at the company's domain. People who are not members yet get access once they sign in with that email."))),
    field("Models", el("div", {}, models.map((box) => el("label", { class: "row" }, box, box.value)))),
    field(`Acceptable use policy, version ${view.aup.version}`, el("div", {}, aupView(view.aup.text), el("label", { class: "row" }, accept, "I accept this policy for the company and everyone listed"))),
    el("p", { class: "muted" }, view.monitoring),
    errors,
    el("div", { class: "row" },
      el("button", { class: "primary", onclick: submit }, e ? "Resubmit application" : "Submit application"),
      e ? el("button", { onclick: () => { sessionStorage.removeItem("seyali-vetted-edit"); void render() } }, "Cancel") : null,
    ),
  )
}

function renewDialog(view, grant) {
  const boxes = [
    "The company is still authorized to test the systems in scope",
    "The use case has not changed",
    `I accept the acceptable use policy, version ${view.aup.version}`,
  ].map((label) => [el("input", { type: "checkbox" }), label])
  const errors = el("div", { class: "errors", role: "alert" })
  const dialog = el("dialog", {},
    el("h2", {}, `Renew access to ${grant.model}`),
    aupView(view.aup.text),
    boxes.map(([box, label]) => el("label", { class: "row" }, box, label)),
    errors,
    el("div", { class: "row" },
      el("button", { class: "primary", onclick: async () => {
        try {
          await api("POST", `/vetted-access/grants/${grant.id}/renew`, { stillAuthorized: boxes[0][0].checked, useCaseUnchanged: boxes[1][0].checked, aupAccepted: boxes[2][0].checked, aupVersion: view.aup.version })
          dialog.close()
          toast("Access renewed")
          await render()
        } catch (error) {
          errors.replaceChildren(problems(error))
        }
      } }, "Renew for another year"),
      el("button", { onclick: () => dialog.close() }, "Cancel"),
    ),
  )
  document.body.append(dialog)
  dialog.showModal()
}

const CYBER_FILTERS = ["submitted", "needs_info", "approved", "rejected", "expired", "revoked", "all"]

function reviewCall(orgId) {
  if (!state.staff || !orgId) return api
  return (method, path, body) => staffApi(method, path.replace(/^\/cyber-review\//, `/cyber-review/orgs/${orgId}/`), body)
}

async function cyberReviewPage(main) {
  const filter = sessionStorage.getItem("seyali-cyber-filter") ?? "submitted"
  const list = state.staff ? staffApi : api
  const [{ applications }, { grants }] = await Promise.all([list("GET", `/cyber-review/applications${filter === "all" ? "" : `?status=${filter}`}`), list("GET", "/cyber-review/grants")])
  const selected = applications.find((a) => a.id === sessionStorage.getItem("seyali-cyber-app")) ?? applications[0]
  const statusFilter = el("select", { onchange: (event) => { sessionStorage.setItem("seyali-cyber-filter", event.target.value); void render() } },
    CYBER_FILTERS.map((value) => el("option", { value, selected: value === filter }, value === "all" ? "All applications" : APPLICATION_STATUS[value][0])))
  const side = el("div", { class: "list" },
    el("div", { class: "row" }, statusFilter),
    applications.length
      ? applications.map((a) => el("a", { href: "#cyber-review", class: a === selected ? "active" : "", onclick: () => { sessionStorage.setItem("seyali-cyber-app", a.id); void render() } }, el("div", {}, a.companyName), el("div", { class: "muted" }, `${a.orgName ? `${a.orgName}, ` : ""}${a.domain}, ${day(a.submittedAt)}`), chipFor(APPLICATION_STATUS, a.status)))
      : el("p", { class: "muted" }, "No applications with this status."),
  )
  const detail = el("div", {}, selected ? await reviewDetail(selected.id, reviewCall(selected.orgId)) : null)
  add(main,
    el("p", { class: "muted" }, state.staff ? "Applications from every customer organization and from ParaFrames. Check each one against the checklist before approving. Monitoring shows usage metadata only: no prompts, responses, file names or findings are kept." : "Check each application against the checklist before approving. Monitoring shows usage metadata only: no prompts, responses, file names or findings are kept."),
    el("div", { class: "split" }, side, detail),
    el("h2", {}, "Access and usage"),
    grantsTable(grants, true),
  )
}

async function reviewDetail(id, api) {
  const { application: a } = await api("GET", `/cyber-review/applications/${id}`)
  const open = a.status === "submitted" || a.status === "needs_info"
  const pre = (text) => el("div", { class: "pre" }, text)
  const people = a.people.map((p) => el("input", { type: "checkbox", value: p.email, checked: true }))
  const reason = el("textarea", { placeholder: "Shown to the applicant" })
  const allDone = a.checklist.every((item) => item.done)
  const path = `/cyber-review/applications/${a.id}`
  return el("div", {},
    el("h2", {}, a.companyName, " ", chipFor(APPLICATION_STATUS, a.status)),
    el("table", { class: "facts" },
      [
        ["Legal name", a.companyName],
        ["Website", el("a", { href: a.website.startsWith("http") ? a.website : `https://${a.website}`, target: "_blank", rel: "noopener noreferrer" }, a.website)],
        ["Country of incorporation", a.companyCountryName],
        ["Applicant", `${a.applicantEmail}, in ${a.applicantCountryName}`],
        ["Security lead", `${a.securityLead.name}, ${a.securityLead.role}, ${a.securityLead.email}`],
        ["Use case", pre(a.useCase)],
        ["Systems in scope", pre(a.systems)],
        ["Authorization attested", date(a.systemsAttestedAt)],
        ["Models", a.models.join(", ")],
        ["People", a.people.map((p) => el("span", { class: "chip" }, p.member ? p.email : `${p.email} (invited)`))],
        ["Policy accepted", `Version ${a.aupVersion}, ${date(a.aupAcceptedAt)}`],
        ["Submitted", date(a.submittedAt)],
        a.decidedAt ? ["Decided", `${a.decidedBy ?? ""}, ${date(a.decidedAt)}`] : null,
      ].filter(Boolean).map(([label, value]) => el("tr", {}, el("th", {}, label), el("td", {}, value))),
    ),
    a.message ? el("div", { class: "notice" }, el("b", {}, a.status === "needs_info" ? "You asked: " : "Reason given: "), a.message) : null,
    el("h2", {}, "Automatic checks"),
    el("table", {}, a.checks.map((check) => el("tr", {}, el("td", {}, check.ok ? el("span", { class: "chip ok" }, "Passed") : el("span", { class: "chip bad" }, "Not yet")), el("td", {}, check.label), el("td", { class: "muted" }, check.detail)))),
    domainBox(a, `${path}/verify-domain`, api),
    el("h2", {}, "Reviewer checklist"),
    el("div", {}, a.checklist.map((item) => el("div", { class: "check" },
      el("label", { class: "row" },
        el("input", { type: "checkbox", checked: Boolean(item.done), disabled: !open, onchange: (event) => act(() => api("PUT", `${path}/checklist`, { item: item.id, checked: event.target.checked })) }),
        item.label),
      item.id === "sanctionsScreened" ? el("div", { class: "muted" }, "Search each name yourself; Seyali never sends names to a sanctions service. ", el("a", { href: a.sanctionsSearchUrl, target: "_blank", rel: "noopener noreferrer" }, "Open OFAC Sanctions List Search")) : null,
      item.done ? el("div", { class: "muted" }, `Checked by ${item.done.by} on ${date(item.done.at)}`) : null,
    ))),
    open ? el("div", {},
      el("h2", {}, "Decision"),
      field("Who gets access", el("div", {}, people.map((box) => el("label", { class: "row" }, box, box.value)))),
      el("div", { class: "row" },
        el("button", { class: "primary", disabled: a.status !== "submitted" || !allDone || !a.domainVerifiedAt, title: allDone && a.domainVerifiedAt ? "" : "Complete the checklist and verify the domain first", onclick: () => confirm(`Approve ${a.companyName} for ${a.models.join(", ")}?`) && act(() => api("POST", `${path}/approve`, { people: people.filter((box) => box.checked).map((box) => box.value) }), "Approved") }, "Approve"),
      ),
      field("Message or reason", reason),
      el("div", { class: "row" },
        a.status === "submitted" ? el("button", { onclick: () => act(() => api("POST", `${path}/request-info`, { message: reason.value }), "Sent to the applicant") }, "Ask for more information") : null,
        el("button", { class: "danger", onclick: () => confirm("Reject this application? The applicant sees your reason.") && act(() => api("POST", `${path}/reject`, { reason: reason.value }), "Rejected") }, "Reject"),
      ),
    ) : null,
    a.status === "approved" || a.status === "expired" ? el("div", { class: "row" }, el("button", { class: "danger", onclick: () => { const why = prompt("Why are you revoking everyone's access? The applicant sees this reason."); if (why) void act(() => api("POST", `${path}/revoke`, { reason: why }), "Access revoked") } }, "Revoke all access")) : null,
    a.grants.length ? el("div", {}, el("h2", {}, "Grants"), grantsTable(a.grants, false, api)) : null,
  )
}

function grantsTable(grants, showApplication, call) {
  if (!grants.length) return el("p", { class: "muted" }, "No grants yet.")
  const n = (value) => el("td", { class: "num" }, Number(value ?? 0).toLocaleString())
  return el("div", { class: "scroll" }, el("table", {},
    el("tr", {}, ["Person", "Model", "State", "Expires", "Requests", "Tokens in", "Tokens out", "Days active", "Scans", "Last used", "Addresses, 7 days", "Flags", ""].map((h) => el("th", {}, h))),
    grants.map((g) => el("tr", {},
      el("td", {}, g.email, g.orgName ? el("div", { class: "muted" }, g.orgName) : null, g.invited ? el("div", { class: "muted" }, "invited") : null, showApplication ? el("div", { class: "muted" }, el("a", { href: "#cyber-review", onclick: () => { sessionStorage.setItem("seyali-cyber-app", g.applicationId); sessionStorage.setItem("seyali-cyber-filter", "all"); void render() } }, "application")) : null),
      el("td", {}, g.model),
      el("td", {}, chipFor(GRANT_STATE, g.state)),
      el("td", {}, day(g.expiresAt)),
      n(g.usage?.requests), n(g.usage?.inputTokens), n(g.usage?.outputTokens), n(g.usage?.daysActive), n(g.usage?.scans),
      el("td", {}, date(g.usage?.lastUsedAt) || "never"),
      n(g.usage?.distinctIps7d),
      el("td", { class: "flags" }, (g.usage?.flags ?? []).map((flag) => el("span", { class: "chip bad", title: flag.message }, flag.kind === "spike" ? "Spike" : "Many addresses")), (g.usage?.flags ?? []).map((flag) => el("div", { class: "muted" }, flag.message))),
      el("td", {}, g.state === "revoked" ? el("span", { class: "muted" }, g.revokeReason ?? "") : el("button", { class: "danger", onclick: () => { const why = prompt(`Why are you revoking ${g.email}'s access to ${g.model}? They see this reason.`); if (why) void act(() => (call ?? reviewCall(g.orgId))("POST", `/cyber-review/grants/${g.id}/revoke`, { reason: why }), "Access revoked") } }, "Revoke")),
    )),
  ))
}

const PLAN_LABELS = { free: "Free", plus: "Plus", pro: "Pro", team: "Team", enterprise: "Enterprise" }
const PERSONAL_PLANS = ["free", "plus", "pro"]
const TEAM_PLANS = ["team", "enterprise"]
const ORG_STATUS = { active: ["Active", "ok"], suspended: ["Suspended", "bad"], deleted: ["Deleted", "bad"] }

function usageLine(u) {
  if (!u || !u.metered) return el("span", { class: "muted" }, "not metered")
  return el("div", {},
    el("div", {}, `${u.credits.used.toLocaleString()} of ${u.credits.allowance.toLocaleString()} credits${u.credits.extra ? ` (${u.credits.extra.toLocaleString()} extra)` : ""}`),
    el("div", { class: "muted" }, `${u.handoff.hoursUsed} of ${u.handoff.hoursAllowed} handoff hours · ${u.scans.used} of ${u.scans.allowed} scans · ${u.requestsPerMinute} requests a minute per member`),
    u.override ? el("div", { class: "muted" }, `Override: ${Object.entries(u.override).map(([key, value]) => `${key} ${value}`).join(", ")}`) : null,
  )
}

function setAllowance(o) {
  const answer = prompt(`Override ${o.name}'s plan allowance as JSON, such as {"monthlyCredits": 2000, "requestsPerMinute": 90, "handoffHours": 20, "securityScans": 10, "perMember": false}. Leave empty to use the plan's.`, o.usage?.override ? JSON.stringify(o.usage.override) : "")
  if (answer === null) return
  let override = null
  try {
    override = answer.trim() ? JSON.parse(answer) : null
  } catch {
    return toast("That isn't JSON", true)
  }
  return act(() => staffApi("PUT", `/orgs/${o.id}/allowance`, { override }), override ? "Allowance overridden" : "Plan allowance restored")
}

function grantCredits(o) {
  const credits = Number(prompt(`Extra credits for ${o.name} this month`))
  if (!Number.isFinite(credits) || credits <= 0) return
  const reason = prompt("Why? The platform audit records it.")
  if (!reason) return
  return act(() => staffApi("POST", `/orgs/${o.id}/credits`, { credits, reason }), `${credits} credits granted`)
}

async function customersPage(main) {
  const [{ organizations }, { organizations: usage }] = await Promise.all([staffApi("GET", "/orgs"), staffApi("GET", "/usage")])
  const usageOf = new Map(usage.map((item) => [item.id, item.usage]))
  add(main,
    el("p", { class: "muted" }, "Every organization on the platform. A suspended organization's people are refused with the reason you give. A deleted one is purged after 30 days."),
    el("div", { class: "scroll" }, el("table", {},
      el("tr", {}, ["Organization", "Kind", "Plan", "Members", "This month", "Created", "State", ""].map((h) => el("th", {}, h))),
      organizations.map((o) => {
        const internal = o.kind === "internal"
        const gone = o.status === "deleted" || o.purgedAt
        o.usage = usageOf.get(o.id)
        return el("tr", {},
          el("td", {}, o.name || el("span", { class: "muted" }, "purged"), el("div", { class: "muted" }, o.id)),
          el("td", {}, internal ? "ParaFrames" : o.kind === "personal" ? "Personal" : "Team"),
          el("td", {}, internal || gone ? o.planLabel : el("select", { onchange: (event) => act(() => staffApi("PUT", `/orgs/${o.id}/plan`, { plan: event.target.value }), "Plan changed") },
            (o.kind === "personal" ? PERSONAL_PLANS : TEAM_PLANS).map((plan) => el("option", { value: plan, selected: plan === o.plan }, PLAN_LABELS[plan])))),
          el("td", { class: "num" }, o.members),
          el("td", {}, internal ? el("span", { class: "muted" }, "not charged") : usageLine(o.usage)),
          el("td", {}, day(o.createdAt)),
          el("td", {}, el("span", { class: `chip ${ORG_STATUS[o.status][1]}` }, ORG_STATUS[o.status][0]),
            o.statusReason ? el("div", { class: "muted" }, o.statusReason) : null,
            o.purgeAfter && !o.purgedAt ? el("div", { class: "muted" }, `Purged on ${day(o.purgeAfter)}`) : null),
          el("td", {}, el("div", { class: "row" },
            internal || o.purgedAt ? null
              : o.status === "deleted" ? el("button", { onclick: () => act(() => staffApi("POST", `/orgs/${o.id}/restore`), "Restored") }, "Restore")
              : [
                  el("button", { onclick: () => setAllowance(o) }, "Allowance"),
                  el("button", { onclick: () => grantCredits(o) }, "Extra credits"),
                  o.status === "suspended"
                    ? el("button", { onclick: () => act(() => staffApi("POST", `/orgs/${o.id}/resume`), "Resumed") }, "Resume")
                    : el("button", { onclick: () => { const reason = prompt(`Why are you suspending ${o.name}? Its people see this reason.`); if (reason) void act(() => staffApi("POST", `/orgs/${o.id}/suspend`, { reason }), "Suspended") } }, "Suspend"),
                  el("button", { class: "danger", onclick: () => confirm(`Delete ${o.name}? Its people are signed out now and its data is purged in 30 days.`) && act(() => staffApi("DELETE", `/orgs/${o.id}`), "Deleted") }, "Delete"),
                ],
          )),
        )
      }),
    )),
  )
  const name = el("input", { placeholder: "Company name" })
  const owner = el("input", { type: "email", placeholder: "owner@company.example" })
  const plan = el("select", {}, TEAM_PLANS.map((value) => el("option", { value }, PLAN_LABELS[value])))
  add(main,
    el("h2", {}, "Add a team organization"),
    el("p", { class: "muted" }, "People sign up for their own accounts on the public site. Use this for a company you onboard yourself. Its owner signs in on the public site with this address."),
    field("Name", name), field("Owner", owner), field("Plan", plan),
    el("div", { class: "row" }, el("button", { class: "primary", onclick: () => act(() => staffApi("POST", "/orgs", { name: name.value, ownerEmail: owner.value, plan: plan.value, kind: "customer" }), "Organization created") }, "Create")),
  )
}

function privacySwitch(privacy) {
  const toggle = () => {
    const reason = prompt(privacy.paused ? "Why are you turning hiding back on?" : "Why are you pausing hiding for every organization? Requests then go to outside models as written.")
    if (reason) void act(() => staffApi("PUT", "/privacy", { paused: !privacy.paused, reason }), privacy.paused ? "Hiding is back on" : "Hiding is paused")
  }
  return el("div", { class: privacy.paused ? "notice warn" : "notice" },
    el("b", {}, privacy.paused ? "Hiding private details is paused for every organization." : "Hiding private details is on."),
    el("p", { class: "muted" }, privacy.paused ? `Paused by ${privacy.by}: ${privacy.reason}` : "Guard replaces the secrets and personal details it finds with stand-ins before requests go to models that keep data. Pause it only in an emergency; the platform audit records each change."),
    el("button", { class: privacy.paused ? "primary" : "danger", onclick: toggle }, privacy.paused ? "Turn hiding back on" : "Pause hiding"),
  )
}

async function platformModelsPage(main) {
  const [{ providers }, { models, failures }, { privacy }] = await Promise.all([staffApi("GET", "/providers"), staffApi("GET", "/providers/catalog"), staffApi("GET", "/privacy")])
  add(main,
    privacySwitch(privacy),
    el("p", { class: "muted" }, "Model providers offered to customer organizations through Seyali Guard. Customers see the models, never these names, addresses, keys or failures. Each plan offers only the models its rules allow. ParaFrames' own providers are on the Model providers page."),
    el("table", {},
      el("tr", {}, ["Provider", "Endpoint", "Prefix", "Models", "Keeps requests", "State", ""].map((h) => el("th", {}, h))),
      providers.map((p) => el("tr", {},
        el("td", {}, p.name),
        el("td", { class: "muted" }, p.kind === "vertex" ? `${p.vertex.project} · ${p.vertex.location}` : p.baseURL),
        el("td", {}, p.prefix ? `${p.prefix}/` : ""),
        el("td", {}, p.models.length ? p.models.join(", ") : el("span", { class: "muted" }, "listed by the provider"),
          p.omitFields.length ? el("div", { class: "muted" }, `Leaves out: ${p.omitFields.join(", ")}`) : null),
        retentionCell(p.retention),
        el("td", {}, p.enabled ? el("span", { class: "chip ok" }, "on") : el("span", { class: "chip" }, "off")),
        el("td", { class: "row" },
          el("button", { onclick: () => act(async () => { const result = await staffApi("POST", `/providers/${p.id}/test`); toast(result.ok ? `${p.name}: ${result.models.length} models` : `${p.name}: ${result.message}`, !result.ok) }) }, "Test"),
          el("button", { onclick: () => act(() => staffApi("PATCH", `/providers/${p.id}`, { enabled: !p.enabled }), p.enabled ? "Provider turned off" : "Provider turned on") }, p.enabled ? "Turn off" : "Turn on"),
          el("button", { onclick: () => setOmitFields(p, staffApi) }, "Refused fields"),
          el("button", { onclick: () => setRetention(p, staffApi) }, "Retention"),
          el("button", { class: "danger", onclick: () => confirm(`Stop offering ${p.name} to customers?`) && act(() => staffApi("DELETE", `/providers/${p.id}`), "Provider removed") }, "Remove"),
        ),
      )),
    ),
    el("p", { class: "muted" }, `${RETENTION_HELP} Customers see only "Not kept" or how many days the model provider keeps requests, never the provider's name or your note.`),
    failures.length ? el("p", { class: "muted" }, failures.map((f) => `${f.provider}: ${f.message}`).join(" · ")) : null,
    models.some((m) => m.price === null) ? el("p", { class: "locked" }, `No price yet for ${models.filter((m) => m.price === null).map((m) => m.id).join(", ")}. Customers can't use a model on an outside provider until it has a price in credits.`) : null,
    el("h2", {}, "Models the providers offer"),
    el("p", { class: "muted" }, "Credits are what customers' plans spend: set a price per million input tokens and per million output tokens. Self-hosted models cost nothing until you set a price. Before each plan's rules. Accepts images decides whether Seyali Agent sends pictures to that model. Context and Max output are the model's limits in tokens, which customers' apps plan their requests around; Guard lowers any request for more output than Max output to it. Leave them empty when unknown."),
    models.length
      ? el("table", {},
          el("tr", {}, ["Model", "Provider", "Credits per million tokens", "Accepts images", "Context", "Max output"].map((h) => el("th", {}, h))),
          models.map((m) => {
            const limit = (value, min) => el("input", { type: "number", min, step: 1, value: value ?? "", placeholder: "unknown", onchange: () => setModelLimits(providers, m, context.value, output.value, staffApi) })
            const price = m.price === null
              ? el("span", { class: "chip bad" }, "no price: customers can't use it")
              : `${m.price.input} in, ${m.price.output} out${m.priceSet ? "" : " (self-hosted default)"}`
            const context = limit(m.context, 1024)
            const output = limit(m.output, 1)
            return el("tr", {},
              el("td", {}, m.id),
              el("td", {}, m.provider),
              el("td", {}, price, " ", el("button", { onclick: () => setCreditPrice(providers, m) }, "Price")),
              el("td", {}, el("label", { class: "row" },
                el("input", { type: "checkbox", checked: m.images, onchange: (event) => setImageInput(providers, m, event.target.checked, staffApi) }),
                m.imagesSetByAdmin ? "set by staff" : el("span", { class: "muted" }, "default"),
              )),
              el("td", {}, context),
              el("td", {}, output),
            )
          }),
        )
      : el("p", { class: "muted" }, "None yet. Add a provider below."),
  )
  const name = el("input", { placeholder: "e.g. ParaFrames models" })
  const baseURL = el("input", { placeholder: "e.g. http://127.0.0.1:8000/v1" })
  const apiKey = el("input", { type: "password" })
  const prefix = el("input", { placeholder: "optional" })
  const modelList = el("textarea", { placeholder: "One model per line. Leave empty to use the provider's own list." })
  add(main,
    el("h2", {}, "Offer a provider"),
    el("p", { class: "muted" }, "The base URL only has to be reachable from this console's own host, because Guard calls it and customers never do. For a model server on the same machine, use its local address, such as http://127.0.0.1:8000/v1. Never use this console's own address: Guard can't call itself."),
    field("Name", name), field("Base URL", baseURL), field("API key", apiKey), field("Prefix", prefix), field("Models", modelList),
    el("div", { class: "row" }, el("button", { class: "primary", onclick: () => act(() => staffApi("POST", "/providers", { name: name.value, kind: "openai", baseURL: baseURL.value, apiKey: apiKey.value || null, prefix: prefix.value || null, models: lines(modelList.value) }), "Provider added") }, "Add")),
  )
}

async function platformAuditPage(main) {
  const { events } = await staffApi("GET", `/audit?since=${Date.now() - 90 * DAY}`)
  add(main,
    el("p", { class: "muted" }, "What staff and the platform did: organizations created, suspended, moved to another plan, deleted and purged, and platform providers changed. Each organization's own audit log stays with it."),
    events.length
      ? el("div", { class: "scroll" }, el("table", {},
          el("tr", {}, ["When", "Who", "What", "Target", "Detail"].map((h) => el("th", {}, h))),
          [...events].reverse().map((e) => el("tr", {}, el("td", {}, date(e.ts)), el("td", {}, e.actor), el("td", {}, e.action), el("td", {}, e.target), el("td", { class: "muted" }, JSON.stringify(e.detail)))),
        ))
      : el("p", { class: "muted" }, "Nothing yet."),
  )
}

void render()
