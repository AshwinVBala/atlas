---
description: Write SECURITY-REPORT.md from the latest security scan, one section at a time
---

Write the security report for the folder you are working in. You write at most 1,024 tokens per reply and each request has 90 seconds, so build the report in small steps: each step is one short command, or one section of at most about 250 words. Never write the whole report at once.

Load the security-scan skill first. `S` below means `sh <base directory of that skill>/secscan.sh`. Run every command from the folder under review. If the skill is not available to you, tell the person and stop.

1. Run `S status`. If it says there are no findings yet, tell the person this folder has no scan yet and offer to run one with `S scan`. Stop there.
2. If some findings are untriaged, say how many, and that the report covers the triaged ones. Carry on.
3. Run `S report`. It gathers the findings, triage and fix notes into `.seyali/security/report-material.md` and lists the confirmed findings. Read only what the steps below print. Do not open the material file or the scanners' raw output.
4. Run `S report start`. It begins `.seyali/security/SECURITY-REPORT.md` with its title.
5. Executive summary, at most 120 words: the counts by severity and by triage, and the worst confirmed findings in one line each. Append it as below, with the section between the two `SECTION` lines:

   ```
   S report add <<'SECTION'
   ## Executive summary

   ...
   SECTION
   ```

6. Each confirmed finding, one at a time: run `S report finding <id>`, then append one section. Start the first one with the line `## Confirmed findings`. Each section is a `### <severity>: <short title> (<id>)` heading and four short paragraphs: **What**, **Where** (file and line), **Impact** and **Fix**. Use the fix note when there is one.
7. Run `S report review` and append `## Needs review`: one line per finding with what to check. Write "None." when there are none.
8. Run `S report false-positives` and append `## False positives` as a short list: the id, the file and the reason in a few words.
9. Run `S report method` and append `## Method`: each scanner with its version and status, the scan date, and that the console scanned a temporary copy offline and deleted it.
10. Tell the person, in one or two lines, that the report is at `.seyali/security/SECURITY-REPORT.md`. Do not paste it.

Rules:

- Never write, repeat or quote a secret value, even one you see in code. Name a secret by its file, line and rule.
- Each `S report add` carries one section of under 6,000 bytes. If one is refused as too long, shorten it and add it again.
- Keep each reply short, and read no file the steps do not name.
