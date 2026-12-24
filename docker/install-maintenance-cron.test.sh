#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMP_BASE="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
TEST_DIR="$(mktemp -d "$TEMP_BASE/studio-maintenance-cron.XXXXXX")"
cleanup() {
  [[ "$TEST_DIR" == "$TEMP_BASE"/studio-maintenance-cron.* ]] && rm -rf -- "$TEST_DIR"
}
trap cleanup EXIT

INSTALL_DIR="$TEST_DIR/Studio's checkout"
INSTALLER="$INSTALL_DIR/install-maintenance-cron.sh"
mkdir -p "$TEST_DIR/bin" "$INSTALL_DIR"
cp "$SCRIPT_DIR/install-maintenance-cron.sh" "$INSTALLER"
export MOCK_CRON="$TEST_DIR/crontab" MOCK_DOCKER="$TEST_DIR/docker-args"
export PATH="$TEST_DIR/bin:$PATH"

cat > "$TEST_DIR/bin/crontab" <<'MOCK'
#!/usr/bin/env bash
case "$1" in
  -l)
    [[ "${MOCK_LIST_FAILURE:-0}" == 0 ]] || { echo 'crontab: permission denied' >&2; exit 1; }
    [[ -f "$MOCK_CRON" ]] || { echo 'no crontab for test-user' >&2; exit 1; }
    cat "$MOCK_CRON"
    ;;
  -) cat > "$MOCK_CRON.new" && mv -- "$MOCK_CRON.new" "$MOCK_CRON" ;;
  *) exit 2 ;;
esac
MOCK
cat > "$TEST_DIR/bin/docker" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$MOCK_DOCKER"
MOCK
chmod +x "$TEST_DIR/bin/crontab" "$TEST_DIR/bin/docker"

passed=0
pass() {
  passed=$((passed + 1))
  printf 'PASS: %s\n' "$1"
}
fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

LOG_DIR="$TEST_DIR/logs' ; touch SENTINEL ; #"
cd "$TEST_DIR"

bash "$INSTALLER" "$LOG_DIR" > result
[[ "$(wc -l < "$MOCK_CRON")" -eq 1 ]] || fail 'default install must schedule one job'
if grep -q 'retention-run' "$MOCK_CRON"; then fail 'deletion scheduled without opt-in'; fi
pass 'default install never schedules a deletion'

unrelated='15 4 * * * /usr/bin/true'
printf '%s\n' "$unrelated" >> "$MOCK_CRON"
bash "$INSTALLER" "$LOG_DIR" --with-retention > result
bash "$INSTALLER" "$LOG_DIR" --with-retention > result
[[ "$(grep -c '# studio-os-maintenance: ' "$MOCK_CRON")" -eq 2 ]] || fail 'duplicate managed jobs'
grep -qxF "$unrelated" "$MOCK_CRON" || fail 'unrelated entry lost'
pass 'reinstallation is idempotent and preserves unrelated entries'

while IFS= read -r line; do
  /bin/sh -c "${line#* \* \* \* }"
done < <(grep '# studio-os-maintenance: ' "$MOCK_CRON")
compose="compose -f $INSTALL_DIR/docker-compose.yml exec -T api studio-admin"
[[ "$(cat "$MOCK_DOCKER")" == "$compose studios downgrade-overdue"$'\n'"$compose retention-run" ]] ||
  fail 'scheduled commands differ'
[[ ! -e SENTINEL ]] || fail 'path contents executed as shell code'
[[ -s "$LOG_DIR/maintenance.log" ]] || fail 'output was not logged'
pass 'scheduled commands run with quoted paths, downgrade first'

bash "$INSTALLER" "$LOG_DIR" > result
if grep -q 'retention-run' "$MOCK_CRON"; then fail 'retention job was not removed'; fi
grep -qxF "$unrelated" "$MOCK_CRON" || fail 'unrelated entry lost'
pass 'reinstallation without the flag disables retention'

cp "$MOCK_CRON" before
for args in '' '--with-retention' 'x --typo' 'x --with-retention extra' 'a%b'; do
  # shellcheck disable=SC2086
  if bash "$INSTALLER" $args > result 2>&1; then
    fail "accepted invalid arguments: $args"
  fi
  cmp -s "$MOCK_CRON" before || fail "crontab changed: $args"
done
pass 'invalid arguments leave the crontab intact'

cp "$MOCK_CRON" before
if MOCK_LIST_FAILURE=1 bash "$INSTALLER" "$LOG_DIR" > result 2>&1; then
  fail 'crontab read error was ignored'
fi
cmp -s "$MOCK_CRON" before || fail 'read error replaced crontab'
pass 'read error leaves crontab intact'

printf 'PASS: %s maintenance cron scenarios\n' "$passed"
