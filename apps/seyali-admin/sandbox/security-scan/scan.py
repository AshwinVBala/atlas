#!/usr/bin/env python3
"""Runs the security scanners on an uploaded project copy, inside the console's cloud sandbox.

  python3 scan.py <upload.tar.gz> <project folder> <results folder>

The console starts it under Landlock with no network. It unpacks the upload (regular files only, within the size and
file limits), deletes the upload, runs semgrep, gitleaks and osv-scanner from the toolbox in their offline modes,
writes compact results for the member's machine, and deletes the unpacked copy before it exits, whatever happens.
Results hold no secret values: gitleaks redacts, semgrep's matched text is dropped, and code shown around a finding
is redacted. Python 3.9+ standard library only.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
BUNDLED_RULES = os.path.join(HERE, "rules")
SEVERITIES = ["critical", "high", "medium", "low", "info"]
SCANNERS = ["semgrep", "gitleaks", "osv-scanner"]
DEFAULT_TIMEOUTS = {"semgrep": 900, "gitleaks": 300, "osv-scanner": 300}
CONTEXT_BEFORE = 4
CONTEXT_AFTER = 5
LINE_WIDTH = 160
MESSAGE_WIDTH = 180
SKIPPED_DIRS = [".seyali", ".git", "node_modules"]

GITLEAKS_CONFIG = """[extend]
useDefault = true

