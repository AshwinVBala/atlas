#!/bin/sh
# Security scan client for the security-scan skill. POSIX sh with curl, tar, awk and sed, so it needs nothing that
# macOS does not ship. It never installs or keeps scanners on this computer.
#
#   sh secscan.sh scan                 send a temporary copy of this folder to the organization's console, which
#                                      scans it in its cloud sandbox, deletes the copy, and sends findings back
#   sh secscan.sh next [N]             show the next N (default 3) untriaged findings with code around each
#   sh secscan.sh triage ID confirmed|false-positive|needs-review "reason"
#   sh secscan.sh note ID "short fix suggestion"
#   sh secscan.sh status
#   sh secscan.sh report               gather findings, triage and notes into .seyali/security/report-material.md
#   sh secscan.sh report finding ID    one confirmed finding's material, with code around it
#   sh secscan.sh report review | false-positives | untriaged | method
#   sh secscan.sh report start         begin .seyali/security/SECURITY-REPORT.md with its title
#   sh secscan.sh report add           append the section on standard input (at most 6000 bytes)
#
# The console address and key are the ones this agent uses for models (PARAFRAMES_MODEL_BASE_URL with
# PARAFRAMES_MODEL_API_KEY or PARAFRAMES_MODEL_API_KEY_FILE). The key is never printed.
set -eu

script="$0"
root="$(pwd -P)"
dir="$root/.seyali/security"
findings="$dir/findings.tsv"
triage="$dir/triage.tsv"
tab="$(printf '\t')"
max_upload_mb="${SEYALI_SCAN_MAX_UPLOAD_MB:-50}"

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

console_url() {
  if [ -n "${SEYALI_CONSOLE_URL:-}" ]; then
    printf '%s' "${SEYALI_CONSOLE_URL%/}"
    return
  fi
  printf '%s' "${PARAFRAMES_MODEL_BASE_URL:-}" | sed -n 's#^\(https\{0,1\}://[^/]*\).*$#\1#p'
}

console_key() {
  if [ -n "${PARAFRAMES_MODEL_API_KEY:-}" ]; then
    printf '%s' "$PARAFRAMES_MODEL_API_KEY"
  elif [ -n "${PARAFRAMES_MODEL_API_KEY_FILE:-}" ] && [ -r "$PARAFRAMES_MODEL_API_KEY_FILE" ]; then
    tr -d '\r\n' < "$PARAFRAMES_MODEL_API_KEY_FILE"
  fi
}

git_usable() {
  command -v git >/dev/null 2>&1 || return 1
  if [ "$(uname -s)" = Darwin ] && [ "$(command -v git)" = /usr/bin/git ]; then
    /usr/bin/xcode-select -p >/dev/null 2>&1 || return 1
  fi
  git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1
}

list_files() {
  if git_usable; then
    git -C "$root" ls-files -z --cached --others --exclude-standard -- . \
      ':(exclude,glob)**/.seyali/**' ':(exclude,glob).seyali/**' ':(exclude,glob)**/node_modules/**' ':(exclude,glob)node_modules/**' |
      tr '\0' '\n'
  else
    (cd "$root" && find . \( -name .git -o -name .seyali -o -name node_modules -o -name .venv -o -name venv \
      -o -name __pycache__ -o -name .tox -o -name .next -o -name .cache -o -name .DS_Store \) -prune -o -type f -print) |
      sed 's#^\./##'
  fi | while IFS= read -r file; do
    if [ -f "$root/$file" ] && [ ! -L "$root/$file" ]; then printf './%s\n' "$file"; fi
  done
}

keep_out_of_git() {
  mkdir -p "$dir"
  [ -f "$dir/.gitignore" ] || printf '*\n' > "$dir/.gitignore"
  if git_usable; then
    exclude="$(git -C "$root" rev-parse --git-path info/exclude 2>/dev/null || true)"
    case "$exclude" in /*) ;; ?*) exclude="$root/$exclude" ;; esac
    if [ -n "$exclude" ] && ! grep -qx '.seyali/security/' "$exclude" 2>/dev/null; then
      mkdir -p "$(dirname "$exclude")" && printf '.seyali/security/\n' >> "$exclude"
    fi
  fi
}

http() {
  out="$1"
  shift
  curl -sS --connect-timeout 30 -o "$out" -w '%{http_code}' -H @"$work/headers" "$@" 2>"$work/curl.err" || {
    printf '000'
    return 0
  }
}

json_field() {
  sed -n "s/.*\"$1\": *\"\([^\"]*\)\".*/\1/p" "$2" | head -n 1
}

