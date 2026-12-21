import { execFileSync } from "node:child_process";

/**
 * Third-party code kept in this repository with its own toolchain and conventions, such as the vendored OpenCode
 * engine at vendor/opencode. Checks of OpenWork's own files skip it; check-prose-habits.mjs uses the same rule.
 */
export const VENDORED_PATH = /(?:^|\/)vendor\//;

/** Every file Git tracks under `root`. The listing can pass the 1 MB default exec buffer, so the limit is raised. */
export function trackedFiles(root, { env = process.env, includeVendored = true } = {}) {
  const files = execFileSync("git", ["ls-files", "-z", "--cached"], {
    cwd: root,
    env,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  }).split("\0").filter(Boolean);
  return includeVendored ? files : files.filter((file) => !VENDORED_PATH.test(file));
}