[allowlist]
description = "Seyali scan output, git data and installed dependencies"
paths = ['''(?:^|/)\\.seyali/''', '''(?:^|/)\\.git/''', '''(?:^|/)node_modules/''']
"""

WHOLE_SECRETS = [
    re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),
    re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abprs]|sk|rk|sk_live|rk_live|AIza)[-_][A-Za-z0-9_\-]{10,}"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*"),
]
SECRET_NAME = r"[\w.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)[\w.-]*"
QUOTED_SECRET = re.compile(r"(?i)(" + SECRET_NAME + r"[\"']?\s*[:=]\s*)([\"'])([^\"'\s]{6,})([\"'])")
ENV_SECRET = re.compile(r"(?im)^(\s*(?:export\s+)?" + SECRET_NAME + r"\s*=\s*)([^\s\"'#]{6,})")
URL_PASSWORD = re.compile(r"(://[^/\s:@]+:)([^@\s/]+)(@)")
LONG_TOKEN = re.compile(r"[A-Za-z0-9+/=_\-]{32,}")


class LimitError(Exception):
    pass


class Workspace:
    def __init__(self, root: str, out: str):
        self.root = os.path.realpath(root)
        self.out = os.path.realpath(out)
        self.raw = os.path.join(self.out, "raw")

    def rel(self, path: str) -> str:
        full = path if os.path.isabs(path) else os.path.join(self.root, path)
        relative = os.path.relpath(os.path.normpath(full), self.root)
        return relative if not relative.startswith("..") else os.path.basename(path)

    def inside(self, relative: str):
        full = os.path.realpath(os.path.join(self.root, relative))
        return full if full == self.root or full.startswith(self.root + os.sep) else None


def semgrep_rule_dirs() -> list:
    configs = sorted(os.path.join(BUNDLED_RULES, name) for name in os.listdir(BUNDLED_RULES) if name.endswith((".yml", ".yaml")))
    registry = os.path.join(os.environ.get("SEYALI_TOOLBOX", ""), "share", "semgrep-rules", "registry")
    if os.environ.get("SEYALI_TOOLBOX") and os.path.isdir(registry):
        configs.append(registry)
    return configs


def now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def clip(text: str, width: int) -> str:
    text = " ".join(str(text).split())
    return text if len(text) <= width else text[: width - 3].rstrip() + "..."


def redact(text: str) -> str:
    def masked_token(match: re.Match) -> str:
        token = match.group(0)
        has_digit = any(ch.isdigit() for ch in token)
        has_alpha = any(ch.isalpha() for ch in token)
        return "[REDACTED]" if has_digit and has_alpha else token

    out = text
    for pattern in WHOLE_SECRETS:
        out = pattern.sub("[REDACTED]", out)
    out = QUOTED_SECRET.sub(lambda m: m.group(1) + m.group(2) + "[REDACTED]" + m.group(4), out)
    out = ENV_SECRET.sub(lambda m: m.group(1) + "[REDACTED]", out)
    out = URL_PASSWORD.sub(lambda m: m.group(1) + "[REDACTED]" + m.group(3), out)
    return LONG_TOKEN.sub(masked_token, out)


def write_atomic(path: str, text: str) -> None:
    temp = path + ".tmp"
    with open(temp, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.replace(temp, path)


def run_tool(argv: list, cwd: str, timeout: int, env: dict) -> dict:
    started = time.monotonic()
    try:
        process = subprocess.Popen(
            argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True
        )
    except OSError as error:
        return {"code": None, "stdout": "", "stderr": str(error), "timedOut": False, "seconds": 0.0}
    try:
        stdout, stderr = process.communicate(timeout=timeout)
        timed_out = False
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except OSError:
            process.kill()
        stdout, stderr = process.communicate()
        timed_out = True
    return {
        "code": process.returncode,
        "stdout": stdout.decode("utf-8", "replace"),
        "stderr": stderr.decode("utf-8", "replace"),
        "timedOut": timed_out,
        "seconds": round(time.monotonic() - started, 1),
    }


def tool_env(extra: dict) -> dict:
    env = dict(os.environ)
    for name in ["SEMGREP_APP_TOKEN", "SEMGREP_RULES", "SEMGREP_URL", "SEMGREP_APP_URL", "GITLEAKS_CONFIG"]:
        env.pop(name, None)
    env.update({"SEMGREP_SEND_METRICS": "off", "SEMGREP_ENABLE_VERSION_CHECK": "0", "NO_COLOR": "1"})
    env.update(extra)
    return env


def first_line(text: str) -> str:
    for line in text.splitlines():
        if line.strip():
            return line.strip()
    return ""


def version_of(command: str, args: list) -> str:
    result = run_tool([command] + args, os.getcwd(), 30, tool_env({}))
    match = re.search(r"\d+\.\d+\.\d+", result["stdout"] + " " + result["stderr"])
    return match.group(0) if match else ""


def finding_id(*parts: object) -> str:
    return "f" + hashlib.sha1("|".join(str(part) for part in parts).encode("utf-8")).hexdigest()[:8]


def lower_severity(severity: str) -> str:
    index = SEVERITIES.index(severity)
    return SEVERITIES[min(index + 1, len(SEVERITIES) - 1)]


def rule_prefix(config: str) -> str:
    folder = config if os.path.isdir(config) else os.path.dirname(config)
    parts = [part for part in folder.replace(os.sep, "/").split("/") if part not in ("", ".", "..")]
    return ".".join(parts) + "." if parts else ""


def short_rule(check_id: str, configs: list) -> str:
    check_id = check_id.lstrip(".")
    for prefix in sorted((rule_prefix(config) for config in configs), key=len, reverse=True):
        for start in range(len(prefix.split(".")) - 1):
            tail = ".".join(prefix.split(".")[start:])
            if tail and check_id.startswith(tail):
                return check_id[len(tail):]
    return check_id


def semgrep_severity(extra: dict) -> str:
    severity = {"ERROR": "high", "WARNING": "medium", "INFO": "low"}.get(str(extra.get("severity", "")).upper(), "medium")
    metadata = extra.get("metadata") if isinstance(extra.get("metadata"), dict) else {}
    if str(metadata.get("confidence", "")).upper() == "LOW":
        severity = lower_severity(severity)
    return severity


def is_secret_rule(rule: str, metadata: dict) -> bool:
    category = " ".join(str(metadata.get(key, "")) for key in ("subcategory", "category")).lower()
    cwe = json.dumps(metadata.get("cwe", "")).lower()
    return "secret" in rule.lower() or "secret" in category or "cwe-798" in cwe


def scan_semgrep(ws: Workspace, command: str, timeout: int) -> tuple:
    configs = semgrep_rule_dirs()
    if not configs:
        return {"status": "no-rules", "detail": "no local rules found"}, []
    raw = os.path.join(ws.raw, "semgrep.json")
    if os.path.exists(raw):
        os.remove(raw)
    experimental = ["--experimental"] if os.path.basename(command) == "osemgrep" else []
    argv = [command, "scan"] + experimental + ["--json", "--metrics=off", "--disable-version-check", "--quiet",
            "--timeout", "30", "--max-target-bytes", "2000000"]
    for skipped in SKIPPED_DIRS:
        argv += ["--exclude", skipped]
    for config in configs:
        argv += ["--config", config]
    argv.append(".")
    result = run_tool(argv, ws.root, timeout, tool_env({}))
    info = {"status": "ran", "seconds": result["seconds"], "rules": configs}
    if result["timedOut"]:
        info.update({"status": "timeout", "detail": "stopped after %ss" % timeout})
    try:
        data = json.loads(result["stdout"])
        if not isinstance(data, dict):
            raise ValueError("not an object")
    except ValueError:
        if info["status"] == "ran":
            info.update({"status": "failed", "detail": clip(redact(first_line(result["stderr"]) or "no output"), 300)})
        return info, []
    findings = []
    for item in data.get("results", []):
        extra = item.get("extra") if isinstance(item.get("extra"), dict) else {}
        metadata = extra.get("metadata") if isinstance(extra.get("metadata"), dict) else {}
        rule = short_rule(str(item.get("check_id", "")), configs)
        path = ws.rel(str(item.get("path", "")))
        start = item.get("start", {}) or {}
        end = item.get("end", {}) or {}
        secret = is_secret_rule(rule, metadata)
        findings.append({
            "id": finding_id("semgrep", rule, path, start.get("line")),
            "scanner": "semgrep",
            "rule": rule,
            "severity": semgrep_severity(extra),
            "kind": "secret" if secret else "code",
            "file": path,
            "line": int(start.get("line") or 0),
            "endLine": int(end.get("line") or start.get("line") or 0),
            "col": int(start.get("col") or 0),
            "endCol": int(end.get("col") or 0),
            "message": clip(redact(str(extra.get("message", ""))), MESSAGE_WIDTH),
        })
        for key in ("lines", "metavars", "dataflow_trace", "fix"):
            extra.pop(key, None)
    errors = [clip(redact(str(error.get("message", ""))), 200) for error in data.get("errors", []) if isinstance(error, dict)]
    info["errors"] = len(errors)
    if errors:
        info["firstError"] = errors[0]
    write_atomic(raw, json.dumps(data) + "\n")
    return info, findings


def scan_gitleaks(ws: Workspace, command: str, timeout: int) -> tuple:
    raw = os.path.join(ws.raw, "gitleaks.json")
    if os.path.exists(raw):
        os.remove(raw)
    help_text = run_tool([command, "help"], ws.root, 30, tool_env({}))
    has_dir = re.search(r"^\s+dir\s", help_text["stdout"] + help_text["stderr"], re.MULTILINE) is not None
    argv = [command, "dir", "."] if has_dir else [command, "detect", "--no-git", "--source", "."]
    if not os.path.exists(os.path.join(ws.root, ".gitleaks.toml")):
        config = os.path.join(ws.raw, "gitleaks.toml")
        write_atomic(config, GITLEAKS_CONFIG)
        argv += ["--config", config]
    argv += ["--report-format", "json", "--report-path", raw, "--redact", "--no-banner", "--exit-code", "0",
             "--log-level", "error", "--max-target-megabytes", "5"]
    result = run_tool(argv, ws.root, timeout, tool_env({}))
    info = {"status": "ran", "seconds": result["seconds"]}
    if result["timedOut"]:
        info.update({"status": "timeout", "detail": "stopped after %ss" % timeout})
    try:
        with open(raw, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        if info["status"] == "ran":
            info.update({"status": "failed", "detail": clip(redact(first_line(result["stderr"]) or "no output"), 300)})
        return info, []
    findings = []
    for item in data if isinstance(data, list) else []:
        if not isinstance(item, dict):
            continue
        path = ws.rel(str(item.get("File", "")))
        rule = str(item.get("RuleID", "secret"))
        line = int(item.get("StartLine") or 0)
        findings.append({
            "id": finding_id("gitleaks", rule, path, line),
            "scanner": "gitleaks",
            "rule": rule,
            "severity": "high",
            "kind": "secret",
            "file": path,
            "line": line,
            "endLine": int(item.get("EndLine") or line),
            "col": max(int(item.get("StartColumn") or 1) - 1, 1),
            "endCol": max(int(item.get("EndColumn") or 0), 0),
            "message": clip(str(item.get("Description", "Possible secret")), MESSAGE_WIDTH),
        })
        for key in ("Match", "Secret", "Line"):
            if key in item:
                item[key] = "REDACTED"
    write_atomic(raw, json.dumps(data) + "\n")
    return info, findings


def osv_databases() -> str:
    candidates = []
    if os.environ.get("OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY"):
        candidates.append(os.environ["OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY"])
    if os.environ.get("SEYALI_TOOLBOX"):
        candidates.append(os.path.join(os.environ["SEYALI_TOOLBOX"], "share", "osv-scanner"))
    for candidate in candidates:
        for sub in ("osv-scalibr", "osv-scanner"):
            folder = os.path.join(candidate, sub)
            if os.path.isdir(folder) and any(os.path.exists(os.path.join(folder, eco, "all.zip")) for eco in os.listdir(folder)):
                return candidate
    return ""


def cvss_severity(score: str) -> str:
    try:
        value = float(score)
    except (TypeError, ValueError):
        return "medium"
    if value >= 9:
        return "critical"
    if value >= 7:
        return "high"
    if value >= 4:
        return "medium"
    return "low" if value > 0 else "info"


def fixed_versions(vulns: list) -> list:
    fixed = []
    for vuln in vulns:
        for affected in vuln.get("affected", []) or []:
            for ranges in affected.get("ranges", []) or []:
                for event in ranges.get("events", []) or []:
                    if event.get("fixed") and event["fixed"] not in fixed:
                        fixed.append(event["fixed"])
    return fixed[:3]


def package_line(ws: Workspace, relative: str, name: str) -> int:
    full = ws.inside(relative)
    if not full or not name:
        return 0
    try:
        with open(full, encoding="utf-8", errors="replace") as handle:
            for number, line in enumerate(handle, 1):
                if name.lower() in line.lower():
                    return number
    except OSError:
        return 0
    return 0


def scan_osv(ws: Workspace, command: str, timeout: int) -> tuple:
    databases = osv_databases()
    if not databases:
        return {"status": "no-database", "detail": "no offline vulnerability databases in the toolbox. An admin adds them with the security scanners hook."}, []
    raw = os.path.join(ws.raw, "osv-scanner.json")
    if os.path.exists(raw):
        os.remove(raw)
    help_text = run_tool([command, "scan", "source", "--help"], ws.root, 30, tool_env({}))
    output_flag = "--output-file" if "--output-file" in help_text["stdout"] + help_text["stderr"] else "--output"
    argv = [command, "scan", "source", "--offline", "--offline-vulnerabilities", "--recursive", "--allow-no-lockfiles",
            "--format", "json", output_flag, raw, "."]
    result = run_tool(argv, ws.root, timeout, tool_env({"OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY": databases}))
    info = {"status": "ran", "seconds": result["seconds"], "databases": databases}
    missing = sorted(set(re.findall(r"could not load db for (\S+) ecosystem", result["stderr"])))
    if missing:
        info["missingDatabases"] = missing
    if result["timedOut"]:
        info.update({"status": "timeout", "detail": "stopped after %ss" % timeout})
    try:
        with open(raw, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        if info["status"] == "ran" and result["code"] not in (0, 1, 128):
            info.update({"status": "failed", "detail": clip(redact(first_line(result["stderr"]) or "no output"), 300)})
        return info, []
    findings = []
    for source in data.get("results", []) or []:
        path = ws.rel(str((source.get("source") or {}).get("path", "")))
        for package in source.get("packages", []) or []:
            meta = package.get("package") or {}
            vulns = {vuln.get("id"): vuln for vuln in package.get("vulnerabilities", []) or [] if isinstance(vuln, dict)}
            groups = package.get("groups") or [{"ids": [vid], "max_severity": ""} for vid in vulns]
            for group in groups:
                ids = [vid for vid in group.get("ids", []) if vid]
                if not ids:
                    continue
                members = [vulns[vid] for vid in ids if vid in vulns]
                aliases = [alias for alias in group.get("aliases", []) if alias.startswith(("CVE-", "GHSA-"))]
                summary = next((vuln.get("summary") for vuln in members if vuln.get("summary")), "")
                fixed = fixed_versions(members)
                name = str(meta.get("name", ""))
                version = str(meta.get("version", ""))
                label = ", ".join(([aliases[0]] if aliases else []) + [ids[0]])
                message = "%s %s (%s): %s%s" % (
                    name, version, meta.get("ecosystem", ""), label,
                    (". " + summary) if summary else "",
                )
                if fixed:
                    message += ". Fixed in " + ", ".join(fixed)
                findings.append({
                    "id": finding_id("osv-scanner", ids[0], path, name, version),
                    "scanner": "osv-scanner",
                    "rule": ids[0],
                    "severity": cvss_severity(group.get("max_severity", "")),
                    "kind": "dependency",
                    "file": path,
                    "line": package_line(ws, path, name),
                    "endLine": 0,
                    "col": 0,
                    "endCol": 0,
                    "message": clip(message, MESSAGE_WIDTH),
                    "package": name,
                    "version": version,
                    "fixed": fixed,
                })
    return info, findings


def dedupe(findings: list) -> list:
    rank = {severity: index for index, severity in enumerate(SEVERITIES)}
    kept: dict = {}
    for finding in findings:
        key = (finding["kind"], finding["file"], finding["line"]) if finding["kind"] != "dependency" else (finding["id"],)
        current = kept.get(key)
        if current is None:
            kept[key] = finding
            continue
        winner, loser = (finding, current) if rank[finding["severity"]] < rank[current["severity"]] else (current, finding)
        also = [entry for entry in current.get("also", []) + finding.get("also", []) if entry != winner["rule"]]
        label = "%s:%s" % (loser["scanner"], loser["rule"])
        if label not in also:
            also.append(label)
        winner["also"] = also[:5]
        kept[key] = winner
    return sorted(kept.values(), key=lambda item: (rank[item["severity"]], item["file"], item["line"], item["rule"]))


def context_lines(ws: Workspace, finding: dict) -> list:
    line = int(finding.get("line") or 0)
    full = ws.inside(finding.get("file", ""))
    if not line or not full or not os.path.isfile(full):
        return []
    try:
        with open(full, "rb") as handle:
            data = handle.read(4_000_000)
    except OSError:
        return ["    (the file cannot be read)"]
    if b"\x00" in data[:8192]:
        return ["    (binary file)"]
    text = data.decode("utf-8", "replace").splitlines()
    if finding["kind"] == "dependency":
        first, last = max(line - 1, 1), min(line + 1, len(text))
    else:
        first, last = max(line - CONTEXT_BEFORE, 1), min(line + CONTEXT_AFTER, len(text))
    end_line = int(finding.get("endLine") or line)
    out = []
    width = len(str(last))
    for number in range(first, last + 1):
        source = text[number - 1].replace("\t", "  ")
        if finding["kind"] == "secret" and line <= number <= max(end_line, line):
            start_col = int(finding.get("col") or 1) if number == line else 1
            end_col = int(finding.get("endCol") or 0) if number == end_line else 0
            keep = source[: max(start_col - 1, 0)] if number == line else ""
            tail = source[end_col:] if end_col and end_col < len(source) and number == end_line else ""
            source = keep + "[REDACTED]" + tail
        source = redact(source).rstrip()
        if len(source) > LINE_WIDTH:
            source = source[: LINE_WIDTH - 3] + "..."
        marker = ">" if line <= number <= max(end_line, line) else " "
        out.append("%s %s | %s" % (marker, str(number).rjust(width), source))
    return out


def counts(findings: list, key: str, order: list) -> str:
    tally: dict = {}
    for finding in findings:
        tally[finding[key]] = tally.get(finding[key], 0) + 1
    names = [name for name in order if name in tally] + sorted(name for name in tally if name not in order)
    return ", ".join("%s %d" % (name, tally[name]) for name in names) or "none"

def unpack(archive: str, dest: str, max_bytes: int, max_files: int) -> dict:
    os.makedirs(dest, exist_ok=True)
    root = os.path.realpath(dest)
    files = 0
    size = 0
    skipped = 0
    with tarfile.open(archive, "r:gz") as tar:
        for member in tar:
            name = os.path.normpath(member.name)
            if name in (".", "") or os.path.isabs(member.name) or name.startswith(".."):
                skipped += 1
                continue
            parts = name.split(os.sep)
            if any(part in (".git", ".seyali") for part in parts):
                skipped += 1
                continue
            target = os.path.join(root, name)
            if member.isdir():
                os.makedirs(target, exist_ok=True)
                continue
            if not member.isfile():
                skipped += 1
                continue
            files += 1
            size += member.size
            if files > max_files:
                raise LimitError("the project has more than %d files" % max_files)
            if size > max_bytes:
                raise LimitError("the project is larger than %d MB unpacked" % (max_bytes // 1_000_000))
            os.makedirs(os.path.dirname(target), exist_ok=True)
            source = tar.extractfile(member)
            if source is None:
                continue
            with source, open(target, "wb") as out:
                shutil.copyfileobj(source, out)
    return {"files": files, "bytes": size, "skipped": skipped}


def tsv(value: object) -> str:
    return " ".join(str(value).replace("\t", " ").split())


def write_results(ws: Workspace, meta: dict, findings: list) -> None:
    os.makedirs(os.path.join(ws.out, "context"), exist_ok=True)
    rows = []
    for finding in findings:
        rows.append("\t".join(tsv(finding.get(key, "")) for key in ("id", "severity", "scanner", "rule", "file", "line", "message")) + "\t" + tsv(", ".join(finding.get("also", []))))
        context = context_lines(ws, finding)
        if finding["kind"] == "dependency" and finding.get("fixed"):
            context.append("  fixed in: " + ", ".join(finding["fixed"]))
        write_atomic(os.path.join(ws.out, "context", finding["id"] + ".txt"), "\n".join(context) + ("\n" if context else ""))
    write_atomic(os.path.join(ws.out, "findings.jsonl"), "".join(json.dumps(finding, sort_keys=True) + "\n" for finding in findings))
    write_atomic(os.path.join(ws.out, "findings.tsv"), "".join(row + "\n" for row in rows))
    write_atomic(os.path.join(ws.out, "scan.json"), json.dumps(meta, indent=2) + "\n")
    if os.path.exists(os.path.join(ws.raw, "gitleaks.toml")):
        os.remove(os.path.join(ws.raw, "gitleaks.toml"))
    lines = []
    for name, info in meta["scanners"].items():
        detail = info.get("detail") or ""
        if info.get("missingDatabases"):
            detail = "no offline database for " + ", ".join(info["missingDatabases"])
        lines.append("  %s: %s%s" % (name, info.get("status", ""), (" (%s)" % detail) if detail else ""))
    lines.append("Findings: %d (%s)" % (len(findings), counts(findings, "severity", SEVERITIES)))
    lines.append("By scanner: %s" % counts(findings, "scanner", SCANNERS))
    write_atomic(os.path.join(ws.out, "summary.txt"), "\n".join(lines) + "\n")


def tally(findings: list, key: str) -> dict:
    result: dict = {}
    for finding in findings:
        result[finding[key]] = result.get(finding[key], 0) + 1
    return result


def main(argv: list) -> int:
    if len(argv) != 3:
        sys.stderr.write("usage: scan.py <upload.tar.gz> <project folder> <results folder>\n")
        return 2
    archive, project, out = argv
    ws = Workspace(project, out)
    os.makedirs(ws.raw, exist_ok=True)
    started = time.monotonic()
    meta: dict = {"startedAt": now_iso(), "scanners": {}}
    status = {"ok": False}
    try:
        try:
            meta["upload"] = unpack(archive, project, int(os.environ.get("SEYALI_SCAN_MAX_BYTES", "500000000")), int(os.environ.get("SEYALI_SCAN_MAX_FILES", "50000")))
        except (LimitError, tarfile.TarError, OSError, EOFError) as error:
            status.update({"error": "limit" if isinstance(error, LimitError) else "unreadable", "message": str(error) if isinstance(error, LimitError) else "the upload is not a readable tar.gz"})
            return 0
        finally:
            if os.path.exists(archive):
                os.remove(archive)
        ws = Workspace(project, out)
        findings: list = []
        runners = {"semgrep": scan_semgrep, "gitleaks": scan_gitleaks, "osv-scanner": scan_osv}
        timeout = int(os.environ.get("SEYALI_SCAN_TIMEOUT", "0"))
        for name in SCANNERS:
            command = (shutil.which("osemgrep") or shutil.which("semgrep")) if name == "semgrep" else shutil.which(name)
            if not command:
                meta["scanners"][name] = {"status": "missing", "detail": "not in the console's toolbox; an admin adds it with the security scanners hook"}
                continue
            limit = min(timeout, DEFAULT_TIMEOUTS[name]) if timeout else DEFAULT_TIMEOUTS[name]
            info, found = runners[name](ws, command, limit)
            info.pop("rules", None)
            info.pop("databases", None)
            info["version"] = version_of(command, ["version"] if name == "gitleaks" else ["--version"])
            info["findings"] = len(found)
            meta["scanners"][name] = info
            findings.extend(found)
        findings = dedupe(findings)
        meta.update({"finishedAt": now_iso(), "total": len(findings), "severity": tally(findings, "severity"), "byScanner": tally(findings, "scanner")})
        write_results(ws, meta, findings)
        status.update({"ok": True})
        return 0
    finally:
        shutil.rmtree(project, ignore_errors=True)
        status["seconds"] = round(time.monotonic() - started, 1)
        status["files"] = meta.get("upload", {}).get("files", 0)
        status["severity"] = meta.get("severity", {})
        status["scanners"] = {name: {"status": info.get("status"), "findings": info.get("findings", 0)} for name, info in meta["scanners"].items()}
        sys.stdout.write(json.dumps(status) + "\n")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
