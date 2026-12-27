#!/bin/bash
# Cumulus://ID Russia on Yandex (cumulus-id-russia, Ubuntu 24.04).
# A separate issuer for Russian accounts: https://ru-id.cumuluscloud.app. Its accounts, passkeys and
# sessions live only on this server. No Claude, no social sign-in, no outside mail or SMS providers.
# Re-runnable; run again to upgrade (bump SHA).
set -euo pipefail
# This script arrives on stdin (`ssh ... 'bash -s' < scripts/setup.sh`). Everything below is one block,
# closed on the last line: bash reads all of it before running any of it, so a command that reads
# stdin cannot swallow the steps after it (the run would end early and still exit 0), and a copy cut
# off on the way does not run at all.
{
# infinitum-nexus commit to run (apps/spectre, the code behind id.cumuluscloud.app).
SHA=2d96081798f33277ac7df1e3ca88f32a57b8c1d7
HOST=ru-id.cumuluscloud.app
MYIP=${MYIP:-46.21.246.216}
# Keep on the newest Node 24 security release ("security": true in https://nodejs.org/dist/index.json).
NODE_VERSION=v24.24.0
PNPM_VERSION=10.28.0
PORT=3000
log() { echo "[cumulus-id] $*"; }
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

sudo DEBIAN_FRONTEND=noninteractive apt-get -qq update >/dev/null
sudo DEBIAN_FRONTEND=noninteractive apt-get -qq install -y nginx certbot xz-utils postgresql >/dev/null

# Node (official build, checksum-verified)
# The marker stays until the unpack has finished, so one that died halfway (node new, npm missing) is redone.
NODE_PARTIAL=/usr/local/lib/cumulus-id-node.partial
if sudo test -f "$NODE_PARTIAL" || [ "$(/usr/local/bin/node -v 2>/dev/null || true)" != "$NODE_VERSION" ]; then
  f="node-$NODE_VERSION-linux-x64.tar.xz"
  curl -fsSL -o "$TMP/$f" "https://nodejs.org/dist/$NODE_VERSION/$f"
  curl -fsSL -o "$TMP/SHASUMS256.txt" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
  (cd "$TMP" && grep " $f\$" SHASUMS256.txt | sha256sum -c - >/dev/null)
  # tar only adds and replaces, so the parts Node bundles are removed first: files left over from the
  # older version would mix into the new npm, which installs the release below.
  sudo touch "$NODE_PARTIAL"
  sudo rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/include/node
  sudo tar -xJf "$TMP/$f" -C /usr/local --strip-components=1 --no-same-owner
  sudo rm -f "$NODE_PARTIAL"
fi
log "node $(/usr/local/bin/node -v)"

id cumulusid >/dev/null 2>&1 || sudo useradd --system --home-dir /var/lib/cumulus-id --shell /usr/sbin/nologin cumulusid
sudo install -d -o cumulusid -g cumulusid -m 0700 /var/lib/cumulus-id
sudo install -d -m 0755 /opt/cumulus-id/releases /var/www/acme
sudo install -d -m 0700 /etc/cumulus-id

# Postgres on this server for Cumulus://ID's accounts, passkeys and sessions (CUMULUS_STORE=postgres).
# The service connects over the local Unix socket as its own OS user (peer authentication, Ubuntu's
# default for local connections), so there is no database password anywhere. Ubuntu's postgresql
# listens only on localhost; nothing new is reachable from outside.
sudo systemctl enable --now postgresql >/dev/null 2>&1
sudo -u postgres psql -qtAc "SELECT 1 FROM pg_roles WHERE rolname = 'cumulusid'" | grep -q 1 \
  || sudo -u postgres psql -qc "CREATE ROLE cumulusid LOGIN"
sudo -u postgres psql -qtAc "SELECT 1 FROM pg_database WHERE datname = 'cumulus_id'" | grep -q 1 \
  || sudo -u postgres psql -qc "CREATE DATABASE cumulus_id OWNER cumulusid"
log "postgres $(sudo -u postgres psql -qtAc 'SHOW server_version')"

# Code: InfinitumCorp/infinitum-nexus at a pinned commit, only what apps/spectre needs
REL=/opt/cumulus-id/releases/$SHA
# $REL.partial stays until the download and install have both finished, so a run that died halfway
# is redone instead of being taken for a complete release because main.ts is already there.
if sudo test -f "$REL.partial" || ! sudo test -f "$REL/apps/spectre/src/server/main.ts"; then
  sudo touch "$REL.partial"
  sudo rm -rf "$REL"; sudo mkdir -p "$REL"
  curl -fsSL "https://codeload.github.com/InfinitumCorp/infinitum-nexus/tar.gz/$SHA" | sudo tar -xz --strip-components=1 -C "$REL" --no-same-owner
  (cd "$REL" && sudo env "PATH=/usr/local/bin:$PATH" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    npx -y "pnpm@$PNPM_VERSION" install --filter "@infinitum/spectre..." --frozen-lockfile --reporter=silent)
  sudo chown -R root:root "$REL"; sudo chmod -R a+rX "$REL"
  sudo rm -f "$REL.partial"
fi
log "code $SHA"

# No analytics on the Russia server: a release whose code loads or contacts Amplitude (hosted in the
# US) is refused. Checked on every run, before anything from the release is used or switched in.
# (infinitum-nexus main had it on the sign-in pages in December 2026.) node_modules is not searched.
ANALYTICS='@amplitude/|amplitude\.com|amplitude[.-](vendor|boot|min)|initInfinitumAmplitude'
SCAN=("$REL/apps/spectre")
if sudo test -d "$REL/packages"; then SCAN+=("$REL/packages"); fi
found=0
hits=$(sudo grep -rliE --exclude-dir=node_modules "$ANALYTICS" "${SCAN[@]}") || found=$?
# grep: 0 = matched, 1 = no match, anything else = the search itself failed.
if [ "$found" != 1 ]; then
  echo "[cumulus-id] FAILED: $SHA was not switched in: it ships Amplitude analytics, or could not be checked for it. Nothing may leave Russia." >&2
  printf '%s\n' "$hits" >&2
  exit 1
fi

# OpenID Connect signing key: generated here once, root-only, never printed or copied off the server.
# An empty file holds no key (a generation that died), so it is made again instead of kept.
if ! sudo test -s /etc/cumulus-id/oidc-signing-key.jwk; then
  sudo rm -f /etc/cumulus-id/oidc-signing-key.jwk
  sudo /usr/local/bin/node "$REL/apps/spectre/scripts/generate-oidc-key.mjs" /etc/cumulus-id/oidc-signing-key.jwk | grep -v '^  npx' || true
  sudo test -s /etc/cumulus-id/oidc-signing-key.jwk \
    || { echo "[cumulus-id] FAILED: the OpenID Connect signing key was not generated" >&2; exit 1; }
fi
sudo chmod 600 /etc/cumulus-id/oidc-signing-key.jwk

# Settings (no secrets here). The cookie stays on this host so it never mixes with id.cumuluscloud.app.
sudo tee /etc/cumulus-id/env >/dev/null <<EOF
# Cumulus://ID Russia. No social sign-in, mail or SMS providers: nothing leaves Russia.
NODE_ENV=production
PORT=$PORT
SPECTRE_ORIGIN=https://$HOST
CUMULUS_ID_HOST=$HOST
CUMULUS_COOKIE_DOMAIN=$HOST
SPECTRE_DATA_DIR=/var/lib/cumulus-id
USE_METATRON=1
# Cumulus://ID in Postgres on this server (peer authentication over the socket: no password).
# The first start copies cid.json in and checks every row; cid.json is then kept as the rollback
# copy (set CUMULUS_STORE=document to go back).
CUMULUS_STORE=postgres
CID_DATABASE_URL=postgresql:///cumulus_id?host=/var/run/postgresql&user=cumulusid
EOF
sudo chmod 600 /etc/cumulus-id/env

# Guards: no Claude, and no keys for services outside Russia.
for bad in ANTHROPIC_API_KEY OMNIROUTE_API_KEY RESEND_API_KEY TWILIO_AUTH_TOKEN GOOGLE_CLIENT_SECRET GITHUB_CLIENT_SECRET MICROSOFT_CLIENT_SECRET COGNITO_CLIENT_SECRET; do
  if sudo grep -q "^$bad=" /etc/cumulus-id/env; then
    echo "[cumulus-id] $bad must not be set on the Russia server" >&2; exit 1
  fi
done

# inf512-v1 master key for the sealed database backups: 64 random bytes, hex.
# Generated here once, root-only, never printed or copied off the server (same
# handling as the OIDC signing key). The service itself does not need it; only
# the backup job does, via /run at dump time.
# It is written beside its final name and moved there only when complete, so a failed run never
# leaves an empty or short key behind for later runs to keep.
MASTER_KEY=/etc/cumulus-id/inf512-master-key
if ! sudo test -s "$MASTER_KEY"; then
  # A new key cannot open old backups, and seven nights of new ones would rotate those out.
  if [ -n "$(sudo find /var/lib/cumulus-id/backups -name '*.inf5' -print -quit 2>/dev/null)" ]; then
    echo "[cumulus-id] FAILED: $MASTER_KEY is missing or empty, but sealed backups exist. Restore the key (disk snapshot), or move those backups elsewhere, then run again." >&2
    exit 1
  fi
  sudo sh -c "umask 077; rm -f $MASTER_KEY.new && /usr/local/bin/node -e 'process.stdout.write(require(\"crypto\").randomBytes(64).toString(\"hex\"))' > $MASTER_KEY.new && [ \$(wc -c < $MASTER_KEY.new) -eq 128 ] && mv -f $MASTER_KEY.new $MASTER_KEY" \
    || { echo "[cumulus-id] FAILED: the backup master key was not generated" >&2; exit 1; }
fi
sudo chmod 600 /etc/cumulus-id/inf512-master-key

# Backup sealer: this repo at a pinned commit (scripts/inf512-backup.mjs plus the
# vendored third_party/inf512-v1 reference implementation it loads; see UPSTREAM.md).
INF512_SRC_SHA=73ff1390ee990b506993ce12a0eaad55c155a2b0
INF512_REL=/opt/cumulus-id/inf512/$INF512_SRC_SHA
if sudo test -f "$INF512_REL.partial" || ! sudo test -f "$INF512_REL/scripts/inf512-backup.mjs"; then
  sudo mkdir -p /opt/cumulus-id/inf512
  sudo touch "$INF512_REL.partial"
  sudo rm -rf "$INF512_REL"; sudo mkdir -p "$INF512_REL"
  curl -fsSL "https://codeload.github.com/InfinitumCorp/cumulus-id-ru/tar.gz/$INF512_SRC_SHA" \
    | sudo tar -xz --strip-components=1 -C "$INF512_REL" --no-same-owner \
      --wildcards --no-wildcards-match-slash '*/scripts' '*/third_party'
  sudo chown -R root:root "$INF512_REL"; sudo chmod -R a+rX "$INF512_REL"
  sudo rm -f "$INF512_REL.partial"
fi
sudo ln -sfn "$INF512_REL" /opt/cumulus-id/inf512/current
log "inf512 backup sealer $INF512_SRC_SHA"

# The app calls listen() with a port and no host, which listens on every interface: unless a cloud
# firewall blocks it, port $PORT then answers the internet over plain HTTP, past nginx's TLS and rate
# limits. This preload gives such a call the loopback address, where nginx and the health check connect.
# It restricts only listening, so the app's outgoing connections are unaffected.
LOOPBACK=/opt/cumulus-id/loopback.cjs
sudo tee $LOOPBACK >/dev/null <<'JS'
// Written by scripts/setup.sh: a listen() that names no host binds to 127.0.0.1 only.
const net = require("node:net");
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const [first, host] = args;
  if (typeof first === "number" && (host === undefined || typeof host === "function")) {
    args.splice(1, host === undefined ? 1 : 0, "127.0.0.1");
  } else if (first && typeof first === "object" && first.port !== undefined && !first.host) {
    args[0] = { ...first, host: "127.0.0.1" };
  }
  return listen.apply(this, args);
};
JS
sudo chmod 644 $LOOPBACK

