import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { build, version as esbuildVersion } from "esbuild"

const VERSION = "13.5.1"
const here = path.dirname(fileURLToPath(import.meta.url))
const target = path.join(here, "../src/ui/vendor/firebase-auth.js")
const from = process.argv[2]
if (!from) {
  process.stderr.write(`Install firebase@${VERSION} in an empty folder (npm install --ignore-scripts firebase@${VERSION}), then run: node scripts/bundle-firebase.mjs <that folder>\n`)
  process.exit(1)
}
const manifest = JSON.parse(await readFile(path.join(from, "node_modules/firebase/package.json"), "utf8"))
const installed = manifest.version
if (installed !== VERSION) {
  process.stderr.write(`Found firebase ${installed}; this bundle is pinned to ${VERSION}. Change VERSION here on purpose to update it.\n`)
  process.exit(1)
}
await build({
  stdin: {
    contents: [
      'export { initializeApp } from "firebase/app"',
      'export { initializeAuth, browserSessionPersistence, browserPopupRedirectResolver, GoogleAuthProvider, OAuthProvider, signInWithPopup, sendSignInLinkToEmail, isSignInWithEmailLink, signInWithEmailLink, deleteUser, signOut } from "firebase/auth"',
    ].join("\n"),
    resolveDir: from,
    loader: "js",
  },
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2020",
  minify: true,
  legalComments: "eof",
  outfile: target,
})
const digest = createHash("sha256").update(await readFile(target)).digest("hex")
await writeFile(path.join(here, "../src/ui/vendor/firebase-auth.json"), `${JSON.stringify({ package: "firebase", version: VERSION, license: manifest.license, modules: ["firebase/app", "firebase/auth"], esbuild: esbuildVersion, sha256: digest }, null, 2)}\n`)
process.stdout.write(`Bundled firebase ${VERSION} into ${target} (sha256 ${digest})\n`)
