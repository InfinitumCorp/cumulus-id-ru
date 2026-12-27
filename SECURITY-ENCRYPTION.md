# Security: inf512-v1 encryption in Cumulus://ID Russia

**There is no "AES-512".** inf512-v1 here means *512-bit key material*: a 512-bit master key,
AES-256-XTS (which consumes the 512-bit key as two 256-bit halves) with an HMAC-SHA-512 layer,
HKDF-SHA-512 subkeys, SHA-512/HMAC-SHA-512. Reference: `third_party/inf512-v1/` (vendored
unmodified from [InfinitumCorp/infinitum-crypto](https://github.com/InfinitumCorp/infinitum-crypto),
pin and rationale in `third_party/UPSTREAM.md`). The envelope bytes are frozen:
`INF5|1|alg|kdf|flags|salt|nonce-or-tweak|ct|tag-or-mac`.

## What is covered, and where

This repo provisions **Cumulus://ID Russia** (`ru-id.cumuluscloud.app`, a separate issuer). Its
at-rest exposure is concentrated in one artifact, and that is what is encrypted:

| Data | Where | Protection |
|---|---|---|
| Nightly `pg_dump -Fc` archives | `/var/lib/cumulus-id/backups/cumulus_id-YYYYMMDD.dump.inf5` | **Sealed**: inf512-v1 XTS+HMAC envelope (alg 2), written by `scripts/inf512-backup.mjs` from the `cumulus-id-backup.service` unit. Retention unchanged (7 newest). |
| Pre-existing plaintext dumps (older servers wrote `.dump`) | same directory | **Migrated on first run**: sealed next to themselves as `.dump.inf5`, plaintext original removed. Idempotent — already-sealed files are left alone. |
| Daily Yandex disk snapshots of `/var/lib/cumulus-id` | off-server | Carry only sealed **backups**; no plaintext *database backups* leave the box unencrypted any more. Note the limit below: `cid.json` in that directory is still plaintext. |

The accounts/passkeys/sessions tables inside Postgres itself are **not** column-encrypted by this
repo. They live on the same host, on a socket-restricted local Postgres listening only on
localhost, behind 0700 data-dir permissions — the dump that leaves the box in snapshots was the
unencrypted copy, so the sealer targets exactly that.

Also note: `cid.json`, the plaintext rollback copy of all accounts/passkeys/sessions that the
first start imports into Postgres (`CUMULUS_STORE=document` reads it back), deliberately stays
in `/var/lib/cumulus-id` unsealed — it is live working data of the running app (the app writes
it, the store check re-reads it every start), not a backup artifact this repo's job produces,
so sealing it would require changes inside the pinned nexus app code. Snapshots therefore do
carry one plaintext copy of the account data. Practical mitigation: it sits next to the sealed
dumps under the same 0700 data dir, and the nightly sealed dumps are the retention copies.
Sealing or removing it is future work against the upstream app, tracked as an explicit gap.

## Master key

- One key per server: 64 random bytes (`randomMaster()` equivalent), generated **on the server**
  by `setup.sh` with Node's CSPRNG, stored hex at `/etc/cumulus-id/inf512-master-key`,
  mode `0600 root:root`. Same handling as the existing OIDC signing key.
- Never committed, never printed, never copied off the server.
- `setup.sh` generates it only when the file is missing or empty, and moves it into place only once all
  128 characters are written. If it is missing or empty while sealed backups exist, `setup.sh` stops:
  restore the key from a disk snapshot, or move those backups elsewhere.
- At dump time the backup unit's `ExecStartPre` copies it to `/run/inf512-master-key`
  (`0400 cumulusid`) and the job reads it via `INF512_MASTER_KEY`; it does not sit in the env
  file or any unit file.
- Without a valid key the backup tool **fails loudly** (exit 2, nothing written). This is a
  deliberate exception to the usual "fall back to plaintext" rule: a silent plaintext fallback
  would quietly undo the protection of exactly the artifact that leaves the server. It matches
  this product's posture — the setup already refuses to run with outside-provider keys set.
- Rotating: generate a new file, `systemctl restart cumulus-id-backup.timer` (or wait for the
  nightly run); new dumps use the new key. Old dumps stay readable under their key until they age
  out, and restoring one needs the key that sealed it — keep the old value somewhere safe during
  the overlap window or re-seal old dumps after rotating.

## Crypto details (from the frozen reference)

- Subkey: HKDF-SHA-512 over the 64-byte master, salt = 32 random bytes per envelope,
  info = `inf512-v1|cumulus-id-ru|db-backup|<backup-id>` where `<backup-id>` is the dump name
  (`cumulus_id-YYYYMMDD`). Renaming a sealed file breaks its info binding — that is intended
  tamper evidence, not an accident.
- XTS: AES-256-XTS with the first 64 OKM bytes (halves must differ; IEEE 1619 tweak, sector 0).
- Authentication: HMAC-SHA-512 over header ‖ salt ‖ tweak ‖ ciphertext ‖ info with the second 64
  OKM bytes, verified in constant time **before** decryption. Flip one ciphertext byte anywhere
  and open fails.
- XTS requires plaintext ≥ 16 bytes; the tool refuses to seal anything smaller.

## Checking that backups are still being made

`cumulus-id-backup-check.timer` runs `inf512-backup.mjs status 26` daily at 05:00 UTC, as
`cumulusid`, without the master key or network access. It fails when the newest dated backup is
missing, is not an INF5 envelope, or is over 26 hours old. It reads the header only; the MAC is
checked when the backup is written, and by `verify` with the key. No alert leaves the server:

```sh
systemctl --failed
journalctl -u cumulus-id-backup-check -u cumulus-id-backup -n 50
```

## Restoring a backup

Use `scripts/restore.sh` (run from your machine; `FILE` is the full path on the server). The dump is
streamed into `pg_restore`, so no plaintext copy is written to disk, and the key travels on stdin,
not on a command line.

```sh
F=/var/lib/cumulus-id/backups/cumulus_id-20261206.dump.inf5
ssh cumulus-id-russia "sudo bash -s -- --check $F" < scripts/restore.sh   # try it, change nothing
ssh cumulus-id-russia "sudo bash -s -- $F" < scripts/restore.sh           # make it the live database
```

It restores into a new database in one transaction, checks that the accounts table is there, then
stops `cumulus-id`, renames the live database to `cumulus_id_before_restore_<UTC time>` and the new
one to `cumulus_id`, starts the service and checks that it answers. If the backup cannot be opened
or restored, the live database and the service are not touched. Everything newer than the backup is
only in the kept database. It holds account data and no nightly backup covers it; remove it with
`sudo -u postgres dropdb <name>` once you no longer need it.

Do not restore with `pg_restore --clean` into the live database: after a later release has added
tables that reference older ones, it cannot drop the old tables, carries on past the errors and
leaves the data unrestored or mixed.

Before a deploy switches releases, `setup.sh` copies a fresh backup to
`backups/predeploy-<sha>/`. Restore it the same way (set `F` to that file; keep the
file name, it is bound into the envelope). The nightly prune does not touch these copies, so they
keep account data, including accounts deleted since, until you remove them by hand.

`open FILE OUT` writes `OUT` with mode 0600; delete it as soon as you are done with it.
`INF512_SRC_SHA` in `scripts/setup.sh` pins the commit the server downloads the sealer from;
`test/sealer-pin.test.mjs` fails if the sealer at that commit differs from the working tree, so
move the pin (to a commit already on `main`) whenever `scripts/inf512-backup.mjs` or
`third_party/inf512-v1` changes.

## Tests

`node --test test/*.test.mjs tools/inf512/*.test.mjs` checks the frozen KAT vectors
(`third_party/inf512-v1/vectors/inf512-v1.json`): known answers for SHA-512, HMAC-SHA-512,
HKDF-SHA-512, GCM (Node + WebCrypto byte-parity), XTS raw blocks, IEEE 1619 vector 10, Argon2id;
round-trip through the real repo call path; tamper/wrong-key/wrong-info rejection; loud failure on
missing/garbage master keys; verify-before-rename; backups dir safety; backup freshness; migration
idempotence; retention pruning. It also checks the systemd units in `setup.sh`, the sealer pin and
`check.sh`, and runs `restore.sh` against a throwaway PostgreSQL (skipped where the server binaries
are not installed). `bash test/harness.sh` is an end-to-end run of the actual CLI (stubbed `pg_dump`):
seal → restore byte-identical → tamper → wrong key → missing key → legacy migration → prune.

## Honest scope: what is deliberately NOT covered

- **Transport**: TLS terminates at nginx (Let's Encrypt, TLS 1.2/1.3); traffic between nginx and
  the app is plain HTTP on localhost. Not changed by this work.
- **Inside the running Postgres**: tables are not column-encrypted; anyone with local root or
  postgres access reads them directly. Encryption at rest for the live cluster is a disk/volume
  concern (Yandex disk), not addressed here.
- **`cid.json`** (plaintext rollback copy of all accounts/passkeys/sessions in
  `/var/lib/cumulus-id`, so it also rides the daily disk snapshots): left unsealed — see the
  note in "What is covered, and where". Sealing it means changing the pinned nexus app's
  store layer (infinitum-nexus), which is its own repo's work.
- **The OIDC signing key** (`/etc/cumulus-id/oidc-signing-key.jwk`): already secret-managed
  (root-only, generated on-server, copied to `/run` per start). Sealing it adds a second key
  dependency without reducing exposure; left as is.
- **Searchable fields / login identifiers**: account emails and other lookup keys remain
  queryable in the store; no deterministic encryption was added.
- **Rollback attacks**: per-envelope MACs do not stop an attacker swapping a whole valid envelope
  for an older one. Snapshot retention is the practical bound here.
- **Keys in a compromised process**, metadata (dump sizes, timing), and third-party internals
  (nginx, Postgres, the pinned nexus app code) are out of scope.

Not FIPS validated. Random GCM nonces would cap at ~2³² messages per subkey, but this repo uses
XTS+HMAC envelopes with a fresh random salt per dump, giving each its own HKDF subkey.
