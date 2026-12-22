import { z } from "zod"
import { parseJson } from "./json.ts"

export class ResponsesTranslationError extends Error {}

const TextPart = z.looseObject({ type: z.literal("text"), text: z.string() })
const ImagePart = z.looseObject({
  type: z.literal("image_url"),
  image_url: z.union([z.string(), z.looseObject({ url: z.string(), detail: z.enum(["auto", "low", "high"]).nullish() })]),
})
const FilePart = z.looseObject({
  type: z.literal("file"),
  file: z.looseObject({ file_data: z.string().nullish(), file_id: z.string().nullish(), filename: z.string().nullish() }),
})
const AudioPart = z.looseObject({ type: z.literal("input_audio") })
const RefusalPart = z.looseObject({ type: z.literal("refusal"), refusal: z.string() })
const UserPart = z.discriminatedUnion("type", [TextPart, ImagePart, FilePart, AudioPart])
const AssistantPart = z.discriminatedUnion("type", [TextPart, RefusalPart])
const TextContent = z.union([z.string(), z.array(TextPart)])

const ToolCall = z.looseObject({ id: z.string(), function: z.looseObject({ name: z.string(), arguments: z.string() }) })

const Message = z.discriminatedUnion("role", [
  z.looseObject({ role: z.enum(["system", "developer"]), content: TextContent }),
  z.looseObject({ role: z.literal("user"), content: z.union([z.string(), z.array(UserPart)]) }),
  z.looseObject({
    role: z.literal("assistant"),
    content: z.union([z.string(), z.array(AssistantPart)]).nullish(),
    tool_calls: z.array(ToolCall).nullish(),
  }),
  z.looseObject({ role: z.literal("tool"), tool_call_id: z.string(), content: TextContent }),
])

const FunctionTool = z.looseObject({
  type: z.literal("function"),
  function: z.looseObject({
    name: z.string(),
    description: z.string().nullish(),
    parameters: z.record(z.string(), z.unknown()).nullish(),
    strict: z.boolean().nullish(),
  }),
})

const ToolChoice = z.union([
  z.enum(["none", "auto", "required"]),
  z.looseObject({ type: z.literal("function"), function: z.looseObject({ name: z.string() }) }),
])

const ResponseFormat = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("text") }),
  z.looseObject({ type: z.literal("json_object") }),
  z.looseObject({
    type: z.literal("json_schema"),
    json_schema: z.looseObject({
      name: z.string(),
      description: z.string().nullish(),
      schema: z.record(z.string(), z.unknown()).nullish(),
      strict: z.boolean().nullish(),
    }),
  }),
])

const ChatRequest = z.looseObject({
  messages: z.array(Message),
  tools: z.array(FunctionTool).nullish(),
  tool_choice: ToolChoice.nullish(),
  parallel_tool_calls: z.boolean().nullish(),
  reasoning_effort: z.string().nullish(),
  verbosity: z.string().nullish(),
  max_tokens: z.number().nullish(),
  max_completion_tokens: z.number().nullish(),
  temperature: z.number().nullish(),
  top_p: z.number().nullish(),
  response_format: ResponseFormat.nullish(),
  stream: z.boolean().nullish(),
  n: z.number().nullish(),
  user: z.string().nullish(),
  safety_identifier: z.string().nullish(),
  prompt_cache_key: z.string().nullish(),
  prompt_cache_retention: z.string().nullish(),
  service_tier: z.string().nullish(),
  metadata: z.record(z.string(), z.string()).nullish(),
})

type ChatMessage = z.infer<typeof Message>
type UserContent = z.infer<typeof UserPart>

const PASSED_THROUGH = ["parallel_tool_calls", "temperature", "top_p", "user", "safety_identifier", "prompt_cache_key", "prompt_cache_retention", "service_tier", "metadata"] as const

export function toResponsesRequest(chatBody: Record<string, unknown>, model: string): Record<string, unknown> {
  const parsed = ChatRequest.safeParse(chatBody)
  if (!parsed.success) throw new ResponsesTranslationError(`OpenAI's Responses API cannot take this request: ${describeIssue(parsed.error)}`)
  const chat = parsed.data
  if (typeof chat.n === "number" && chat.n > 1) throw new ResponsesTranslationError("OpenAI's Responses API returns one choice per request; send n: 1")
  const request: Record<string, unknown> = { model, input: chat.messages.flatMap(inputItems), store: false }
  for (const key of PASSED_THROUGH) if (chat[key] !== undefined && chat[key] !== null) request[key] = chat[key]
  const limit = chat.max_completion_tokens ?? chat.max_tokens
  if (typeof limit === "number") request.max_output_tokens = limit
  if (chat.tools?.length) request.tools = chat.tools.map(functionTool)
  if (chat.tool_choice) request.tool_choice = typeof chat.tool_choice === "string" ? chat.tool_choice : { type: "function", name: chat.tool_choice.function.name }
  if (chat.reasoning_effort) request.reasoning = { effort: chat.reasoning_effort }
  const text: Record<string, unknown> = {}
  if (chat.response_format) text.format = textFormat(chat.response_format)
  if (chat.verbosity) text.verbosity = chat.verbosity
  if (Object.keys(text).length) request.text = text
  if (chat.stream) request.stream = true
  return request
}