console_error() {
  message="$(json_field error "$1")"
  [ -n "$message" ] || message="$(json_field message "$1")"
  [ -n "$message" ] || message="the console answered $2$(sed 's/^/: /' "$work/curl.err" 2>/dev/null | head -n 1)"
  printf '%s' "$message"
}

scan() {
  url="$(console_url)"
  key="$(console_key)"
  [ -n "$url" ] && [ -n "$key" ] || fail "No console address and key in this session (PARAFRAMES_MODEL_BASE_URL and its key). Scans run on the organization's console."
  command -v curl >/dev/null 2>&1 || fail "curl is needed to reach the console."
  work="$(mktemp -d "${TMPDIR:-/tmp}/seyali-scan.XXXXXX")"
  trap 'rm -rf "$work"' EXIT INT TERM
  umask 077
  printf 'Authorization: Bearer %s\n' "$key" > "$work/headers"
  list_files > "$work/files"
  count="$(wc -l < "$work/files" | tr -d ' ')"
  [ "$count" -gt 0 ] || fail "No files to scan in $root."
  COPYFILE_DISABLE=1 tar -czf "$work/project.tar.gz" -C "$root" -T "$work/files" 2>"$work/tar.err" ||
    fail "Could not package the project: $(head -n 1 "$work/tar.err")"
  bytes="$(wc -c < "$work/project.tar.gz" | tr -d ' ')"
  [ "$bytes" -le $((max_upload_mb * 1000000)) ] ||
    fail "The project is $((bytes / 1000000)) MB packed, over the $max_upload_mb MB limit. Scan a smaller folder."
  code="$(http "$work/created" -X POST -H 'content-type: application/gzip' --data-binary @"$work/project.tar.gz" "$url/v1/security-scans")"
  [ "$code" = 202 ] || fail "The console did not start the scan: $(console_error "$work/created" "$code")"
  id="$(json_field id "$work/created")"
  printf 'Sent %s files (%s KB) to the console; it scans them in its sandbox and deletes the copy.\n' "$count" "$((bytes / 1000))"
  waited=0
  while :; do
    code="$(http "$work/state" "$url/v1/security-scans/$id")"
    [ "$code" = 200 ] || fail "Lost the scan: $(console_error "$work/state" "$code")"
    state="$(json_field status "$work/state")"
    case "$state" in
      done) break ;;
      failed) fail "The scan failed on the console: $(json_field message "$work/state")" ;;
    esac
    [ "$waited" -lt "${SEYALI_SCAN_WAIT_SECONDS:-1800}" ] || fail "The scan is still running on the console after $waited seconds. Run scan again later."
    sleep 2
    waited=$((waited + 2))
  done
  code="$(http "$work/result.tar.gz" "$url/v1/security-scans/$id/result")"
  [ "$code" = 200 ] || fail "Could not fetch the results: $(console_error "$work/result.tar.gz" "$code")"
  mkdir -p "$work/result"
  tar -xzf "$work/result.tar.gz" -C "$work/result" || fail "The results from the console could not be unpacked."
  keep_out_of_git
  rm -rf "$dir/raw" "$dir/context" "$dir/findings.jsonl" "$dir/findings.tsv" "$dir/scan.json" "$dir/summary.txt"
  for entry in raw context findings.jsonl findings.tsv scan.json summary.txt; do
    if [ -e "$work/result/$entry" ]; then mv "$work/result/$entry" "$dir/$entry"; fi
  done
  printf 'Security scan of %s finished.\n' "$(basename "$root")"
  cat "$dir/summary.txt"
  printf 'Untriaged: %s. Next batch: sh %s next\n' "$(untriaged_count)" "$script"
  printf 'Findings: .seyali/security/findings.jsonl, raw scanner output in .seyali/security/raw/ (kept out of git).\n'
}

triage_file() {
  if [ -f "$triage" ]; then printf '%s' "$triage"; else printf '/dev/null'; fi
}

untriaged_count() {
  awk -F'\t' 'FILENAME == ARGV[1] { if ($2 != "note") done[$1] = 1; next } !($1 in done) { n++ } END { print n + 0 }' "$(triage_file)" "$findings"
}

need_findings() {
  [ -f "$findings" ] || fail "No findings yet. Run: sh $script scan"
}