# The pinned app parses the request target outside any try and does not await its handler, so one
# unauthenticated "GET //" is an unhandled rejection that stops the process, and it can be repeated
# to keep sign-in down. This preload runs the same parse first and answers 400 when it throws.
# (infinitum-nexus main handles this; remove the preload once SHA includes that.)
GUARD=/opt/cumulus-id/request-guard.cjs
sudo tee $GUARD >/dev/null <<'JS'
// Written by scripts/setup.sh: a request target the app cannot parse is answered 400 before it.
const http = require("node:http");
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, ...args) {
  if (event === "request") {
    const [req, res] = args;
    try {
      new URL(req.url ?? "/", "http://localhost");
    } catch {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end('{"error":"Bad request"}');
      return true;
    }
  }
  return emit.call(this, event, ...args);
};
JS
sudo chmod 644 $GUARD

# All three units are sandboxed (no capabilities, devices or kernel access, syscall allow-list).
# The app itself may only exchange packets with this server (IPAddressDeny): nginx reaches it over
# loopback and Postgres over a Unix socket. It has code that calls outside services (wallet RPC, AI,
# social sign-in) which nothing here configures; this keeps such a call from leaving Russia, and
# keeps the app away from the cloud's metadata address.
# No MemoryDenyWriteExecute: Node's JIT needs writable-executable memory. The "+" commands, which
# copy and remove the keys as root, are not restricted by these settings.
# The key is one line of JSON. At each start root copies it to /run (readable only by the service user)
# and the service reads it into its own environment, so it never sits in a unit file or the env file.
sudo tee /etc/systemd/system/cumulus-id.service >/dev/null <<EOF
[Unit]
Description=Cumulus://ID (Russia)
After=network-online.target postgresql.service
Wants=network-online.target postgresql.service

