#!/bin/sh
# Generates a throwaway test CA and a leaf certificate for the provider hostnames the worker calls.
# Output (volume /certs, world-readable so the distroless nonroot worker can read it):
#   ca.pem       test CA
#   bundle.pem   system roots + test CA  -> worker SSL_CERT_FILE
#   server.pem / server.key  leaf for the fake provider
# The CA lives only in this compose project's volume and is removed with `down -v`.
set -eu
node /sim/check-network.mjs
OUT=/certs
mkdir -p "$OUT"
cd "$OUT"
# Idempotent: a later `up` re-runs this one-shot service, but the long-running fake keeps serving the
# leaf it loaded at start. Regenerating here would make the worker distrust it (seen in practice).
if [ -s bundle.pem ] && [ -s server.pem ] && [ -s server.key ]; then
  echo "certgen: existing test CA kept"; exit 0
fi
rm -f ./*.pem ./*.key ./*.srl ./*.cnf ./*.csr

openssl req -x509 -newkey rsa:2048 -nodes -days 2 \
  -subj "/CN=NudgeOn push-provider-sim test CA" \
  -keyout ca.key -out ca.pem >/dev/null 2>&1

cat > leaf.cnf <<'EOF'
[req]
distinguished_name = dn
prompt = no
[dn]
CN = push-provider-sim
[ext]
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:fcm.googleapis.com, DNS:oauth2.googleapis.com, DNS:api.push.apple.com, DNS:api.sandbox.push.apple.com, DNS:fake-provider
EOF
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -config leaf.cnf >/dev/null 2>&1
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 \
  -extfile leaf.cnf -extensions ext -out server.pem >/dev/null 2>&1

cat /etc/ssl/certs/ca-certificates.crt ca.pem > bundle.pem
rm -f ca.key server.csr leaf.cnf ca.srl
chmod 755 "$OUT"
chmod 644 ./*.pem server.key
echo "certgen: test CA + leaf for fcm.googleapis.com, oauth2.googleapis.com, api.push.apple.com written to $OUT"
