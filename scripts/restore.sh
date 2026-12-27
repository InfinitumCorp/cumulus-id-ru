#!/bin/bash
# Restore a sealed Cumulus://ID (Russia) backup, from your machine:
#   ssh cumulus-id-russia 'sudo bash -s -- --check FILE' < scripts/restore.sh   # try it, change nothing
#   ssh cumulus-id-russia 'sudo bash -s -- FILE' < scripts/restore.sh           # make it the live database
# FILE is the full path on the server of a .dump.inf5 backup.
#
# The backup is restored into a new, empty database first, in one transaction. Only if that succeeds
# is the service stopped and the databases swapped by rename. So nothing newer than the backup (such
# as tables added by a later release) gets in the way, a bad backup never touches the live database,
# and the replaced database is kept. No plaintext copy is written to disk.
set -euo pipefail

# The defaults are what setup.sh installs; sudo drops these variables, the tests set them.
MASTER_KEY=${MASTER_KEY:-/etc/cumulus-id/inf512-master-key}
SEALER=${SEALER:-/opt/cumulus-id/inf512/current/scripts/inf512-backup.mjs}
NODE=${NODE:-/usr/local/bin/node}
HEALTH_TRIES=${HEALTH_TRIES:-60}
PORT=3000
SCRATCH=   # database this run created and has not swapped in
STOPPED=   # set while the service is stopped by this run

log() { echo "[cumulus-id] $*"; }
fail() { echo "[cumulus-id] FAILED: $*" >&2; exit 1; }
admin_sql() { sudo -u postgres psql -qtAX -v ON_ERROR_STOP=1 -d postgres -c "$1"; }

# shellcheck disable=SC2317,SC2329 # runs from the EXIT trap
cleanup() {
  if [ -n "$STOPPED" ]; then sudo systemctl start cumulus-id || true; fi
  if [ -n "$SCRATCH" ]; then admin_sql "DROP DATABASE IF EXISTS $SCRATCH" || true; fi
}

http_code() { curl -s -o /dev/null --max-time 5 -w '%{http_code}' "http://127.0.0.1:$PORT$1" || true; }
healthy() {
  for _ in $(seq 1 "$HEALTH_TRIES"); do [ "$(http_code /)" = 200 ] && break; sleep 1; done
  [ "$(http_code /)" = 200 ] && [ "$(http_code /.well-known/openid-configuration)" = 200 ]
}

main() {
  local check='' file stamp new kept accounts
  if [ "${1:-}" = --check ]; then check=1; shift; fi
  if [ $# -ne 1 ] || [[ $1 != /*.inf5 ]]; then
    echo "usage: restore.sh [--check] /full/path/to/backup.dump.inf5" >&2
    exit 2
  fi
  file=$1
  cd /
  sudo -u cumulusid test -f "$file" || fail "no such backup: $file"

  stamp=$(date -u +%Y%m%d%H%M%S)
  new=cumulus_id_restore_$stamp
  kept=cumulus_id_before_restore_$stamp
  trap cleanup EXIT
  admin_sql "CREATE DATABASE $new OWNER cumulusid"
  SCRATCH=$new
  # The key travels on stdin, not on a command line.
  sudo cat "$MASTER_KEY" \
    | sudo -u cumulusid sh -c 'INF512_MASTER_KEY=$(cat) exec "$1" "$2" open "$3" -' sh "$NODE" "$SEALER" "$file" \
    | { sudo -u cumulusid pg_restore -d "$new" --single-transaction && cat >/dev/null; } \
    || fail "the backup did not restore; the live database was not touched"
  accounts=$(sudo -u cumulusid psql -qtAX -v ON_ERROR_STOP=1 -d "$new" -c 'SELECT count(*) FROM cid_accounts') \
    || fail "the restored backup has no accounts table; the live database was not touched"
  log "the backup restores: $accounts accounts"
  if [ -n "$check" ]; then
    log "check only: the live database was not touched"
    return 0
  fi

  STOPPED=1
  sudo systemctl stop cumulus-id
  # One command string is one transaction: both renames happen, or neither.
  admin_sql "ALTER DATABASE cumulus_id RENAME TO $kept; ALTER DATABASE $new RENAME TO cumulus_id" \
    || fail "could not swap the databases (is something else connected to cumulus_id?); the live database was not changed"
  SCRATCH=
  log "restored. The replaced database is kept as $kept."
  log "it holds account data: once you no longer need it, sudo -u postgres dropdb $kept"
  sudo systemctl start cumulus-id || true
  STOPPED=
  if ! healthy; then
    echo "[cumulus-id] FAILED: the backup is in place, but cumulus-id does not answer. See: journalctl -u cumulus-id" >&2
    echo "[cumulus-id] to go back to the replaced database:" >&2
    echo "  sudo systemctl stop cumulus-id" >&2
    echo "  sudo -u postgres psql -d postgres -c 'ALTER DATABASE cumulus_id RENAME TO $new; ALTER DATABASE $kept RENAME TO cumulus_id'" >&2
    echo "  sudo systemctl start cumulus-id" >&2
    exit 1
  fi
  log "cumulus-id answers"
}

# Read the whole script before running it, and keep commands off stdin: with `bash -s` it is the script.
main "$@" </dev/null; exit
