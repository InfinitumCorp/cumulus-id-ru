# Cumulus://ID Russia

Cumulus://ID for Russian accounts, at **https://ru-id.cumuluscloud.app**, on the Yandex Cloud server `cumulus-id-russia` (ru-central1-a).

- A separate issuer: Russian accounts, passkeys and sessions are stored only on this server. Its sessions are scoped to `ru-id.cumuluscloud.app`, so they never mix with `id.cumuluscloud.app`.
- Runs `apps/spectre` from [InfinitumCorp/infinitum-nexus](https://github.com/InfinitumCorp/infinitum-nexus) at a pinned commit (`SHA` in `scripts/setup.sh`), on Node, behind nginx with Let's Encrypt.
- Nothing leaves Russia: no Claude, no social sign-in, no outside mail or SMS providers. `setup.sh` refuses to run if any of their keys are set.
- The OpenID Connect signing key is generated on the server (`/etc/cumulus-id/oidc-signing-key.jwk`, root-only). It is never printed, copied or committed.
- An empty signing key or backup master key file (a generation that died) is generated again, and `setup.sh` exits 1 if that fails. It makes no new master key while sealed backups exist: restore the key, or move those backups elsewhere.
- A download or install that dies halfway leaves a `<sha>.partial` marker beside the release (service or backup sealer), and the next `setup.sh` run redoes it.
- The service, backup and check units are sandboxed (no capabilities, devices or kernel access, `@system-service` syscalls only). `setup.sh` exits 1 with the last journal lines if `/` or OIDC discovery does not answer 200 locally after the restart. Before exiting it points `/opt/cumulus-id/current` back at the release that was current when the run started and restarts it, if that is a different, complete release. Only the code is rolled back, not unit files, the env file or the database, and the nginx and certificate steps are skipped. Before a different release becomes current, the run takes a sealed database backup and copies it to `/var/lib/cumulus-id/backups/predeploy-<sha>/` and flushes the copy to disk; if that fails it exits 1 and leaves the current release in place. These copies are never pruned (remove old ones by hand). After re-running it, also check that `systemctl start cumulus-id-backup` succeeds; a blocked call usually shows as `EPERM` in `journalctl -u`.
- If `nginx -t` rejects a new site config, `setup.sh` puts the previous file back and exits 1. The HTTP server redirects only to `https://ru-id.cumuluscloud.app`, whatever `Host` header the request carries. Over HTTPS, a connection for any other name, or with none (the bare IP), is refused during the TLS handshake, and a request whose `Host` names another site is closed without reaching the app.
- nginx limits POSTs per client address, because the app counts no attempts: sign-up and sign-in (request path containing `signup` or `signin`) to 1 a second with a burst of 30, MFA codes (`mfa`) to 10 a minute with a burst of 10. Over that the answer is 429 with a JSON error. Other requests, including OpenID Connect token calls, are not limited. People behind one mobile-carrier address share the allowance; if real users hit it, raise the rates in `setup.sh` (`limit_req_zone`).
- A daily timer (`cumulus-id-cert-check`, 05:30 UTC) reads the certificate nginx serves on `127.0.0.1:443`. It fails, visible in `systemctl --failed` and the journal, when the certificate has under 14 days left, is not trusted or names another host, or nothing answers. Nothing is sent off the server, so look there. `setup.sh` enables it after the HTTPS step, so a run that skips HTTPS does not.
- Data: `/var/lib/cumulus-id`, covered by the daily Yandex disk snapshots (`daily-data-servers`, 7 kept).
- Accounts, passkeys and sessions: Postgres on this server (`cumulus_id` database), reached over the local socket as the service user, so there is no database password (`CUMULUS_STORE=postgres`). The first start copies `cid.json` in and checks every row; `cid.json` stays as the rollback copy (`CUMULUS_STORE=document` in `/etc/cumulus-id/env`). A nightly `pg_dump` is sealed with inf512-v1 (512-bit key material, AES-256-XTS + HMAC-SHA-512) before it lands in `/var/lib/cumulus-id/backups` (7 kept) — see `SECURITY-ENCRYPTION.md`. Each sealed file is flushed to disk (fsync, as is the directory after the rename), read back, authenticated and compared with the dump before it replaces anything; if that fails the job exits 2 and prunes nothing, so a bad write never rotates out a good backup. Before dumping, the job also refuses (exit 2, nothing dumped or pruned) a backups dir that is a symlink, not a directory, group/world-accessible or not owned by the service user; setup.sh creates it `0700 cumulusid`. A second timer (`cumulus-id-backup-check`, 05:00 UTC) runs `status 26`: it fails, visible in `systemctl --failed` and the journal, when the newest dated backup is missing, unsealed or over 26 hours old. Nothing is sent off the server, so look there. Pre-existing plaintext dumps are sealed in place on the first run after upgrade, and the plaintext is deleted only after its sealed copy passes the same check.

Not to be confused with `ru.id.cumuluscloud.app`, which is a mirror that forwards to the US issuer.

## Scripts

- `scripts/setup.sh`: run on the server (`ssh cumulus-id-russia 'bash -s' < scripts/setup.sh`). Safe to re-run; bump `SHA` to upgrade. Also provisions the inf512-v1 master key (`/etc/cumulus-id/inf512-master-key`, root-only, generated on the server, never committed) and the sealed-backup job.
- `scripts/restore.sh`: restore a sealed backup (`sudo bash -s -- [--check] FILE` on the server). Restores into a new database and swaps it in by rename, keeping the replaced one; see "Restoring a backup" in `SECURITY-ENCRYPTION.md`.
- `scripts/check.sh`: checks the live site: home, OIDC discovery, issuer, HTTP redirect to the same site over HTTPS, HSTS (at least one year), a served certificate with at least 14 days left (needs `openssl` and a curl built with OpenSSL), and every cookie set on `/` (`Secure`, `HttpOnly`, `SameSite`, host-only or scoped to exactly this host). Cookie values are not printed.
- `scripts/inf512-backup.mjs`: seal/open/verify the encrypted database backups (`backup | open FILE [-|OUT] | verify FILE | status [MAX_HOURS]`). Needs `INF512_MASTER_KEY`; without it the nightly job fails loudly rather than writing plaintext. `verify FILE` with the key set checks the MAC end to end (exit 2 on tamper, wrong key or a renamed file; no plaintext written); without the key it only parses the header and says so.
- `test/crypto.test.mjs` + `test/harness.sh`: `node --test test/` and `bash test/harness.sh`.

## Status

- 2026-11-12: running on the server (systemd `cumulus-id`, port 3000 behind nginx). Issuer `https://ru-id.cumuluscloud.app/realms/cumulus`, signing key id `Vkewk4VI1-4iJnYD`. Sign-in: passkeys. AI: not connected.
- 2026-11-12: live at https://ru-id.cumuluscloud.app. DNS `A ru-id.cumuluscloud.app → 46.21.246.216` (DNS only, Cloudflare). Let's Encrypt certificate valid to 2027-02-10. `check.sh` passes from GitHub's network.
- The public IP is dynamic: make it static before launch, or the DNS record breaks if the server is stopped.

## Still to do

- Clients come from `packages/cid/src/id-clients.ts` in infinitum-nexus (shared with id.cumuluscloud.app). Fabric Russia's origin was missing: fixed in [InfinitumCorp/infinitum-nexus#181](https://github.com/InfinitumCorp/infinitum-nexus/pull/181). After it is merged, bump `SHA` here and re-run `setup.sh`.
- Point each Russian copy at this issuer (needs SSH to its Yandex server):
  - Fabric Russia: `issuer: "https://ru-id.cumuluscloud.app/realms/cumulus"` in `/opt/fabric/data/homeserver.yaml` (InfinitumCorp/fabric-ru `server/homeserver.cumulus-id.yaml`), restart Synapse.
  - Conjure Russia: `CID_ISSUER=https://ru-id.cumuluscloud.app` in `/etc/conjure/env`, restart.
- Existing users of those servers signed in with US Cumulus IDs; switching the issuer gives them new ids (new `sub`), so switch before launch or migrate their accounts.
