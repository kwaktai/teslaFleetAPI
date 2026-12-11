#!/bin/sh
# mqtt.password(한 줄, 평문)로 Mosquitto 해시 파일을 만듭니다.
# 평문 비밀번호는 인자·표준 출력에 넣지 않습니다. 컨테이너 안에서 파일을 읽습니다.
#
# 사용법:
#   telemetry/mosquitto/make-passwd.sh <secrets-dir>
# secrets-dir/mqtt.password 를 읽고 secrets-dir/mosquitto.passwd 를 씁니다.
# 사용자 이름은 fleet 입니다 (server.json, alert-relay 와 같습니다).
set -eu

if [ "$#" -ne 1 ]; then
  echo "usage: make-passwd.sh <secrets-dir>" >&2
  exit 2
fi

SECRETS=$1
SRC="$SECRETS/mqtt.password"
OUT="$SECRETS/mosquitto.passwd"
IMAGE=${MOSQUITTO_IMAGE:-eclipse-mosquitto:2.0.21}

if [ ! -f "$SRC" ]; then
  echo "비밀번호 파일이 없습니다: $SRC" >&2
  exit 1
fi
chmod 600 "$SRC"

# 같은 디렉터리를 컨테이너에 마운트하고, 평문은 파일에서만 읽습니다.
docker run --rm \
  -v "$SECRETS:/secrets" \
  "$IMAGE" \
  sh -c 'umask 077; mosquitto_passwd -b -c /secrets/mosquitto.passwd fleet "$(cat /secrets/mqtt.password)"; chmod 644 /secrets/mosquitto.passwd'

if [ ! -s "$OUT" ]; then
  echo "해시 파일을 만들지 못했습니다: $OUT" >&2
  exit 1
fi

echo "mosquitto_passwd=$OUT"
echo "mqtt_user=fleet"
