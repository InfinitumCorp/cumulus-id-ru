# Encryption: inf512-v1

512-bit key material: AES-256-XTS (512-bit key) + SHA-512 / HKDF-SHA-512 / HMAC-SHA-512. There is no "AES-512"; the cipher is AES-256. Implementation: `tools/inf512` (Node built-in `crypto` only, no hand-rolled primitives).

## What is covered in this repo
| Data | Protection |
|---|---|
| Nightly `pg_dump` of the `cumulus_id` database | AES-256-XTS (4096-byte sectors, tweak = sector number) + HMAC-SHA-512 over the whole file, verified before any decryption. Files: `cumulus_id-YYYYMMDD.dump.inf5`. Existing plaintext dumps are sealed, verified, then removed (`migrate`). |
| OIDC signing key at rest (`/etc/cumulus-id/oidc-signing-key.jwk.inf5`) | AES-256-GCM record, random 96-bit nonce, AAD = `inf512-v1\|cumulus-id-ru\|oidc-key\|signing`. Decrypted only into `/run` (tmpfs) at service start. |
| Browser/API traffic | TLS 1.2/1.3 at nginx (unchanged). inf512 is not a network protocol here. |

## Keys
- Master key: 64 random bytes, `/etc/cumulus-id/inf512-master.key` (root, mode 0400), generated on the server by `cli.mjs genkey` (never overwrites, never printed, never committed). The backup unit receives it via systemd `LoadCredential`.
- Subkeys: HKDF-SHA-512, per-file random 32-byte salt, info = `inf512-v1|<product>|<purpose>|<id>`; XTS key (64 bytes, halves must differ) and HMAC key (64 bytes) are separate outputs.
- Envelope: `INF5` | version | mode | kdf | mac | salt | (sector size / nonce) | ciphertext | (length, HMAC / GCM tag).

## What is NOT covered (honest limits)
- The master key sits on the same VM (and its disk snapshots) as the data. Sealed dumps protect copies that leave the box without the key (exports, partial leaks, a copied `backups/` dir); they do not protect against root on the running server or a full-disk snapshot that includes `/etc`. Move the key to Yandex KMS / an HSM before relying on it against that threat.
- `cid.json` (rollback copy), accounts/passkeys/sessions in Postgres and the live data dir are written by the Spectre app in `InfinitumCorp/infinitum-nexus`, not by this repo; they are NOT inf512-encrypted. That needs a change in infinitum-nexus (or disk-level encryption of the Yandex volume).
- XTS gives confidentiality only; integrity comes from the HMAC layer. `open` reads the whole file into memory (dumps are small).
- Passwords: this product uses passkeys, so Argon2id is not used here.

## Tests
`node --test tools/inf512/inf512.test.mjs`: IEEE 1619 AES-256-XTS known answer, SHA-512/HMAC KATs, HKDF check, round trips at sector edges, bit-flip tamper, wrong key/label, equal XTS halves rejected, salt/nonce/tweak uniqueness, CLI + plaintext migration.