[Service]
User=cumulusid
Group=cumulusid
WorkingDirectory=/opt/cumulus-id/current/apps/spectre
EnvironmentFile=/etc/cumulus-id/env
ExecStartPre=+/bin/sh -c 'install -m 0400 -o cumulusid -g cumulusid /etc/cumulus-id/oidc-signing-key.jwk /run/cumulus-id-key.jwk'
ExecStart=/bin/sh -c 'CID_OIDC_SIGNING_KEY=\$(cat /run/cumulus-id-key.jwk) exec /usr/local/bin/node --require $LOOPBACK --require $GUARD src/server/main.ts'
Restart=always
RestartSec=2
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/cumulus-id /run/postgresql
PrivateTmp=true
UMask=0077
CapabilityBoundingSet=
AmbientCapabilities=
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
ProtectProc=invisible
RestrictNamespaces=true
RestrictRealtime=true
RestrictSUIDSGID=true
LockPersonality=true
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
IPAddressDeny=any
IPAddressAllow=localhost

[Install]
WantedBy=multi-user.target
EOF
# Nightly dump of the Cumulus://ID database next to the other data (also on the daily disk snapshots).
# The dump is sealed with inf512-v1 (AES-256-XTS + HMAC-SHA-512, 512-bit key material) before it is
# written, so the snapshots carry ciphertext only. Pre-existing plaintext dumps from older runs are
# sealed in place by the same job and their plaintext originals removed.
# Restoring: scripts/restore.sh (see "Restoring a backup" in SECURITY-ENCRYPTION.md).
sudo install -d -o cumulusid -g cumulusid -m 0700 /var/lib/cumulus-id/backups
sudo tee /etc/systemd/system/cumulus-id-backup.service >/dev/null <<'UNIT'
[Unit]
Description=Cumulus://ID (Russia) sealed database dump (inf512-v1)
After=postgresql.service

