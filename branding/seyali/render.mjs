// Renders Seyali's logo and app icons from one geometry. Run from the repo root with Node 24 and Playwright:
//   node branding/seyali/render.mjs
// It writes the SVG masters and the PNG and ICO files the apps use; commit the results.
import { writeFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"

const { chromium } = createRequire(import.meta.url)("playwright")

const OUT = dirname(fileURLToPath(import.meta.url))
const ROOT = join(OUT, "..", "..")
const COLORS = { sky: "#3FA9F5", gold: "#F2B33D", ink: "#0E1A2B", night: "#0B1626", white: "#FFFFFF" }

const point = (cx, cy, r, deg) => {
  const t = ((deg - 90) * Math.PI) / 180
  return [cx + r * Math.cos(t), cy + r * Math.sin(t)]
}
const arc = (cx, cy, r, a0, a1) => {
  const [x0, y0] = point(cx, cy, r, a0)
  const [x1, y1] = point(cx, cy, r, a1)
  const large = (((a1 - a0) % 360) + 360) % 360 > 180 ? 1 : 0
  return `M${x0.toFixed(1)},${y0.toFixed(1)} A${r},${r} 0 ${large} 1 ${x1.toFixed(1)},${y1.toFixed(1)}`
}
// Two hooks from Canoe's rings, set apart so each stays whole. Centred on (512, 512) in a 1024 square.
const GAP = 205
const HOOKS = [arc(512, 512 - GAP, 150, 40, 270), arc(512, 512 + GAP, 150, 220, 450)]
const mark = (color) => HOOKS.map((d) => `<path d="${d}" fill="none" stroke="${color}" stroke-width="96" stroke-linecap="round"/>`).join("")
// The mark alone, cropped to a square around it.
const markSvg = (color) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="85 85 854 854">${mark(color)}</svg>\n`
// The mark centred in a 1024 square at a given height share, on an optional background.
const tile = ({ color, background, share = 0.62, body = 1024, radius = 0, shadow = false }) => {
  const offset = (1024 - body) / 2
  const scale = (share * body) / 806
  const back = background
    ? `<rect x="${offset}" y="${offset}" width="${body}" height="${body}" rx="${radius}" fill="${background}"${shadow ? ' filter="url(#s)"' : ""}/>`
    : ""
  const defs = shadow ? `<defs><filter id="s" x="-10%" y="-10%" width="120%" height="125%"><feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000" flood-opacity="0.28"/></filter></defs>` : ""
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">${defs}${back}<g transform="translate(512 512) scale(${scale.toFixed(4)}) translate(-512 -512)">${mark(color)}</g></svg>\n`
}

for (const [name, color] of Object.entries({ sky: COLORS.sky, gold: COLORS.gold, ink: COLORS.ink, white: COLORS.white }))
  writeFileSync(join(OUT, `seyali-mark-${name}.svg`), markSvg(color))

const icons = {
  "app-icon-ios.png": tile({ color: COLORS.sky, background: COLORS.white }),
  "app-icon-ios-dark.png": tile({ color: COLORS.gold, background: COLORS.night }),
  "app-icon-ios-tinted.png": tile({ color: "#E6E6E6", background: "#000000" }),
  "app-icon-macos.png": tile({ color: COLORS.sky, background: COLORS.white, body: 824, radius: 185, shadow: true }),
  "app-icon-windows.png": tile({ color: COLORS.sky, background: COLORS.white, body: 904, radius: 200 }),
  "mark-sky.png": markSvg(COLORS.sky),
}

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1024, height: 1024 } })
const render = async (svg, size) => {
  await page.setViewportSize({ width: size, height: size })
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`)
  return page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } })
}
for (const [file, svg] of Object.entries(icons)) writeFileSync(join(OUT, file), await render(svg, 1024))

// Windows: the app logo PNG and a multi-size ICO. Small sizes use the bare mark, which stays readable there.
const windowsAssets = join(ROOT, "apps", "windows", "SeyaliAgent", "Assets")
mkdirSync(windowsAssets, { recursive: true })
writeFileSync(join(windowsAssets, "AppLogo.png"), await render(icons["app-icon-windows.png"], 256))
const entries = []
for (const size of [16, 24, 32, 48, 64, 128, 256]) {
  const svg = size <= 32 ? markSvg(COLORS.sky) : icons["app-icon-windows.png"]
  entries.push({ size, data: await render(svg, size) })
}
const header = Buffer.alloc(6 + 16 * entries.length)
header.writeUInt16LE(0, 0)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(entries.length, 4)
let offset = header.length
entries.forEach(({ size, data }, i) => {
  const at = 6 + 16 * i
  header.writeUInt8(size >= 256 ? 0 : size, at)
  header.writeUInt8(size >= 256 ? 0 : size, at + 1)
  header.writeUInt16LE(1, at + 4)
  header.writeUInt16LE(32, at + 6)
  header.writeUInt32LE(data.length, at + 8)
  header.writeUInt32LE(offset, at + 12)
  offset += data.length
})
writeFileSync(join(windowsAssets, "AppIcon.ico"), Buffer.concat([header, ...entries.map((entry) => entry.data)]))

// The console's mark and browser-tab icon.
writeFileSync(join(ROOT, "apps", "seyali-admin", "src", "ui", "logo.svg"), markSvg(COLORS.sky))
await browser.close()