function describeIssue(error: z.ZodError) {
  const issue = error.issues[0]
  if (!issue) return "it is not a chat completion"
  const where = issue.path.join(".")
  return where ? `${where}: ${issue.message}` : issue.message
}

function joinText(content: z.infer<typeof TextContent>) {
  return typeof content === "string" ? content : content.map((part) => part.text).join("")
}

function inputItems(message: ChatMessage): Record<string, unknown>[] {
  switch (message.role) {
    case "system":
    case "developer":
      return [{ type: "message", role: "developer", content: typeof message.content === "string" ? message.content : message.content.map((part) => ({ type: "input_text", text: part.text })) }]
    case "user":
      return [{ type: "message", role: "user", content: typeof message.content === "string" ? message.content : message.content.map(userContent) }]
    case "assistant": {
      const content = message.content ?? ""
      const text = typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : part.refusal)).join("")
      const calls = (message.tool_calls ?? []).map((call) => ({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments }))
      return [...(text ? [{ type: "message", role: "assistant", content: text }] : []), ...calls]
    }
    case "tool":
      return [{ type: "function_call_output", call_id: message.tool_call_id, output: joinText(message.content) }]
  }
}

function userContent(part: UserContent): Record<string, unknown> {
  switch (part.type) {
    case "text":
      return { type: "input_text", text: part.text }
    case "image_url":
      return typeof part.image_url === "string"
        ? { type: "input_image", image_url: part.image_url, detail: "auto" }
        : { type: "input_image", image_url: part.image_url.url, detail: part.image_url.detail ?? "auto" }
    case "file": {
      const file: Record<string, unknown> = { type: "input_file" }
      if (part.file.file_id) file.file_id = part.file.file_id
      if (part.file.file_data) file.file_data = part.file.file_data
      if (part.file.filename) file.filename = part.file.filename
      return file
    }
    case "input_audio":
      throw new ResponsesTranslationError("OpenAI's Responses API does not take audio input")
  }
}

function functionTool(tool: z.infer<typeof FunctionTool>) {
  const fn = tool.function
  return {
    type: "function",
    name: fn.name,
    ...(fn.description ? { description: fn.description } : {}),
    parameters: fn.parameters ?? { type: "object", properties: {} },
    strict: fn.strict ?? false,
  }
}

function textFormat(format: z.infer<typeof ResponseFormat>) {
  if (format.type !== "json_schema") return { type: format.type }
  const schema = format.json_schema
  return {
    type: "json_schema",
    name: schema.name,
    schema: schema.schema ?? { type: "object" },
    ...(schema.description ? { description: schema.description } : {}),
    ...(typeof schema.strict === "boolean" ? { strict: schema.strict } : {}),
  }
}

const OutputItem = z.looseObject({
  type: z.string(),
  id: z.string().nullish(),
  call_id: z.string().nullish(),
  name: z.string().nullish(),
  arguments: z.string().nullish(),
  content: z.array(z.looseObject({ type: z.string(), text: z.string().nullish(), refusal: z.string().nullish() })).nullish(),
  summary: z.array(z.looseObject({ text: z.string() })).nullish(),
})

const Usage = z.looseObject({
  input_tokens: z.number().nullish(),
  output_tokens: z.number().nullish(),
  total_tokens: z.number().nullish(),
  input_tokens_details: z.looseObject({ cached_tokens: z.number().nullish() }).nullish(),
  output_tokens_details: z.looseObject({ reasoning_tokens: z.number().nullish() }).nullish(),
})

const ProblemDetail = z.looseObject({ message: z.string().nullish(), code: z.union([z.string(), z.number()]).nullish(), type: z.string().nullish(), param: z.string().nullish() })

const ResponseBody = z.looseObject({
  id: z.string().nullish(),
  created_at: z.number().nullish(),
  model: z.string().nullish(),
  status: z.string().nullish(),
  output: z.array(OutputItem).nullish(),
  usage: Usage.nullish(),
  incomplete_details: z.looseObject({ reason: z.string().nullish() }).nullish(),
  error: ProblemDetail.nullish(),
})

type ResponsesReply = z.infer<typeof ResponseBody>

export type Translated = { ok: true; completion: Record<string, unknown> } | { ok: false; message: string }

