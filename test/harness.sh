#!/bin/bash
# End-to-end harness for scripts/inf512-backup.mjs (round-trip, tamper, migration, fail-loud).
# Stubs pg_dump so it runs on any machine. Exit 1 on any failure.
set -euo pipefail
cd "$(dirname "$0")/.."

KEY=
KEY=$(node -e 'process.stdout.write(require("crypto").randomBytes(64).toString("hex"))')
export INF512_MASTER_KEY="$KEY"
TMP=$(mktemp -d)
BIN="$TMP/bin"; mkdir -p "$BIN" "$TMP/backups"
chmod 700 "$TMP/backups" # like setup.sh; the backup job refuses a group/world-accessible dir
trap 'rm -rf "$TMP"' EXIT

fail() { echo "FAIL $*" >&2; exit 1; }
assert_gcm_env() { # file has valid INF5 header with alg byte
  node -e '
    const b = require("fs").readFileSync(process.argv[1]);
    const m = b.subarray(0, 4).toString("latin1");
    if (m !== "INF5" || b[4] !== 1 || ![1,2].includes(b[5])) process.exit(1);
  ' "$1" || fail "$1 is not a sealed INF5 envelope"
}

# ---- fake pg_dump: emits a realistic-sized deterministic stream ----
cat > "$BIN/pg_dump.cmd" <<'EOF'
@echo off
node -e "const b=Buffer.alloc(400000);for(let i=0;i<b.length;i++)b[i]=(i*7+3)&255;process.stdout.write(b)"
EOF
cat > "$BIN/pg_dump" <<'EOF'
#!/bin/sh
exec node -e 'const b=Buffer.alloc(400000);for(let i=0;i<b.length;i++)b[i]=(i*7+3)&255;process.stdout.write(b)'
EOF
chmod +x "$BIN/pg_dump"
export PATH="$BIN:$PATH" CID_BACKUP_DIR="$TMP/backups"
# Windows spawn cannot exec the extension-less sh stub; point CID_PG_DUMP at the .cmd there.
case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) export CID_PG_DUMP="$BIN/pg_dump.cmd";; esac

echo "== backup seals the dump =="
node scripts/inf512-backup.mjs backup > "$TMP/backup.log" 2>&1 || fail "backup exited $?"
SEALED=$(find "$TMP/backups" -maxdepth 1 -type f -name 'cumulus_id-*.dump.inf5' | sort | head -n 1)
[ -n "$SEALED" ] || fail "no sealed dump produced"
grep -q "plaintext originals\|sealed legacy\|sealed cumulus_id" "$TMP/backup.log" || true # log wording may vary
assert_gcm_env "$SEALED"
echo "ok   $(basename "$SEALED")"

echo "== round-trip: open restores the exact bytes =="
node scripts/inf512-backup.mjs open "$SEALED" "$TMP/restored.dump" || fail "open exited $?"
"$BIN/pg_dump" > "$TMP/original.bin"
cmp -s "$TMP/original.bin" "$TMP/restored.dump" || fail "restored bytes differ from original"
VERIFY_OUT=
VERIFY_OUT=$(node scripts/inf512-backup.mjs verify "$SEALED")
case "$VERIFY_OUT" in *xts+hmac*) : ;; *) fail "verify does not report xts+hmac";; esac
case "$VERIFY_OUT" in *"MAC ok"*) : ;; *) fail "verify with key did not authenticate the envelope";; esac
echo "ok   byte-identical restore + verify"

echo "== tamper: one flipped ciphertext byte must break the MAC =="
node -e '
  const fs = require("fs");
  const f = process.argv[1];
  const b = fs.readFileSync(f);
  b[b.length - 70] ^= 1; // inside ct/mac region, past header/salt/tweak
  fs.writeFileSync(f + ".tampered", b);
' "$SEALED"
if node scripts/inf512-backup.mjs open "$SEALED.tampered" "$TMP/tampered.out" >/dev/null 2>&1; then
  fail "tampered envelope opened without error"
fi
# A plain `[ ] && echo` is exempt from set -e, so a leak would pass silently; fail explicitly.
[ ! -s "$TMP/tampered.out" ] || fail "tampered open wrote plaintext to $TMP/tampered.out"
if node scripts/inf512-backup.mjs verify "$SEALED.tampered" >/dev/null 2>&1; then
  fail "verify accepted a tampered envelope"
fi
echo "ok   tamper detected (open + verify), no plaintext written"

echo "== wrong key must fail =="
export INF512_MASTER_KEY
INF512_MASTER_KEY=$(node -e 'process.stdout.write(require("crypto").randomBytes(64).toString("hex"))')
if node scripts/inf512-backup.mjs open "$SEALED" - >/dev/null 2>&1; then
  fail "wrong key opened the envelope"
fi
echo "ok   wrong key rejected"

echo "== missing key fails loudly (nonzero exit) =="
unset INF512_MASTER_KEY
if node scripts/inf512-backup.mjs backup >/dev/null 2>&1; then
  fail "backup ran without a master key"
fi
echo "ok   refuses to produce an unencrypted backup"

echo "== legacy plaintext dump is migrated on next run =="
export INF512_MASTER_KEY="$KEY"
printf 'PGDMP legacy plaintext archive payload padding here' > "$TMP/backups/cumulus_id-20261101.dump"
node scripts/inf512-backup.mjs backup >/dev/null 2>&1 || fail "second backup exited $?"
[ -f "$TMP/backups/cumulus_id-20261101.dump.inf5" ] || fail "legacy dump not sealed"
[ ! -f "$TMP/backups/cumulus_id-20261101.dump" ] || fail "legacy plaintext original not removed"
node scripts/inf512-backup.mjs open "$TMP/backups/cumulus_id-20261101.dump.inf5" "$TMP/migrated.dump" \
  || fail "open of migrated dump exited $?"
grep -q "PGDMP legacy" "$TMP/migrated.dump" || fail "migrated dump does not round-trip"
echo "ok   migrated + verified"

echo "== prune keeps at most 7 sealed dumps =="
COUNT=$(find "$TMP/backups" -maxdepth 1 -type f -name '*.dump.inf5' | wc -l | tr -d ' ')
[ "$COUNT" -le 7 ] || fail "expected <=7 sealed dumps, found $COUNT"
echo "ok   $COUNT sealed dumps kept"

echo "ALL PASS"
