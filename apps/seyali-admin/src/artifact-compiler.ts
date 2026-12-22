import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { build, type Message, type Plugin } from "esbuild"
import { MCP_APP_MAX_HTML_BYTES } from "@openwork/types/mcp-app"
import { z } from "zod"
import { parseJson } from "./json.ts"

export const COMPILER_NAME = "openwork-react-mcp-app"
export const COMPILER_VERSION = "seyali-1"
export const COMPILE_TIMEOUT_MS = 30_000
export const ARTIFACT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'"

const require = createRequire(import.meta.url)
const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url))
const SHELL = fileURLToPath(new URL("./artifact-shell.js", import.meta.url))
const BRIDGE = require.resolve("@modelcontextprotocol/ext-apps/react-with-deps")
const ALLOWED_IMPORTS = new Set([
  "react",
  "react/jsx-runtime",
  "react-dom",
  "react-dom/client",
  "@modelcontextprotocol/ext-apps",
  "@modelcontextprotocol/ext-apps/react",
])
const PackageVersion = z.object({ version: z.string() })
export const REACT_VERSION = PackageVersion.parse(parseJson(readFileSync(require.resolve("react/package.json"), "utf8"))).version

const BASE_CSS = [
  ":root{color-scheme:light dark}",
  "body{margin:0;padding:12px;font-family:var(--font-sans,system-ui,-apple-system,'Segoe UI',sans-serif);font-size:var(--font-text-md-size,14px);line-height:1.45;color:var(--color-text-primary,CanvasText);background:var(--color-background-primary,transparent)}",
  "button,input,select,textarea{font:inherit}",
  ".openwork-error{color:var(--color-text-danger,#b42318)}",
  ".openwork-loading{color:var(--color-text-secondary,GrayText)}",
].join("\n")

export class CompileError extends Error {}

export interface CompileInput {
  title: string
  reactSource: string
  cssSource: string
}

export interface Compiled {
  html: string
  htmlBytes: number
  resourceDigest: string
  sourceDigest: string
}

export const digestOf = (value: string) => `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`

const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

function sourcePlugin(reactSource: string): Plugin {
  return {
    name: "seyali-artifact",
    setup(builder) {
      builder.onResolve({ filter: /^openwork:artifact$/ }, () => ({ path: "artifact.tsx", namespace: "artifact" }))
      builder.onLoad({ filter: /.*/, namespace: "artifact" }, () => ({ contents: reactSource, loader: "tsx", resolveDir: PACKAGE_DIR }))
      builder.onResolve({ filter: /^@modelcontextprotocol\/ext-apps(?:\/react)?$/ }, () => ({ path: BRIDGE }))
      builder.onResolve({ filter: /.*/ }, (args) => {
        if (args.namespace !== "artifact" || ALLOWED_IMPORTS.has(args.path)) return undefined
        return {
          errors: [
            {
              text: `Artifacts can import only react, react-dom and @modelcontextprotocol/ext-apps. Remove the import of "${args.path}" and write that code in the artifact itself.`,
            },
          ],
        }
      })
    },
  }
}

function describe(message: Message) {
  const where = message.location && message.location.file.includes("artifact.tsx") ? `artifact.tsx:${message.location.line}:${message.location.column + 1}: ` : ""
  const hint = /for import "default"/.test(message.text) ? " The artifact must `export default` a React component." : ""
  const line = message.location?.lineText ? `\n    ${message.location.lineText.trim()}` : ""
  return `${where}${message.text}${hint}${where ? line : ""}`
}

const BuildFailure = z.object({ errors: z.array(z.custom<Message>((value) => typeof value === "object" && value !== null && "text" in value)) })

async function bundle(reactSource: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CompileError(`Building the artifact took longer than ${COMPILE_TIMEOUT_MS / 1000} seconds. Make it smaller.`)), COMPILE_TIMEOUT_MS)
  })
  const work = build({
    entryPoints: [SHELL],
    absWorkingDir: PACKAGE_DIR,
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2020",
    minify: true,
    legalComments: "none",
    charset: "utf8",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
    plugins: [sourcePlugin(reactSource)],
  })
  try {
    const result = await Promise.race([work, timeout])
    const output = result.outputFiles[0]
    if (!output) throw new CompileError("The artifact produced no code")
    return output.text
  } catch (failure) {
    if (failure instanceof CompileError) throw failure
    const parsed = BuildFailure.safeParse(failure)
    if (parsed.success && parsed.data.errors.length)
      throw new CompileError(`The artifact did not compile:\n${parsed.data.errors.slice(0, 10).map(describe).join("\n")}`)
    throw failure
  } finally {
    clearTimeout(timer)
    work.catch(() => undefined)
  }
}

function page(title: string, script: string, css: string) {
  const safeScript = script.replace(/<\/(script)/gi, "<\\/$1")
  const safeCss = css.replace(/<\/(style)/gi, "<\\/$1")
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`,
    `<title>${escapeHtml(title)}</title>`,
    `<style>${BASE_CSS}</style>`,
    safeCss ? `<style>${safeCss}</style>` : "",
    "</head>",
    "<body>",
    '<div id="root"></div>',
    `<script>${safeScript}</script>`,
    "</body>",
    "</html>",
  ].join("\n")
}

const cache = new Map<string, Compiled>()

export async function compileArtifact(input: CompileInput): Promise<Compiled> {
  const sourceDigest = digestOf(JSON.stringify({ compiler: COMPILER_VERSION, reactSource: input.reactSource, cssSource: input.cssSource }))
  const key = digestOf(JSON.stringify([sourceDigest, input.title]))
  const cached = cache.get(key)
  if (cached) return cached
  const html = page(input.title, await bundle(input.reactSource), input.cssSource)
  const htmlBytes = Buffer.byteLength(html, "utf8")
  if (htmlBytes > MCP_APP_MAX_HTML_BYTES)
    throw new CompileError(`The built artifact is ${Math.ceil(htmlBytes / 1024)} KiB; the limit is ${MCP_APP_MAX_HTML_BYTES / 1024} KiB. Make it smaller.`)
  const compiled = { html, htmlBytes, resourceDigest: digestOf(html), sourceDigest }
  if (cache.size >= 32) cache.delete(cache.keys().next().value ?? "")
  cache.set(key, compiled)
  return compiled
}