[Service]
Type=oneshot
User=cumulusid
Group=cumulusid
UMask=0077
ExecStartPre=+/bin/sh -c 'install -m 0400 -o cumulusid -g cumulusid /etc/cumulus-id/inf512-master-key /run/inf512-master-key'
ExecStart=/bin/sh -c 'INF512_MASTER_KEY=$$(cat /run/inf512-master-key) exec /usr/local/bin/node /opt/cumulus-id/inf512/current/scripts/inf512-backup.mjs backup'
# The key copy is only needed while the job runs: remove it afterwards, also on failure.
ExecStopPost=+/bin/rm -f /run/inf512-master-key
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/cumulus-id/backups /run/postgresql
CapabilityBoundingSet=
AmbientCapabilities=
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
ProtectProc=invisible
RestrictNamespaces=true
RestrictRealtime=true
RestrictSUIDSGID=true
LockPersonality=true
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
RestrictAddressFamilies=AF_UNIX
UNIT
sudo tee /etc/systemd/system/cumulus-id-backup.timer >/dev/null <<'UNIT'
[Unit]
Description=Nightly Cumulus://ID (Russia) database dump

[Timer]
OnCalendar=*-*-* 02:30:00 UTC
Persistent=true

[Install]
WantedBy=timers.target
UNIT
# A job that stops running reports nothing, so check separately each day that last night's backup
# exists: this unit fails (systemctl --failed, journal) when the newest one is over 26h old.
# It needs no key and no network. After= makes it wait for a catch-up backup at boot.
sudo tee /etc/systemd/system/cumulus-id-backup-check.service >/dev/null <<'UNIT'
[Unit]
Description=Cumulus://ID (Russia) check that a recent sealed backup exists
After=cumulus-id-backup.service