next() {
  need_findings
  n="${1:-3}"
  case "$n" in '' | *[!0-9]*) fail "next takes a number of findings" ;; esac
  [ "$n" -ge 1 ] || n=1
  [ "$n" -le 10 ] || n=10
  left="$(untriaged_count)"
  if [ "$left" -eq 0 ]; then
    printf 'Every finding is triaged. Gather the report material: sh %s report\n' "$script"
    return
  fi
  awk -F'\t' -v n="$n" 'FILENAME == ARGV[1] { if ($2 != "note") done[$1] = 1; next }
    !($1 in done) && shown < n {
      shown++
      printf "@@%s\n[%s] %s %s %s\n", $1, $1, $2, $3, $4
      printf "%s  %s\n", ($6 + 0 > 0 ? $5 ":" $6 : $5), $7
      if ($8 != "") printf "Same place: %s\n", $8
    }' "$(triage_file)" "$findings" | {
    current=""
    while IFS= read -r row; do
      case "$row" in
        @@*)
          context_of "$current"
          current="${row#@@}"
          ;;
        *) printf '%s\n' "$row" ;;
      esac
    done
    context_of "$current"
  }
  printf '%s untriaged left, including these. Record each: sh %s triage ID confirmed|false-positive|needs-review "reason"\n' "$left" "$script"
}

context_of() {
  [ -n "$1" ] || return 0
  if [ -s "$dir/context/$1.txt" ]; then cat "$dir/context/$1.txt"; fi
  printf '\n'
}

one_line() {
  width="$1"
  shift
  printf '%s' "$*" | tr '\t\r\n' '   ' | cut -c "1-$width"
}

known_id() {
  awk -F'\t' -v id="$1" '$1 == id { found = 1 } END { exit found ? 0 : 1 }' "$findings"
}

record_triage() {
  need_findings
  [ $# -ge 3 ] || fail "Usage: sh $script triage ID confirmed|false-positive|needs-review \"reason\""
  id="$1"
  status="$2"
  shift 2
  case "$status" in confirmed | false-positive | needs-review) ;; *) fail "Status must be one of: confirmed, false-positive, needs-review" ;; esac
  known_id "$id" || fail "No finding $id. Run next to see current IDs."
  reason="$(one_line 300 "$*")"
  printf '%s\t%s\t%s\t%s\n' "$id" "$status" "$reason" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$triage"
  printf '%s marked %s. %s untriaged left.\n' "$id" "$status" "$(untriaged_count)"
}

