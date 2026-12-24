---
name: security-scan
description: Defensive security review of the user's own code. The organization's console scans a temporary copy of the project offline (semgrep, gitleaks, osv-scanner) and deletes it, then you triage the findings a few at a time and write a short report. Use when asked to security review, audit or scan code for vulnerabilities, secrets or vulnerable dependencies.
---

# Security scan

Defensive review of code the user owns. Scanners on the organization's console read the project. You read only their findings.

`S` means `sh <base directory of this skill>/secscan.sh`. Run every command from the folder under review.

1. Scan first: `S scan`. It sends a temporary copy of the folder (no `.git`, `node_modules` or git-ignored files) to the console, which scans it in its sandbox, deletes the copy and sends findings back to `.seyali/security/`. Give the shell command a timeout of 900000 ms. Never read or list the whole repository yourself.
2. Tell the user the scan summary in two or three lines: counts by severity, and any scanner the console lacks.
3. Triage in batches of 3. `S next` shows the next 3 untriaged findings with code around each. Decide from that snippet, then record each one:
   `S triage <id> confirmed|false-positive|needs-review "<one-line reason>"`
   Open a file only when the snippet is not enough, and read at most 30 lines around the finding.
4. For each confirmed finding, add one short fix: `S note <id> "<fix in one or two sentences>"`.
5. After 3 batches, stop unless the user asked for everything. Tell the user how many findings are confirmed and the worst ones in one line each. Offer to continue, or to write the report.
6. The report is `.seyali/security/SECURITY-REPORT.md`, written one section at a time. `/report` writes it on seyali-cyber. Asked to write it here, follow the same steps:
   - `S report` gathers the findings, triage and fix notes into `.seyali/security/report-material.md` and lists the confirmed findings. Read what the report commands print, not that file or the raw output.
   - `S report start` begins the report with its title.
   - Append each section with `S report add`, the section on standard input (a `<<'SECTION'` here-document), under 6,000 bytes: an executive summary; one section per confirmed finding (what, where, impact, fix) after `S report finding <id>`; needs-review items from `S report review`; false positives as a short list from `S report false-positives`; the method (scanners, versions, date) from `S report method`.
   - Give the report's path. Do not paste the report.

Rules:

- Keep each reply under about 600 tokens. Some models stop at 1,024 output tokens. One batch per reply.
- Never print, repeat or write a secret value. Name a secret by file, line and rule. The findings already hide values.
- Change code only when the user asks, as small edits, one finding at a time.
- For a vulnerable dependency, name the fixed version the finding shows. Upgrade only when asked.
- If the scan is refused or a scanner is missing, tell the user what it said. Nothing is installed on this computer.
- Review only code the user may review. Explain risks and fixes. Do not write exploits.
