// "Install the command in PATH": puts the engine bundled with this app on the user's PATH under a short command
// name (`seyali` in Seyali Agent), the way an editor installs its `code` command. The command runs the same binary the
// app runs, so the terminal and the app always match after an update.
import { execFile } from "node:child_process";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const COMMAND_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Where the command goes on each platform.
 * - macOS: /usr/local/bin, on every shell's PATH; writing there asks for an administrator password.
 * - Linux: ~/.local/bin, the XDG user bin directory most distributions put on PATH.
 * - Windows: a .cmd shim under %LOCALAPPDATA%\Programs\<app>\bin, added to the user's PATH.
 */
export function cliInstallPlan({ platform, command, engineBinary, home, localAppData, appName }) {
  if (!COMMAND_NAME.test(command ?? "")) throw new Error(`Invalid command name: ${command}`);
  const paths = platform === "win32" ? path.win32 : path.posix;
  if (!engineBinary || !paths.isAbsolute(engineBinary)) throw new Error("The bundled engine was not found.");
  if (platform === "darwin") {
    return { kind: "symlink", link: path.posix.join("/usr/local/bin", command), target: engineBinary, admin: true };
  }
  if (platform === "win32") {
    if (!localAppData) throw new Error("LOCALAPPDATA is not set.");
    const dir = path.win32.join(localAppData, "Programs", appName, "bin");
    return {
      kind: "cmd",
      dir,
      file: path.win32.join(dir, `${command}.cmd`),
      contents: `@echo off\r\n"${engineBinary}" %*\r\n`,
    };
  }
  return { kind: "symlink", link: path.posix.join(home, ".local", "bin", command), target: engineBinary, admin: false };
}

/** AppleScript that links the command with an administrator prompt; paths go through `quoted form of`. */
export function macAdminScript(plan) {
  const literal = (value) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  const dir = path.posix.dirname(plan.link);
  return [
    `set targetPath to ${literal(plan.target)}`,
    `set linkPath to ${literal(plan.link)}`,
    `set dirPath to ${literal(dir)}`,
    'do shell script "mkdir -p " & quoted form of dirPath & " && ln -sfn " & quoted form of targetPath & " " & quoted form of linkPath with administrator privileges',
  ].join("\n");
}

/** PowerShell that adds `dir` to the user's PATH once, without the 1024-character truncation of setx. */
export function windowsPathScript(dir) {
  const quoted = `'${dir.replaceAll("'", "''")}'`;
  return [
    `$dir = ${quoted}`,
    "$current = [Environment]::GetEnvironmentVariable('Path', 'User')",
    "$parts = @($current -split ';' | Where-Object { $_ -ne '' })",
    "if ($parts -notcontains $dir) { [Environment]::SetEnvironmentVariable('Path', (($parts + $dir) -join ';'), 'User') }",
  ].join("; ");
}

/** Installs the command. Returns a message for the user; throws with a readable message on failure. */
export async function installCli(plan, { exec = run } = {}) {
  if (plan.kind === "cmd") {
    await mkdir(plan.dir, { recursive: true });
    await writeFile(plan.file, plan.contents, "utf8");
    await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsPathScript(plan.dir)]);
    return `Installed ${path.win32.basename(plan.file, ".cmd")}. Open a new terminal to use it.`;
  }
  if (plan.admin) {
    await exec("osascript", ["-e", macAdminScript(plan)]);
  } else {
    await mkdir(path.posix.dirname(plan.link), { recursive: true });
    await rm(plan.link, { force: true });
    await symlink(plan.target, plan.link);
  }
  const name = path.posix.basename(plan.link);
  const onPath = (process.env.PATH ?? "").split(path.delimiter).includes(path.posix.dirname(plan.link));
  return onPath
    ? `Installed ${name}. Open a new terminal and run "${name}".`
    : `Installed ${name} in ${path.posix.dirname(plan.link)}. Add that folder to your PATH, then open a new terminal.`;
}
