const frame = document.getElementById("artifact")
const status = document.getElementById("artifact-status")
const appId = frame.dataset.app
let tools = []
let opened = null

function rpcError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function textOf(result) {
  return (Array.isArray(result?.content) ? result.content : []).filter((item) => item?.type === "text").map((item) => item.text).join("\n")
}

async function call(method, params) {
  const response = await fetch(`/artifacts/${encodeURIComponent(appId)}/rpc`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-seyali-csrf": "1" },
    body: JSON.stringify({ method, params }),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok || !body) throw rpcError(-32000, body?.message ?? `The console answered ${response.status}`)
  return body.result
}

function post(message) {
  frame.contentWindow?.postMessage({ jsonrpc: "2.0", ...message }, "*")
}

function hostContext() {
  return {
    theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    displayMode: "inline",
    availableDisplayModes: ["inline"],
    platform: "web",
    locale: navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    containerDimensions: { maxHeight: 4000, width: frame.clientWidth },
  }
}

const ready = (async () => {
  try {
    const listed = await call("tools/list", {})
    tools = Array.isArray(listed?.tools) ? listed.tools : []
    opened = await call("tools/call", { name: "open_app", arguments: { input: {} } })
    if (opened?.isError) status.textContent = textOf(opened)
  } catch (error) {
    status.textContent = `This artifact could not be opened: ${error.message}`
  }
})()

function visibleToApp(tool) {
  const visibility = tool?._meta?.ui?.visibility
  return !Array.isArray(visibility) || visibility.includes("app")
}

async function answer(message) {
  if (message.method === "ui/initialize") {
    return {
      protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : "2026-01-26",
      hostInfo: { name: "Seyali Admin Console", version: "1.0.0" },
      hostCapabilities: { serverTools: {} },
      hostContext: hostContext(),
    }
  }
  if (message.method === "ping") return {}
  if (message.method === "tools/call") {
    await ready
    const name = message.params?.name
    const tool = tools.find((candidate) => candidate.name === name)
    if (!tool || !visibleToApp(tool)) throw rpcError(-32602, `Unknown tool ${name}`)
    const readOnly = tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true
    if (!readOnly && !window.confirm(`Allow this artifact to run ${name}? It can change data.`)) throw rpcError(-32000, "You declined this action.")
    return call("tools/call", { name, arguments: message.params?.arguments ?? {} })
  }
  throw rpcError(-32601, `${message.method} is not available when an artifact is opened in the browser`)
}

window.addEventListener("message", async (event) => {
  if (event.source !== frame.contentWindow) return
  const message = event.data
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return
  if (message.id === undefined || message.id === null) {
    if (message.method === "ui/notifications/initialized") {
      await ready
      if (!opened || opened.isError) return
      post({ method: "ui/notifications/tool-input", params: { arguments: { input: {} } } })
      post({ method: "ui/notifications/tool-result", params: opened })
    }
    if (message.method === "ui/notifications/size-changed" && typeof message.params?.height === "number") {
      frame.style.height = `${Math.min(Math.max(Math.ceil(message.params.height), 120), 4000)}px`
    }
    return
  }
  try {
    post({ id: message.id, result: await answer(message) })
  } catch (error) {
    post({ id: message.id, error: { code: typeof error.code === "number" ? error.code : -32000, message: error.message } })
  }
})
