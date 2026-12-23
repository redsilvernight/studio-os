#!/usr/bin/env bash
# Install the cron jobs of the plan lifecycle. Nothing runs until an operator
# runs this script on the host: merging or deploying does not activate it.
#
# Usage: ./install-maintenance-cron.sh <log_dir> [--with-retention]
#   always          studios downgrade-overdue  daily 03:15 (deletes no data)
#   --with-retention  retention-run            daily 03:30 (IRREVERSIBLE deletion)
# Re-running without --with-retention removes the retention job.
set -euo pipefail
export MSYS_NO_PATHCONV=1

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.yml"
fail() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

[[ $# -eq 1 || ($# -eq 2 && "$2" == --with-retention) ]] ||
  fail 'usage: install-maintenance-cron.sh <log_dir> [--with-retention]'
LOG_DIR="$1"
[[ "$LOG_DIR" != -* ]] || fail 'log_dir cannot start with -'

validate_path() {
  [[ -n "$1" && "$1" != *$'\n'* && "$1" != *$'\r'* && "$1" != *%* ]] ||
    fail 'cron paths must be nonempty and cannot contain %, CR or LF'
}

shell_quote() {
  local value="$1"
  value="${value//\'/\'\\\'\'}"
  printf "'%s'" "$value"
}

validate_path "$LOG_DIR"
validate_path "$COMPOSE_FILE"

if ! CURRENT_CRONTAB="$(LC_ALL=C crontab -l 2>&1)"; then
  [[ "$CURRENT_CRONTAB" == 'no crontab for '* ]] || fail "cannot read crontab: $CURRENT_CRONTAB"
  CURRENT_CRONTAB=''
fi

mkdir -p -- "$LOG_DIR"
LOG_DIR="$(cd -- "$LOG_DIR" && pwd -P)"
validate_path "$LOG_DIR"
LOG="$(shell_quote "$LOG_DIR/maintenance.log")"
MARKER="# studio-os-maintenance: $COMPOSE_FILE"

cron_line() {
  local schedule="$1" command="$2"
  printf '%s { date -u -Is; docker compose -f %s exec -T api studio-admin %s; } >> %s 2>&1 %s\n' \
    "$schedule" "$(shell_quote "$COMPOSE_FILE")" "$command" "$LOG" "$MARKER"
}

LINES="$(cron_line '15 3 * * *' 'studios downgrade-overdue')"
if [[ $# -eq 2 ]]; then
  LINES+=$'\n'"$(cron_line '30 3 * * *' 'retention-run')"
fi

write_crontab() {
  local line
  if [[ -n "$CURRENT_CRONTAB" ]]; then
    while IFS= read -r line; do
      [[ "$line" != *" $MARKER" ]] || continue
      printf '%s\n' "$line"
    done <<< "$CURRENT_CRONTAB"
  fi
  printf '%s\n' "$LINES"
}

write_crontab | crontab -

printf 'installed cron maintenance:\n%s\n' "$LINES"
