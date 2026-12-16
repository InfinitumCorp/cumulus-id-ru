#!/bin/bash
# Checks Cumulus://ID Russia from wherever it runs. Exit 1 on any failure.
set -uo pipefail
BASE=${BASE:-https://ru-id.cumuluscloud.app}
fail=0
check() { # name expected-code url
  local got
  got=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$3")
  if [ "$got" = "$2" ]; then echo "ok   $1 ($got)"; else echo "FAIL $1: got $got, want $2"; fail=1; fi
}
check "home page" 200 "$BASE/"
check "OIDC discovery" 200 "$BASE/.well-known/openid-configuration"
check "HTTP redirects to HTTPS" 301 "${BASE/https:/http:}/"
issuer=$(curl -s --max-time 20 "$BASE/.well-known/openid-configuration" | sed -n 's/.*"issuer" *: *"\([^"]*\)".*/\1/p')
if [ "$issuer" = "$BASE/realms/cumulus" ]; then echo "ok   issuer is $issuer"; else echo "FAIL issuer: '$issuer'"; fail=1; fi
# Sites verify every sign-in against the signing keys, so discovery answering is not enough: the key
# list it names must be on this site and hold at least one key.
jwks=$(curl -s --max-time 20 "$BASE/.well-known/openid-configuration" | sed -n 's/.*"jwks_uri" *: *"\([^"]*\)".*/\1/p')
if [[ $jwks != "$BASE/"* ]]; then
  echo "FAIL signing keys: jwks_uri '$jwks' is not on $BASE"
  fail=1
elif curl -sf --max-time 20 "$jwks" | grep -q '"kty" *:'; then
  echo "ok   signing keys served"
else
  echo "FAIL signing keys: no key read from $jwks"
  fail=1
fi
# The redirect must go to this same site over HTTPS, not merely answer 301.
to=$(curl -s -o /dev/null -w '%{redirect_url}' --max-time 20 "${BASE/https:/http:}/")
if [ "$to" = "$BASE/" ]; then echo "ok   redirect target $to"; else echo "FAIL redirect target: '$to', want $BASE/"; fail=1; fi

# The app's own port must not answer from outside: it speaks plain HTTP and skips nginx's rate limits.
host=${BASE#*://}
host=${host%%[/:]*}
got=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "http://$host:3000/")
if [ "$got" = 000 ]; then echo "ok   app port 3000 does not answer"; else echo "FAIL app port 3000 answers ($got): it must listen on 127.0.0.1 only"; fail=1; fi

# nginx must refuse a body over 2 MiB itself; otherwise anyone's upload is spooled to the server's disk.
# It also shows the current site config from setup.sh is live. The bytes are zeros, one over the limit.
got=$(head -c $((2 * 1024 * 1024 + 1)) /dev/zero |
  curl -s -o /dev/null -w '%{http_code}' --max-time 30 --data-binary @- "$BASE/")
if [ "$got" = 413 ]; then echo "ok   body over 2 MiB refused (413)"; else echo "FAIL body over 2 MiB: got $got, want 413 (run setup.sh)"; fail=1; fi

# The certificate actually served must have time left. Certbot renews well before 14 days remain, so
# less than that means renewal (or the nginx reload after it) has stopped working.
# %{certs} lists the server's chain; openssl reads the first certificate, which is the site's own.
certs=$(curl -s -o /dev/null -w '%{certs}' --max-time 20 "$BASE/")
if ! end=$(printf '%s\n' "$certs" | openssl x509 -noout -enddate 2>/dev/null); then
  echo "FAIL certificate: none read from $BASE/"
  fail=1
elif printf '%s\n' "$certs" | openssl x509 -noout -checkend $((14 * 86400)) >/dev/null; then
  echo "ok   certificate valid until ${end#notAfter=}"
else
  echo "FAIL certificate: expires ${end#notAfter=}, less than 14 days left"
  fail=1
fi

# Response headers of the home page: HSTS and every cookie it sets. Cookie values are never printed.
if ! headers=$(curl -s -D - -o /dev/null --max-time 20 "$BASE/" | tr -d '\r'); then
  echo "FAIL response headers: no response from $BASE/"
  exit 1
fi

hsts=$(printf '%s\n' "$headers" | grep -i '^strict-transport-security:' | head -n 1)
age=$(printf '%s' "$hsts" | tr '[:upper:]' '[:lower:]' | sed -n 's/.*max-age="\{0,1\}\([0-9][0-9]*\).*/\1/p')
if [ -n "$age" ] && [ "$age" -ge 31536000 ]; then
  echo "ok   HSTS max-age=$age"
else
  echo "FAIL HSTS: max-age '${age:-missing}', want at least 31536000"
  fail=1
fi

# Each cookie must be Secure, HttpOnly, SameSite, and host-only or scoped to exactly this host.
cookies=0
while IFS= read -r line; do
  [ -n "$line" ] || continue
  cookies=$((cookies + 1))
  value=${line#*:}
  name=${value%%=*}
  name=${name# }
  # ";attr;attr;" in lower case without spaces, leaving out the name=value pair.
  attrs=";$(printf '%s' "$value" | sed 's/^[^;]*//' | tr -d ' ' | tr '[:upper:]' '[:lower:]');"
  bad=
  case "$attrs" in *";secure;"*) ;; *) bad="$bad no-Secure" ;; esac
  case "$attrs" in *";httponly;"*) ;; *) bad="$bad no-HttpOnly" ;; esac
  case "$attrs" in *";samesite="*) ;; *) bad="$bad no-SameSite" ;; esac
  rest=$attrs
  while [[ $rest == *";domain="* ]]; do
    rest=${rest#*;domain=}
    domain=${rest%%;*}
    [ "${domain#.}" = "$host" ] || bad="$bad domain=$domain"
  done
  if [ -z "$bad" ]; then echo "ok   cookie $name"; else echo "FAIL cookie $name:$bad"; fail=1; fi
done <<<"$(printf '%s\n' "$headers" | grep -i '^set-cookie:')"
[ "$cookies" -gt 0 ] || echo "ok   no cookies set on /"
exit $fail