record_note() {
  need_findings
  [ $# -ge 2 ] || fail "Usage: sh $script note ID \"short fix suggestion\""
  id="$1"
  shift
  known_id "$id" || fail "No finding $id. Run next to see current IDs."
  printf '%s\tnote\t%s\t%s\n' "$id" "$(one_line 600 "$*")" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$triage"
  printf 'Fix note saved for %s.\n' "$id"
}

status() {
  need_findings
  awk -F'\t' 'FILENAME == ARGV[1] { if ($2 == "note") next; state[$1] = $2; next }
    { total++; s = ($1 in state) ? state[$1] : "untriaged"; count[s]++; sev[$2]++ }
    END {
      printf "%d findings (critical %d, high %d, medium %d, low %d, info %d).\n", total, sev["critical"], sev["high"], sev["medium"], sev["low"], sev["info"]
      printf "Triage: confirmed %d, false-positive %d, needs-review %d, untriaged %d\n", count["confirmed"], count["false-positive"], count["needs-review"], count["untriaged"]
    }' "$(triage_file)" "$findings"
}

material="$dir/report-material.md"
report_file="$dir/SECURITY-REPORT.md"
section_max_bytes=6000

scan_method() {
  if [ ! -f "$dir/scan.json" ]; then
    printf 'Scanners: unknown (no scan.json).\n'
    return
  fi
  awk '
    /^  "scanners": \{/ { inside = 1; next }
    inside && /^  \}/ { inside = 0; next }
    inside && /^    "[^"]+": \{/ { name = $0; sub(/^    "/, "", name); sub(/".*$/, "", name); order[++n] = name; next }
    inside && /^      "(status|version)": "/ {
      key = $1; gsub(/[":]/, "", key)
      value = $0; sub(/^      "[a-z]+": "/, "", value); sub(/",?$/, "", value)
      info[name, key] = value
      next
    }
    /^  "finishedAt": "/ { finished = $0; sub(/^  "finishedAt": "/, "", finished); sub(/",?$/, "", finished) }
    /^  "startedAt": "/ { started = $0; sub(/^  "startedAt": "/, "", started); sub(/",?$/, "", started) }
    END {
      for (i = 1; i <= n; i++) {
        version = info[order[i], "version"]
        printf "- %s: %s%s\n", order[i], info[order[i], "status"], version != "" ? ", version " version : ""
      }
      printf "Scan date: %s\n", finished != "" ? finished : (started != "" ? started : "unknown")
    }' "$dir/scan.json"
}

gather() {
  need_findings
  keep_out_of_git
  awk -F'\t' -v project="$(basename "$root")" '
    FILENAME == ARGV[1] { if ($2 == "note") note[$1] = $3; else { state[$1] = $2; reason[$1] = $3 }; next }
    { n++; id[n] = $1; sev[n] = $2; scanner[n] = $3; rule[n] = $4; file[n] = $5; line[n] = $6; msg[n] = $7 }
    function where(i) { return (line[i] + 0 > 0) ? file[i] ":" line[i] : file[i] }
    function item(i,   text) {
      text = "- " id[i] " | " sev[i] " | " rule[i] " | " where(i) " | " scanner[i] " | " msg[i]
      if (reason[id[i]] != "") text = text " | Review: " reason[id[i]]
      if (note[id[i]] != "") text = text " | Fix: " note[id[i]]
      return text
    }
    END {
      print "# Report material for " project
      split("confirmed|needs-review|false-positive|untriaged", kinds, "|")
      for (k = 1; k <= 4; k++) {
        print ""
        print "## " kinds[k]
        for (i = 1; i <= n; i++) {
          s = (id[i] in state) ? state[id[i]] : "untriaged"
          if (s == kinds[k]) print item(i)
        }
      }
    }' "$(triage_file)" "$findings" > "$material"
  {
    printf '\n## method\n'
    scan_method
  } >> "$material"
}

material_section() {
  awk -v want="## $1" '/^## / { on = ($0 == want); next } on && NF' "$material"
}

report() {
  sub="${1:-}"
  [ $# -eq 0 ] || shift
  case "$sub" in
    '')
      gather
      printf 'Report material gathered in .seyali/security/report-material.md.\n'
      status
      printf 'Confirmed findings, one per report section:\n'
      material_section confirmed | awk -F' [|] ' '{ printf "%s %s %s %s\n", $1, $2, $3, $4 }'
      printf 'Next: sh %s report start, then one section at a time with sh %s report add.\n' "$script" "$script"
      ;;
    finding)
      [ -f "$material" ] || gather
      [ $# -eq 1 ] || fail "Usage: sh $script report finding ID"
      found="$(material_section confirmed | awk -v id="- $1 |" 'index($0, id) == 1')"
      [ -n "$found" ] || found="$(material_section needs-review | awk -v id="- $1 |" 'index($0, id) == 1')"
      [ -n "$found" ] || fail "No confirmed or needs-review finding $1. Run: sh $script report"
      printf '%s\n' "$found"
      context_of "$1"
      ;;
    review) [ -f "$material" ] || gather; material_section needs-review | awk 'END { if (!NR) print "None." } { print }' ;;
    false-positives) [ -f "$material" ] || gather; material_section false-positive | awk 'END { if (!NR) print "None." } { print }' ;;
    untriaged) [ -f "$material" ] || gather; material_section untriaged | awk 'END { if (!NR) print "None." } { print }' ;;
    method) [ -f "$material" ] || gather; material_section method ;;
    start)
      need_findings
      keep_out_of_git
      printf '# Security report: %s\n\n' "$(basename "$root")" > "$report_file"
      printf 'Started .seyali/security/SECURITY-REPORT.md. Add each section with: sh %s report add\n' "$script"
      ;;
    add)
      [ -f "$report_file" ] || fail "Start the report first: sh $script report start"
      work="$(mktemp -d "${TMPDIR:-/tmp}/seyali-report.XXXXXX")"
      trap 'rm -rf "$work"' EXIT INT TERM
      cat > "$work/section"
      bytes="$(wc -c < "$work/section" | tr -d ' ')"
      [ "$bytes" -gt 0 ] || fail "The section is empty. Pass it on standard input."
      [ "$bytes" -le "$section_max_bytes" ] || fail "The section is $bytes bytes, over $section_max_bytes. Write a shorter section, one finding at a time."
      cat "$work/section" >> "$report_file"
      [ "$(tail -c 1 "$work/section" | wc -l | tr -d ' ')" -eq 1 ] || printf '\n' >> "$report_file"
      printf '\n' >> "$report_file"
      printf 'Added %s bytes to .seyali/security/SECURITY-REPORT.md (%s bytes now).\n' "$bytes" "$(wc -c < "$report_file" | tr -d ' ')"
      ;;
    *) fail "Usage: sh $script report [finding ID | review | false-positives | untriaged | method | start | add]" ;;
  esac
}

command="${1:-}"
[ $# -eq 0 ] || shift
case "$command" in
  scan) scan ;;
  next | show) next "${1:-3}" ;;
  triage) record_triage "$@" ;;
  note) record_note "$@" ;;
  status) status ;;
  report) report "$@" ;;
  *) fail "Usage: sh $script scan | next [N] | triage ID STATUS \"reason\" | note ID \"fix\" | status | report [finding ID | review | false-positives | untriaged | method | start | add]" ;;
esac