function chatUsage(usage: z.infer<typeof Usage>) {
  const input = usage.input_tokens ?? 0
  const output = usage.output_tokens ?? 0
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: usage.total_tokens ?? input + output,
    prompt_tokens_details: { cached_tokens: usage.input_tokens_details?.cached_tokens ?? 0 },
    completion_tokens_details: { reasoning_tokens: usage.output_tokens_details?.reasoning_tokens ?? 0 },
  }
}

function finishReason(reply: ResponsesReply, calledTools: boolean) {
  const reason = reply.incomplete_details?.reason
  if (reason === "max_output_tokens") return "length"
  if (reason === "content_filter") return "content_filter"
  return calledTools ? "tool_calls" : "stop"
}

function failure(reply: ResponsesReply) {
  if (reply.status !== "failed" && reply.status !== "cancelled") return undefined
  const detail = reply.error
  const message = detail?.message ?? `the response ended as ${reply.status}`
  return detail?.code ? `OpenAI: ${detail.code}: ${message}` : `OpenAI: ${message}`
}

export function fromResponsesResponse(json: unknown, model: string): Translated {
  const parsed = ResponseBody.safeParse(json)
  if (!parsed.success) return { ok: false, message: "OpenAI sent a reply that is not a response" }
  const reply = parsed.data
  const failed = failure(reply)
  if (failed) return { ok: false, message: failed }
  const output = reply.output ?? []
  let text = ""
  let refusal = ""
  const reasoning: string[] = []
  const toolCalls: Record<string, unknown>[] = []
  for (const item of output) {
    if (item.type === "message")
      for (const part of item.content ?? []) {
        if (part.type === "output_text") text += part.text ?? ""
        if (part.type === "refusal") refusal += part.refusal ?? ""
      }
    if (item.type === "reasoning") reasoning.push(...(item.summary ?? []).map((part) => part.text))
    if (item.type === "function_call")
      toolCalls.push({ id: item.call_id ?? item.id ?? "", type: "function", function: { name: item.name ?? "", arguments: item.arguments ?? "" } })
  }
  const message: Record<string, unknown> = { role: "assistant", content: text || null }
  const thought = reasoning.filter(Boolean).join("\n\n")
  if (thought) message.reasoning_content = thought
  if (refusal) message.refusal = refusal
  if (toolCalls.length) message.tool_calls = toolCalls
  const completion: Record<string, unknown> = {
    id: reply.id ?? "",
    object: "chat.completion",
    created: reply.created_at ?? Math.floor(Date.now() / 1000),
    model: reply.model ?? model,
    choices: [{ index: 0, message, finish_reason: finishReason(reply, toolCalls.length > 0) }],
  }
  if (reply.usage) completion.usage = chatUsage(reply.usage)
  return { ok: true, completion }
}

const ErrorReply = z.looseObject({ error: ProblemDetail })

export function chatErrorBody(status: number, body: string) {
  let parsed: unknown
  try {
    parsed = parseJson(body)
  } catch {
    parsed = undefined
  }
  const known = ErrorReply.safeParse(parsed)
  const detail = known.success ? known.data.error : undefined
  return JSON.stringify({
    error: {
      message: detail?.message ?? (body.trim() || `OpenAI answered ${status}`),
      type: detail?.type ?? "upstream_error",
      param: detail?.param ?? null,
      code: detail?.code ?? null,
    },
  })
}

const StreamEvent = z.looseObject({
  type: z.string(),
  delta: z.string().nullish(),
  arguments: z.string().nullish(),
  item_id: z.string().nullish(),
  output_index: z.number().nullish(),
  summary_index: z.number().nullish(),
  item: OutputItem.nullish(),
  response: ResponseBody.nullish(),
  message: z.string().nullish(),
  code: z.union([z.string(), z.number()]).nullish(),
  error: ProblemDetail.nullish(),
})

type Event = z.infer<typeof StreamEvent>

interface ToolSlot {
  index: number
  sent: string
}