[Service]
Type=oneshot
User=cumulusid
Group=cumulusid
ExecStart=/usr/local/bin/node /opt/cumulus-id/inf512/current/scripts/inf512-backup.mjs status 26
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateNetwork=true
CapabilityBoundingSet=
AmbientCapabilities=
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
ProtectProc=invisible
RestrictNamespaces=true
RestrictRealtime=true
RestrictSUIDSGID=true
LockPersonality=true
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
RestrictAddressFamilies=AF_UNIX
UNIT
sudo tee /etc/systemd/system/cumulus-id-backup-check.timer >/dev/null <<'UNIT'
[Unit]
Description=Daily Cumulus://ID (Russia) backup freshness check

[Timer]
OnCalendar=*-*-* 05:00:00 UTC
Persistent=true

[Install]
WantedBy=timers.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now cumulus-id-backup.timer >/dev/null 2>&1
sudo systemctl enable --now cumulus-id-backup-check.timer >/dev/null 2>&1
sudo systemctl enable cumulus-id >/dev/null 2>&1
# Remember what was current: the health check after the restart rolls back to it.
PREV=$(sudo readlink /opt/cumulus-id/current || true)
# A new release may change the database, and a rollback restores only the code. So before a different
# release becomes current: take a sealed backup, and keep a copy in a directory the nightly prune does
# not touch (same file name, so `open` still works). A retry never overwrites the first copy.
PREDEPLOY=
if [ -n "$PREV" ] && [ "$PREV" != "$REL" ]; then
  PREDEPLOY=/var/lib/cumulus-id/backups/predeploy-$SHA
  { sudo systemctl start cumulus-id-backup && sudo -u cumulusid sh -c '
      set -eu; umask 077
      newest=$(ls /var/lib/cumulus-id/backups/cumulus_id-????????.dump.inf5 | tail -n 1)
      [ -n "$newest" ]
      copy=$1/${newest##*/}
      mkdir -p "$1"
      [ -s "$copy" ] || { cp "$newest" "$copy.tmp"; sync "$copy.tmp"; mv "$copy.tmp" "$copy"; }
      # Flushed to disk before the switch: the file, its directory and the entry for that directory.
      sync "$copy" "$1" "${1%/*}"
    ' sh "$PREDEPLOY"; } || {
    echo "[cumulus-id] FAILED: no backup of the database before the deploy, so $SHA was not switched in. See: journalctl -u cumulus-id-backup" >&2
    exit 1
  }
  log "database backup from before this deploy: $PREDEPLOY"
fi
sudo ln -sfn "$REL" /opt/cumulus-id/current
# A deploy whose service does not answer must fail here, not just print the status and carry on.
http_code() { curl -s -o /dev/null --max-time 5 -w '%{http_code}' "http://127.0.0.1:$PORT$1" || true; }
healthy() {
  local root_code discovery_code
  for _ in $(seq 1 60); do [ "$(http_code /)" = 200 ] && break; sleep 1; done
  root_code=$(http_code /)
  discovery_code=$(http_code /.well-known/openid-configuration)
  log "local /: $root_code"
  log "local discovery: $discovery_code"
  [ "$root_code" = 200 ] && [ "$discovery_code" = 200 ]
}
# A restart that fails outright is judged by the health check too, so it also rolls back.
sudo systemctl restart cumulus-id || true
if ! healthy; then
  echo "[cumulus-id] FAILED: cumulus-id does not answer after restart (want 200 and 200). Last journal lines:" >&2
  sudo journalctl -u cumulus-id -n 30 --no-pager -o cat >&2 || true
  # Only the code goes back: the unit files, the env file and the database stay as they are now.
  if [ -n "$PREV" ] && [ "$PREV" != "$REL" ] && sudo test -f "$PREV/apps/spectre/src/server/main.ts"; then
    echo "[cumulus-id] rolling back to $PREV" >&2
    echo "[cumulus-id] the database is not rolled back; its backup from before this deploy is in $PREDEPLOY" >&2
    sudo ln -sfn "$PREV" /opt/cumulus-id/current
    # A crash loop can hit systemd's start limit, which would refuse this restart.
    sudo systemctl reset-failed cumulus-id || true
    sudo systemctl restart cumulus-id || true
    if healthy; then
      echo "[cumulus-id] rolled back: the previous release answers. The deploy of $SHA still failed." >&2
    else
      echo "[cumulus-id] the previous release does not answer either: the service is down." >&2
    fi
  else
    echo "[cumulus-id] no other earlier release to roll back to" >&2
  fi
  exit 1
fi
log "storage: $(sudo journalctl -u cumulus-id -n 50 --no-pager -o cat | grep -o 'Cumulus://ID: [^)]*' | tail -1)"
log "accounts in Postgres: $(sudo -u postgres psql -qtAc 'SELECT count(*) FROM cid_accounts' cumulus_id 2>/dev/null || echo '?')"

# Writes one nginx site (config on stdin), enables it and reloads. If nginx rejects the result, the
# previous file and link are put back, so a later restart or reboot still starts nginx, and the run
# fails. (`nginx -t && reload` would not: set -e ignores a failure on the left of &&.)
install_site() {
  local file=/etc/nginx/sites-available/$1 link=/etc/nginx/sites-enabled/$1 had_file='' had_link=''
  if sudo test -f "$file"; then sudo cp -p "$file" "$TMP/$1.old"; had_file=1; fi
  if sudo test -L "$link"; then had_link=1; fi
  sudo tee "$file" >/dev/null
  sudo ln -sf "$file" "$link"
  if ! sudo nginx -t -q; then
    if [ -n "$had_file" ]; then sudo cp -p "$TMP/$1.old" "$file"; else sudo rm -f "$file"; fi
    [ -n "$had_link" ] || sudo rm -f "$link"
    echo "[cumulus-id] FAILED: nginx rejects the new $1 site; the previous config is back in place" >&2
    exit 1
  fi
  sudo systemctl reload nginx
}

# HTTP: ACME challenges only, everything else to HTTPS. The redirect names this host rather than
# repeating the request's Host header, which the client chooses. Nothing is logged here: these URLs
# can carry user data, and the log format that leaves it out belongs to the HTTPS site below.
install_site default <<EOF
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;
    server_tokens off;
    access_log off;
    location /.well-known/acme-challenge/ { root /var/www/acme; }
    location / { return 301 https://$HOST\$request_uri; }
}
EOF

resolves() {
  for _ in 1 2 3 4 5; do
    [ "$(getent ahostsv4 "$1" | awk '{print $1; exit}')" = "$MYIP" ] && return 0
    sleep 3
  done
  return 1
}
if ! resolves $HOST; then
  log "DNS for $HOST does not point at $MYIP yet; HTTPS skipped"
  exit 0
fi
if ! sudo test -f /etc/letsencrypt/live/$HOST/fullchain.pem; then
  sudo certbot certonly --webroot -w /var/www/acme -d $HOST --non-interactive --agree-tos --register-unsafely-without-email --quiet
fi
# The first server below takes every HTTPS connection that asks for another name, or none (the bare
# IP): no certificate is shown and nothing reaches the app, which is passed the client's Host. nginx
# takes the handshake's protocol versions from this default server, so they are set in both.
# Sign-up, sign-in and MFA POSTs are limited per client address: the app counts no attempts, and a
# wrong MFA code leaves its challenge open for more guesses until it expires. The match is on the
# request line as sent, not nginx's \$uri: nginx and the app tidy paths differently (backslashes,
# encoded slashes, //), and a spelling the app routes must not slip past. Other requests, OpenID
# Connect tokens included, have an empty key and are not limited. Many users can share one address
# (mobile carriers), so sign-in allows a burst.
# nginx takes in a whole request body, spilling to disk, before the app sees it, signed in or not.
# No handler in the pinned app reads over 2 MiB (most stop at 1 MB), so anything larger is refused
# at once instead of filling the disk the database is on. Re-check on a SHA bump.
# The access log keeps paths only. nginx's own format records the whole request line and referrer,
# and OpenID Connect puts user data in query strings (sign-out sends id_token_hint, a signed token
# about the user). nginx's error log still quotes the request line when a request fails there.
install_site cumulus-id-russia <<EOF
map "\$request_method \$request_uri" \$cid_auth_key {
    default "";
    "~^POST [^?]*(signup|signin)" \$binary_remote_addr;
}
map "\$request_method \$request_uri" \$cid_mfa_key {
    default "";
    "~^POST [^?]*mfa" \$binary_remote_addr;
}
map \$request_uri \$cid_log_path {
    default "-";
    "~^(?<cid_path>[^?]+)" \$cid_path;
}
map \$http_referer \$cid_log_referer {
    default "-";
    "~^(?<cid_ref>[^?#]+)" \$cid_ref;
}
log_format cid_paths '\$remote_addr - - [\$time_local] "\$request_method \$cid_log_path \$server_protocol" '
                     '\$status \$body_bytes_sent "\$cid_log_referer" "\$http_user_agent"';
limit_req_zone \$cid_auth_key zone=cid_auth:10m rate=1r/s;
limit_req_zone \$cid_mfa_key zone=cid_mfa:10m rate=10r/m;
server {
    listen 443 ssl default_server;
    listen [::]:443 ssl default_server;
    server_name _;
    server_tokens off;
    access_log /var/log/nginx/access.log cid_paths;
    ssl_reject_handshake on;
    ssl_protocols TLSv1.2 TLSv1.3;
    return 444;
}
server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name $HOST;
    server_tokens off;
    access_log /var/log/nginx/access.log cid_paths;
    ssl_certificate     /etc/letsencrypt/live/$HOST/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$HOST/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    add_header Strict-Transport-Security "max-age=31536000" always;
    client_max_body_size 2m;
    gzip on;
    limit_req zone=cid_auth burst=30 nodelay;
    limit_req zone=cid_mfa burst=10 nodelay;
    limit_req_status 429;
    error_page 429 @too_many;
    location @too_many {
        default_type application/json;
        return 429 '{"error":"Too many attempts. Please try again in a minute.","code":"rate_limited"}';
    }
    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 300s;
    }
}
EOF
echo -e '#!/bin/sh\nsystemctl reload nginx' | sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh >/dev/null
sudo chmod +x /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
# certbot renews on its own timer; if that stops (or nginx keeps the old certificate) nothing reports
# it. So check the certificate nginx actually serves, once a day: this unit fails (systemctl --failed,
# journal) when it has under 14 days left, is not trusted or names another host, or nothing answers.
# It connects to this server only, as a throwaway user with no access to the keys or the data.
sudo tee /etc/systemd/system/cumulus-id-cert-check.service >/dev/null <<EOF
[Unit]
Description=Cumulus://ID (Russia) check that the served TLS certificate is not about to expire
After=nginx.service

[Service]
Type=oneshot
TimeoutStartSec=60
DynamicUser=true
ExecStart=/bin/bash -c 'set -o pipefail; openssl s_client -connect 127.0.0.1:443 -servername $HOST -verify_hostname $HOST -verify_return_error </dev/null | openssl x509 -noout -checkend 1209600'
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
IPAddressDeny=any
IPAddressAllow=localhost
CapabilityBoundingSet=
AmbientCapabilities=
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
ProtectProc=invisible
RestrictNamespaces=true
RestrictRealtime=true
RestrictSUIDSGID=true
LockPersonality=true
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
EOF
sudo tee /etc/systemd/system/cumulus-id-cert-check.timer >/dev/null <<'UNIT'
[Unit]
Description=Daily Cumulus://ID (Russia) TLS certificate check

[Timer]
OnCalendar=*-*-* 05:30:00 UTC
Persistent=true

[Install]
WantedBy=timers.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now cumulus-id-cert-check.timer >/dev/null 2>&1
log "cert: $(sudo openssl x509 -in /etc/letsencrypt/live/$HOST/fullchain.pem -noout -enddate)"
exit 0
} </dev/null
