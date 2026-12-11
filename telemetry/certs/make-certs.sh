#!/bin/sh
# 사설 CA(10년, EC P-256)와 서버 인증서(2년, SAN DNS)를 만듭니다.
# CA 개인키는 서버 인증서를 마운트하는 디렉터리 밖에 둡니다.
# 표준 출력에는 경로만 찍고, 키·인증서 본문은 찍지 않습니다.
#
# 사용법:
#   telemetry/certs/make-certs.sh <server-dir> <ca-dir>
# 예:
#   telemetry/certs/make-certs.sh "$HOME/tesla-telemetry/certs" "$HOME/tesla-telemetry/ca"
set -eu

if [ "$#" -ne 2 ]; then
  echo "usage: make-certs.sh <server-dir> <ca-dir>" >&2
  exit 2
fi

SERVER_DIR=$1
CA_DIR=$2
DNS_NAME=${TELEMETRY_DNS_NAME:-t.kwakhome.com}

mkdir -p "$SERVER_DIR" "$CA_DIR"
chmod 700 "$SERVER_DIR" "$CA_DIR"

absdir() {
  (cd "$1" && pwd)
}

SERVER_ABS=$(absdir "$SERVER_DIR")
CA_ABS=$(absdir "$CA_DIR")

case "$CA_ABS" in
  "$SERVER_ABS"|"$SERVER_ABS"/*)
    echo "CA 디렉터리는 서버 인증서 디렉터리 밖이어야 합니다." >&2
    echo "server_dir=$SERVER_ABS" >&2
    echo "ca_dir=$CA_ABS" >&2
    exit 1
    ;;
esac

CA_KEY="$CA_ABS/ca.key"
CA_CERT="$CA_ABS/ca.crt"
SERVER_KEY="$SERVER_ABS/server.key"
SERVER_CERT="$SERVER_ABS/server.crt"

if [ -e "$CA_KEY" ] || [ -e "$SERVER_KEY" ] || [ -e "$SERVER_CERT" ] || [ -e "$CA_CERT" ]; then
  echo "이미 있는 인증서/키는 덮어쓰지 않습니다." >&2
  echo "ca_key=$CA_KEY" >&2
  echo "ca_cert=$CA_CERT" >&2
  echo "server_cert=$SERVER_CERT" >&2
  echo "server_key=$SERVER_KEY" >&2
  exit 1
fi

WORKDIR=$(mktemp -d)
cleanup() {
  rm -rf "$WORKDIR"
}
trap cleanup EXIT

ERR="$WORKDIR/openssl.err"
run() {
  if ! "$@" >"$WORKDIR/out" 2>"$ERR"; then
    echo "openssl 실패: $*" >&2
    cat "$ERR" >&2
    exit 1
  fi
}

run openssl ecparam -name prime256v1 -genkey -noout -out "$CA_KEY"
chmod 600 "$CA_KEY"

run openssl req -new -x509 -key "$CA_KEY" -sha256 -days 3650 \
  -subj "/CN=Tesla Fleet Telemetry CA" \
  -out "$CA_CERT"
chmod 644 "$CA_CERT"

run openssl ecparam -name prime256v1 -genkey -noout -out "$SERVER_KEY"
chmod 600 "$SERVER_KEY"

cat > "$WORKDIR/server.ext" <<EOF
subjectAltName=DNS:${DNS_NAME}
basicConstraints=CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
EOF

CSR="$WORKDIR/server.csr"
run openssl req -new -key "$SERVER_KEY" -out "$CSR" -subj "/CN=${DNS_NAME}"
run openssl x509 -req -in "$CSR" -CA "$CA_CERT" -CAkey "$CA_KEY" \
  -CAcreateserial -CAserial "$CA_ABS/ca.srl" \
  -out "$SERVER_CERT" -days 730 -sha256 -extfile "$WORKDIR/server.ext"
chmod 644 "$SERVER_CERT"
chmod 600 "$CA_ABS/ca.srl" 2>/dev/null || true

# SAN 이 들어갔는지만 확인하고, 본문은 출력하지 않습니다.
if ! openssl x509 -in "$SERVER_CERT" -noout -ext subjectAltName 2>"$ERR" | grep -q "DNS:${DNS_NAME}"; then
  echo "서버 인증서 SAN 확인 실패 (DNS:${DNS_NAME})" >&2
  cat "$ERR" >&2
  exit 1
fi

echo "ca_key=$CA_KEY"
echo "ca_cert=$CA_CERT"
echo "server_cert=$SERVER_CERT"
echo "server_key=$SERVER_KEY"
echo "vehicle_config_ca=$CA_CERT"
