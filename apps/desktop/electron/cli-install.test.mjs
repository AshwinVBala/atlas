import assert from "node:assert/strict";
import { lstat, mkdtemp, readlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cliInstallPlan, installCli, macAdminScript, windowsPathScript } from "./cli-install.mjs";

const engine = "/Applications/Seyali Agent.app/Contents/Resources/sidecars/opencode2";

test("macOS links into /usr/local/bin with an administrator prompt", () => {
  const plan = cliInstallPlan({ platform: "darwin", command: "seyali", engineBinary: engine, home: "/Users/a" });
  assert.deepEqual(plan, { kind: "symlink", link: "/usr/local/bin/seyali", target: engine, admin: true });
  const script = macAdminScript(plan);
  assert.match(script, /set targetPath to "\/Applications\/Seyali Agent\.app\/Contents\/Resources\/sidecars\/opencode2"/);
  assert.match(script, /quoted form of targetPath/);
  assert.match(script, /with administrator privileges$/);
});

test("macOS script escapes quotes in paths", () => {
  const script = macAdminScript({ link: "/usr/local/bin/seyali", target: '/tmp/a"b\\c' });
  assert.match(script, /set targetPath to "\/tmp\/a\\"b\\\\c"/);
});

test("Windows writes a .cmd shim and adds its folder to the user PATH once", () => {
  const plan = cliInstallPlan({
    platform: "win32",
    command: "seyali",
    engineBinary: "C:\\Program Files\\Seyali Agent\\resources\\sidecars\\opencode2.exe",
    localAppData: "C:\\Users\\a\\AppData\\Local",
    appName: "Seyali Agent",
  });
  assert.equal(plan.file, "C:\\Users\\a\\AppData\\Local\\Programs\\Seyali Agent\\bin\\seyali.cmd");
  assert.equal(plan.contents, '@echo off\r\n"C:\\Program Files\\Seyali Agent\\resources\\sidecars\\opencode2.exe" %*\r\n');
  assert.match(windowsPathScript("C:\\it's\\bin"), /\$dir = 'C:\\it''s\\bin'/);
  assert.match(windowsPathScript("C:\\bin"), /-notcontains \$dir/);
});

test("refuses a bad command name or a missing engine", () => {
  assert.throws(() => cliInstallPlan({ platform: "linux", command: "../seyali", engineBinary: engine, home: "/h" }));
  assert.throws(() => cliInstallPlan({ platform: "linux", command: "seyali", engineBinary: undefined, home: "/h" }));
});

test("Linux links into ~/.local/bin, replacing an older link", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "cli-install-"));
  try {
    const plan = cliInstallPlan({ platform: "linux", command: "seyali", engineBinary: engine, home });
    assert.equal(plan.admin, false);
    await installCli(plan);
    const message = await installCli(plan);
    assert.equal((await lstat(plan.link)).isSymbolicLink(), true);
    assert.equal(await readlink(plan.link), engine);
    assert.match(message, /Installed seyali/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
