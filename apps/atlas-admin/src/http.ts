import type { Context } from "hono"
import type { IncomingMessage } from "node:http"

export type NodeBindings = { incoming: IncomingMessage }

/**
 * The caller's address. Only the last `trustedHops` entries of X-Forwarded-For were written by proxies this
 * deployment trusts; anything before them came from the client and is ignored.
 */
export function clientIp<E extends { Bindings: NodeBindings }>(c: Context<E>, trustedHops: number) {
  const socket = c.env?.incoming?.socket?.remoteAddress ?? ""
  if (trustedHops <= 0) return socket
  const forwarded = (c.req.header("x-forwarded-for") ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
  return forwarded.at(-trustedHops) ?? socket
}