export function chatStreamFromResponses(options: { model: string; includeUsage: boolean }) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ""
  let data: string[] = []
  let id = ""
  let created = Math.floor(Date.now() / 1000)
  let model = options.model
  let started = false
  let finished = false
  let reasoningKey = ""
  const byItem = new Map<string, ToolSlot>()
  const byOutput = new Map<number, ToolSlot>()

  const send = (controller: TransformStreamDefaultController<Uint8Array>, value: unknown) =>
    controller.enqueue(encoder.encode(`data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`))
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  const learn = (reply: ResponsesReply | null | undefined) => {
    if (!reply) return
    if (reply.id) id = reply.id
    if (reply.created_at) created = reply.created_at
    if (reply.model) model = reply.model
  }
  const start = (controller: TransformStreamDefaultController<Uint8Array>) => {
    if (started) return
    started = true
    send(controller, chunk({ role: "assistant", content: "" }))
  }
  const emit = (controller: TransformStreamDefaultController<Uint8Array>, delta: Record<string, unknown>) => {
    start(controller)
    send(controller, chunk(delta))
  }
  const slotOf = (event: Event) => (event.item_id ? byItem.get(event.item_id) : undefined) ?? (typeof event.output_index === "number" ? byOutput.get(event.output_index) : undefined)
  const openCall = (controller: TransformStreamDefaultController<Uint8Array>, event: Event) => {
    const item = event.item
    if (!item || item.type !== "function_call") return undefined
    const existing = slotOf({ ...event, item_id: item.id })
    if (existing) return existing
    const slot = { index: byOutput.size, sent: "" }
    if (item.id) byItem.set(item.id, slot)
    byOutput.set(typeof event.output_index === "number" ? event.output_index : -1 - slot.index, slot)
    emit(controller, { tool_calls: [{ index: slot.index, id: item.call_id ?? item.id ?? "", type: "function", function: { name: item.name ?? "", arguments: "" } }] })
    return slot
  }
  const settleArguments = (controller: TransformStreamDefaultController<Uint8Array>, slot: ToolSlot | undefined, final: string | null | undefined) => {
    if (!slot || typeof final !== "string" || final === slot.sent) return
    const rest = final.startsWith(slot.sent) ? final.slice(slot.sent.length) : ""
    slot.sent = final
    if (rest) emit(controller, { tool_calls: [{ index: slot.index, function: { arguments: rest } }] })
  }
  const end = (controller: TransformStreamDefaultController<Uint8Array>, problem: z.infer<typeof ProblemDetail> | null | undefined, fallback: string) => {
    finished = true
    send(controller, { error: { message: problem?.message ?? fallback, type: problem?.type ?? "upstream_error", param: problem?.param ?? null, code: problem?.code ?? null } })
    send(controller, "[DONE]")
  }

  const handle = (controller: TransformStreamDefaultController<Uint8Array>, event: Event) => {
    switch (event.type) {
      case "response.created":
      case "response.in_progress":
        learn(event.response)
        start(controller)
        return
      case "response.output_item.added":
        openCall(controller, event)
        return
      case "response.function_call_arguments.delta": {
        const slot = slotOf(event)
        if (!slot || !event.delta) return
        slot.sent += event.delta
        emit(controller, { tool_calls: [{ index: slot.index, function: { arguments: event.delta } }] })
        return
      }
      case "response.function_call_arguments.done":
        settleArguments(controller, slotOf(event), event.arguments)
        return
      case "response.output_item.done":
        settleArguments(controller, openCall(controller, event), event.item?.arguments)
        return
      case "response.output_text.delta":
        if (event.delta) emit(controller, { content: event.delta })
        return
      case "response.refusal.delta":
        if (event.delta) emit(controller, { refusal: event.delta })
        return
      case "response.reasoning_summary_text.delta": {
        if (!event.delta) return
        const key = `${event.item_id ?? event.output_index ?? ""}:${event.summary_index ?? 0}`
        const separator = reasoningKey && reasoningKey !== key ? "\n\n" : ""
        reasoningKey = key
        emit(controller, { reasoning_content: separator + event.delta })
        return
      }
      case "response.completed":
      case "response.incomplete": {
        learn(event.response)
        const reply = event.response ?? {}
        const calledTools = byOutput.size > 0 || (reply.output ?? []).some((item) => item.type === "function_call")
        finished = true
        start(controller)
        send(controller, chunk({}, finishReason(reply, calledTools)))
        if (options.includeUsage && reply.usage) send(controller, { id, object: "chat.completion.chunk", created, model, choices: [], usage: chatUsage(reply.usage) })
        send(controller, "[DONE]")
        return
      }
      case "response.failed":
        learn(event.response)
        end(controller, event.response?.error, "The model failed to respond")
        return
      case "error":
        end(controller, event.error ?? { message: event.message, code: event.code }, "The model stream failed")
        return
    }
  }

  const dispatch = (controller: TransformStreamDefaultController<Uint8Array>) => {
    if (!data.length) return
    const payload = data.join("\n")
    data = []
    if (finished || payload === "[DONE]") return
    let value: unknown
    try {
      value = parseJson(payload)
    } catch {
      return
    }
    const event = StreamEvent.safeParse(value)
    if (event.success) handle(controller, event.data)
  }
  const line = (controller: TransformStreamDefaultController<Uint8Array>, text: string) => {
    if (text === "") dispatch(controller)
    else if (text.startsWith("data:")) data.push(text.slice(text.startsWith("data: ") ? 6 : 5))
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, controller) {
      buffer += decoder.decode(bytes, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ""
      for (const text of lines) line(controller, text)
    },
    flush(controller) {
      buffer += decoder.decode()
      if (buffer) line(controller, buffer)
      dispatch(controller)
      if (!finished) end(controller, undefined, "OpenAI ended the stream before the response was complete")
    },
  })
}
