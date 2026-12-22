import { Component, createElement, useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react"
import ArtifactApp from "openwork:artifact"

const STORAGE_META = "openwork/storage"

function textOf(result) {
  return (Array.isArray(result.content) ? result.content : [])
    .filter((item) => item && item.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n")
}

function resultValue(result) {
  if (result.isError) throw new Error(textOf(result) || "The tool reported an error.")
  if (result.structuredContent !== undefined) return result.structuredContent
  const text = textOf(result)
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

class Boundary extends Component {
  constructor(props) {
    super(props)
    this.state = { failure: null }
  }

  static getDerivedStateFromError(failure) {
    return { failure }
  }

  render() {
    if (!this.state.failure) return this.props.children
    const message = this.state.failure instanceof Error ? this.state.failure.message : String(this.state.failure)
    return createElement("p", { role: "alert", className: "openwork-error" }, `This artifact stopped working: ${message}`)
  }
}

function Shell() {
  const [toolInput, setToolInput] = useState(undefined)
  const [toolResult, setToolResult] = useState(undefined)
  const [hostContext, setHostContext] = useState(undefined)
  const { app, isConnected, error } = useApp({
    appInfo: { name: "Seyali artifact", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setToolInput(params.arguments)
      created.ontoolresult = (result) => setToolResult(result)
      created.onhostcontextchanged = (change) => setHostContext((previous) => ({ ...previous, ...change }))
    },
  })
  const context = hostContext ?? app?.getHostContext()
  useHostStyles(app, context)
  const status = toolResult && toolResult._meta ? toolResult._meta[STORAGE_META] : undefined
  const available = !status || status.available !== false
  const bridge = useMemo(() => {
    if (!app) return null
    const callTool = async (name, args) => resultValue(await app.callServerTool({ name, arguments: args ?? {} }))
    const storage = {
      available,
      read: (collection, options) => callTool("storage_read", { collection, ...(options ?? {}) }),
      insert: (collection, values) => callTool("storage_write", { collection, action: "insert", values }),
      update: (collection, id, values) => callTool("storage_write", { collection, action: "update", id, values }),
      remove: (collection, id) => callTool("storage_write", { collection, action: "delete", id }),
    }
    return { callTool, storage }
  }, [app, available])
  if (error) return createElement("p", { role: "alert", className: "openwork-error" }, "This artifact could not reach its host. Reopen it to try again.")
  if (!isConnected || !app || !bridge) return createElement("div", { className: "openwork-loading", role: "status" }, "Loading")
  return createElement(
    Boundary,
    null,
    createElement(ArtifactApp, { app, callTool: bridge.callTool, storage: bridge.storage, toolInput, toolResult, hostContext: context }),
  )
}

const root = document.getElementById("root")
if (root) createRoot(root).render(createElement(Shell))
