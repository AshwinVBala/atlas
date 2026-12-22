/** @jsxImportSource react */
import { afterAll, afterEach, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import type { ReactElement } from "react"
import type { DesktopDistributionInfo } from "@openwork/types/desktop-ipc"

const ownedDom = typeof window === "undefined"
if (ownedDom) GlobalRegistrator.register({ url: "http://localhost/" })
const { renderToStaticMarkup } = await import("react-dom/server")
const { BrandMark, brandMarkSource } = await import("../src/components/ui/brand-mark")
const { ConnectorMark, OPENWORK_IDENTITY, OpenWorkMark } = await import("../src/components/chat/capability-call-line")
const { SessionReferenceLink } = await import("../src/components/chat/session-reference-link")
const { sessionReferenceHtml } = await import("../src/components/markdown/session-reference-html")
const { SidebarBrand } = await import("../src/react-app/domains/session/sidebar/sidebar-chrome")
const { ProviderTile } = await import("../src/react-app/domains/settings/pages/provider-rows")
const { ProviderIcon } = await import("../src/react-app/design-system/provider-icon")
const { sessionReferenceBadge } = await import("../src/react-app/domains/session/surface/composer/composer-chips")
const { MCP_QUICK_CONNECT } = await import("../src/app/constants")
const { BUILT_IN_OPENWORK_EXTENSION_MANIFESTS } = await import("../src/app/extensions")
const { TooltipProvider } = await import("../src/components/ui/tooltip")
const { SidebarProvider } = await import("../src/components/ui/sidebar")

const LOGO = "data:image/png;base64,QlJBTkQ="

const seyali: DesktopDistributionInfo = {
  flavor: "enterprise",
  appName: "Seyali Agent",
  appIdentifier: "org.paraframes.seyali-agent",
  protocolScheme: "seyali-agent",
  requireSignin: true,
  requireActivation: true,
  branded: true,
  controlPlaneName: "Seyali Admin Console",
  logoUrl: LOGO,
}

function useDistribution(distribution: DesktopDistributionInfo | undefined) {
  Reflect.set(window, "__OPENWORK_ELECTRON__", distribution ? { meta: { distribution } } : undefined)
}

afterEach(() => useDistribution(undefined))
afterAll(async () => {
  if (ownedDom) await GlobalRegistrator.unregister()
})

const reference = { sessionId: "ses_1", title: "Quarterly plan", archived: false, workspaceId: "ws_1" }

function surfaces(): Record<string, ReactElement> {
  return {
    "brand mark": <BrandMark className="size-5" />,
    "compact brand mark": <BrandMark variant="compact" ink className="size-4" />,
    "sidebar": <TooltipProvider><SidebarProvider><SidebarBrand name="App" /></SidebarProvider></TooltipProvider>,
    "agent tool call": <ConnectorMark connector={OPENWORK_IDENTITY} />,
    "account and agent mark": <OpenWorkMark className="size-4" />,
    "task link": <SessionReferenceLink reference={reference} openReference={() => {}} />,
    "OpenWork Models tile": <ProviderTile providerId="openwork" />,
    "OpenWork provider icon": <ProviderIcon providerId="openwork" size={16} />,
  }
}

function imageSources(markup: string) {
  const host = document.createElement("div")
  host.innerHTML = markup
  return [...host.querySelectorAll("img")].map((image) => image.getAttribute("src") ?? "")
}

test("a branded build draws its own logo wherever the app shows its mark", () => {
  useDistribution(seyali)
  expect(brandMarkSource()).toEqual({ src: LOGO, stock: false })
  for (const [name, element] of Object.entries(surfaces())) {
    const markup = renderToStaticMarkup(element)
    expect({ name, sources: imageSources(markup) }).toEqual({ name, sources: [LOGO] })
    expect(markup).not.toContain("openwork-")
    expect(markup).not.toContain("dark:invert")
    expect(markup).not.toContain("M445.095")
  }
  const html = sessionReferenceHtml(reference)
  expect(imageSources(html)).toEqual([LOGO])
  expect(html).not.toContain("dark:invert")
  const badge = sessionReferenceBadge("Quarterly plan").slot
  expect(badge).toEqual({ logoUrls: [LOGO], fallback: "message-square", invertInDark: false })
})

test("a branded build lists its built-in extensions under its own logo", () => {
  useDistribution(seyali)
  const builtIn = MCP_QUICK_CONNECT.filter((entry) => entry.serverName === "openwork-cloud" || entry.serverName === "openwork-ui")
  expect(builtIn.map((entry) => entry.iconSrc)).toEqual([LOGO, LOGO])
  const browser = BUILT_IN_OPENWORK_EXTENSION_MANIFESTS.find((manifest) => manifest.id === "openwork-browser")
  expect(browser?.icon?.src).toBe(LOGO)
})

test("a branded build without a readable logo shows no mark rather than OpenWork's", () => {
  useDistribution({ ...seyali, logoUrl: null })
  expect(brandMarkSource()).toBeNull()
  for (const [name, element] of Object.entries(surfaces())) {
    const markup = renderToStaticMarkup(element)
    expect({ name, sources: imageSources(markup) }).toEqual({ name, sources: [] })
    expect(markup).not.toContain("openwork-")
    expect(markup).not.toContain("M445.095")
  }
  expect(sessionReferenceBadge("Quarterly plan").slot).toEqual({ logoUrls: [], fallback: "message-square", invertInDark: false })
})

test("OpenWork keeps its own mark, inverted in dark mode", () => {
  expect(brandMarkSource()).toEqual({ src: "/openwork-mark.svg", stock: true })
  expect(brandMarkSource("compact")).toEqual({ src: "/openwork-sidebar-mark.svg", stock: true })
  const markup = Object.fromEntries(Object.entries(surfaces()).map(([name, element]) => [name, renderToStaticMarkup(element)]))
  expect(imageSources(markup["brand mark"] ?? "")).toEqual(["/openwork-mark.svg"])
  expect(markup["brand mark"]).toContain("dark:invert")
  expect(imageSources(markup.sidebar ?? "")).toEqual(["/openwork-sidebar-mark.svg"])
  expect(markup.sidebar).toContain("size-5 shrink-0 object-contain dark:invert")
  expect(imageSources(markup["task link"] ?? "")).toEqual(["/openwork-sidebar-mark.svg"])
  expect(markup["task link"]).toContain("dark:invert")
  expect(markup["agent tool call"]).toContain("data-openwork-mark")
  expect(markup["agent tool call"]).toContain("bg-current")
  expect(markup["account and agent mark"]).toContain("openwork-sidebar-mark.svg")
  expect(imageSources(markup["OpenWork Models tile"] ?? "")).toEqual(["/openwork-mark.svg"])
  expect(markup["OpenWork Models tile"]).toContain("brightness-0 invert dark:invert-0")
  expect(markup["OpenWork provider icon"]).toContain("M445.095")
  expect(imageSources(sessionReferenceHtml(reference))).toEqual(["/openwork-sidebar-mark.svg"])
  expect(sessionReferenceBadge("Quarterly plan").slot).toEqual({ logoUrls: ["/openwork-sidebar-mark.svg"], fallback: "message-square", invertInDark: true })
  const builtIn = MCP_QUICK_CONNECT.filter((entry) => entry.serverName === "openwork-cloud" || entry.serverName === "openwork-ui")
  expect(builtIn.map((entry) => entry.iconSrc)).toEqual(["/openwork-mark.svg", "/openwork-mark.svg"])
})
