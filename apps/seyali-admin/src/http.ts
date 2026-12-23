import type { Context } from "hono"
import type { IncomingMessage } from "node:http"

export type NodeBindings = { incoming: IncomingMessage; clientIp?: string; keepalive?: boolean }

export function clientIp<E extends { Bindings: NodeBindings }>(c: Context<E>, trustedHops: number) {
  const resolved = c.env?.clientIp
  if (resolved) return resolved
  const socket = c.env?.incoming?.socket?.remoteAddress ?? ""
  if (trustedHops <= 0) return socket
  const forwarded = (c.req.header("x-forwarded-for") ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
  return forwarded.at(-trustedHops) ?? socket
}
