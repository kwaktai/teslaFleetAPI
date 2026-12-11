# Tesla Fleet Telemetry (M1 Mac mini)

차량이 `t.kwakhome.com:8443` 으로 센트리 상태를 보내고, 집 안의 알림 봇으로 한 줄을 넘기는 별도 스택입니다.
기존 `tesla-fleet-api` / `tesla-http-proxy` / Caddy(443) 구성은 그대로 둡니다. 이 디렉터리의 컴포즈만 따로 띄웁니다.

구성:

- `fleet-telemetry` — `tesla/fleet-telemetry:v0.10.2`, 호스트 **8443만** 공개. TLS 는 컨테이너 안에서 끝냅니다.
- `mosquitto` — 도커 네트워크 안에서만. 비밀번호 파일 인증.
- `alert-relay` — MQTT 를 구독해 Aware(5분) / Panic(1분) 전환만 알립니다.

대상 맥 미니 주소는 `192.168.2.44` 입니다. 앱 도메인은 `t.kwakhome.com`, 리전은 `na` 입니다.

비밀(키, CA 개인키, MQTT 비밀번호, 알림 토큰, `.env`)은 저장소에 넣지 않습니다. 기본 위치는 홈의 `~/tesla-telemetry` 입니다.

## 배포자가 준비할 파일

| 파일 | 권한 | 내용 |
|---|---|---|
| `~/tesla-telemetry/secrets/mqtt.password` | `600` | Mosquitto / fleet-telemetry / alert-relay 가 같이 쓰는 **한 줄 평문** 비밀번호 |
| `~/tesla-telemetry/secrets/mosquitto.passwd` | `644` | 위 비밀번호의 해시. `make-passwd.sh` 가 만듭니다 |
| `~/tesla-telemetry/secrets/notify.token` | `600` | 알림 봇 Bearer 토큰. 로그에 찍히지 않습니다 |
| `~/tesla-telemetry/certs/server.crt` `server.key` | 키 `600` | 서버 인증서. `make-certs.sh` |
| `~/tesla-telemetry/ca/ca.key` | `600` | CA 개인키. **서버 인증서 디렉터리 밖에** 둡니다. 컨테이너에 마운트하지 않습니다 |
| `~/tesla-telemetry/ca/ca.crt` | `644` | 차량 설정 `ca` 에 넣는 공개 CA. 본문은 공개 인증서입니다 |
| `~/tesla-telemetry/config.json` | `600` | `server.json` 에 비밀번호를 채운 런타임 설정 |
| 저장소 `data/telemetry-ca.pem` | `644` | 위 `ca.crt` 복사본. 기존 fleet-api 의 `/data` 마운트로 읽습니다 |

알림 봇은 맥에서 `4182` 로 떠 있어야 합니다. 기본 주소는 `http://host.docker.internal:4182/infinite/api/bot/notify` 이고, 본문은 `{"text":"..."}` 입니다.

## 1. 인증서

Mac 에서 저장소를 연 뒤:

```sh
mkdir -p "$HOME/tesla-telemetry/certs" "$HOME/tesla-telemetry/ca" "$HOME/tesla-telemetry/secrets" "$HOME/tesla-telemetry/data"
chmod 700 "$HOME/tesla-telemetry/certs" "$HOME/tesla-telemetry/ca" "$HOME/tesla-telemetry/secrets"

sh telemetry/certs/make-certs.sh "$HOME/tesla-telemetry/certs" "$HOME/tesla-telemetry/ca"
```

표준 출력은 경로뿐입니다. `vehicle_config_ca=` 가 차량 설정의 `ca` 파일입니다.

```sh
cp "$HOME/tesla-telemetry/ca/ca.crt" data/telemetry-ca.pem
```

`data/` 는 기존 `tesla-fleet-api` 가 이미 `/data` 로 마운트합니다. 루트 `docker-compose.yml` 은 수정하지 않습니다. 다른 경로를 쓰려면 그 컨테이너에 `TELEMETRY_CA_FILE` 을 직접 넣으세요.

## 2. MQTT 비밀번호와 토큰

```sh
umask 077
printf '%s\n' '여기에-긴-비밀번호' > "$HOME/tesla-telemetry/secrets/mqtt.password"
printf '%s\n' '여기에-봇-베어러-토큰' > "$HOME/tesla-telemetry/secrets/notify.token"
chmod 600 "$HOME/tesla-telemetry/secrets/mqtt.password" "$HOME/tesla-telemetry/secrets/notify.token"

sh telemetry/mosquitto/make-passwd.sh "$HOME/tesla-telemetry/secrets"
node telemetry/config/render-server-config.mjs \
  telemetry/config/server.json \
  "$HOME/tesla-telemetry/secrets/mqtt.password" \
  "$HOME/tesla-telemetry/config.json"
```

`render-server-config.mjs` 도 경로만 출력합니다. `config.json` 안에는 MQTT 비밀번호가 있으므로 저장소 밖에 둡니다.

사용자 이름은 `fleet` 입니다. 토픽 접두사는 `telemetry` 입니다.

`server.json` 은 공식 서버 설정 형식입니다. 포트 8443, `tls.server_cert` / `tls.server_key`, 레코드 `V` / `alerts` / `connectivity` / `errors` → `mqtt`, `transmit_decoded_records: true`, `logger.verbose: false`, `rate_limit.enabled: true`.

차량 설정은 `SentryMode` 만 1초 간격으로 요청합니다. `alert_types` 는 넣지 않습니다. v0.10.2 는 `message_interval_time` 을 읽어 두기만 하고, 실제 리미터 간격(`MessageIntervalTimeSecond`)에는 넣지 않습니다. 그래서 이 설정은 1초 센트리 샘플을 버리지 않습니다. `message_limit` 1000 / 간격 60 은 나중에 그 필드가 연결돼도 초당 1건인 센트리에 충분합니다.

## 3. 컴포즈

`telemetry/.env.example` 을 `telemetry/.env` 로 복사하고, `YOURNAME` 을 Mac 사용자 이름으로 바꿉니다. Compose 는 `~` 와 `$HOME` 을 펼치지 않습니다.

```sh
cp telemetry/.env.example telemetry/.env
# 경로를 고친 뒤
docker compose --env-file telemetry/.env -f telemetry/docker-compose.telemetry.yml up -d --build
docker compose --env-file telemetry/.env -f telemetry/docker-compose.telemetry.yml ps
```

프로젝트 이름은 `tesla-telemetry` 입니다. 기존 스택과 네트워크를 공유하지 않습니다.

첫 주에 전환을 보려면 `DRY_RUN=true` 로 올려도 됩니다. HTTP 대신 로그만 남깁니다. 확인 후 `false` 로 다시 올립니다.

VIN 을 더하려면 `.env` 의 `VIN_ALLOWLIST` 와 `VEHICLE_NAMES` (`VIN=이름`)를 고치고 alert-relay 만 재시작합니다. 기본값은 Xp `7SAXCBE66TF488989` 입니다.

## 4. 로컬 인증서 확인

fleet-telemetry 는 차량 클라이언트 인증서를 요구합니다. 인증서 없이 붙으면 핸드셰이크가 `certificate required` 로 끝날 수 있습니다. 서버 인증서 자체는 아래처럼 확인합니다.

```sh
echo | openssl s_client -connect 127.0.0.1:8443 -servername t.kwakhome.com -showcerts > /tmp/ft-handshake.txt
awk 'BEGIN{n=0} /BEGIN CERTIFICATE/{n++} n==1' /tmp/ft-handshake.txt > /tmp/ft-server.crt
openssl verify -CAfile "$HOME/tesla-telemetry/ca/ca.crt" /tmp/ft-server.crt
openssl x509 -in /tmp/ft-server.crt -noout -ext subjectAltName
```

`OK` 와 `DNS:t.kwakhome.com` 이 보이면 됩니다.

공식 도구는 CA 본문을 JSON 에 넣습니다. 개인키는 넣지 않습니다.

```sh
node --input-type=module -e '
import fs from "node:fs";
const ca = fs.readFileSync(process.env.HOME + "/tesla-telemetry/ca/ca.crt", "utf8");
fs.writeFileSync("/tmp/telemetry-check.json", JSON.stringify({ hostname: "t.kwakhome.com", port: 8443, ca }));
'
curl -fsSL -o /tmp/check_server_cert.sh \
  https://raw.githubusercontent.com/teslamotors/fleet-telemetry/v0.10.2/tools/check_server_cert.sh
bash /tmp/check_server_cert.sh /tmp/telemetry-check.json
```

`jq` 가 필요합니다. 성공 문구는 `The server certificate is valid.` 입니다.

## 5. 공유기 포트포워드

8443 을 Caddy 로 보내지 마세요. Caddy 는 기존처럼 443 의 `t.kwakhome.com` 만 담당합니다. 텔레메트리 TLS 는 fleet-telemetry 가 직접 끝냅니다.

공유기에서:

- 외부 `8443` → `192.168.2.44:8443` (Docker Desktop 이 호스트 8443 으로 열어 둔 포트)

맥 방화벽이 8443 을 막지 않는지 확인합니다. 밖에서 `t.kwakhome.com:8443` 으로 4단계와 같은 `openssl s_client` 가 서버 인증서를 보여야 합니다.

## 6. 차량에 설정 등록

가상 키가 차에 페어링되어 있고, 이 서버에 Tesla 로그인 토큰이 있어야 합니다. 기존 스택의 API 키로 호출합니다.

CA 는 `data/telemetry-ca.pem` 에서 읽습니다. 요청마다 파일을 다시 읽으므로 fleet-api 재시작은 필요 없습니다.

먼저 본문만 확인합니다. `ca` 는 길이와 SHA-256 지문만 돌아옵니다.

```sh
curl -sS -X POST -H "X-API-Key: $API_KEY" \
  "https://t.kwakhome.com/api/telemetry/config/7SAXCBE66TF488989?dry=1"
```

`sent: false` 이고 `hostname` 이 `t.kwakhome.com`, `port` 가 `8443`, 필드가 `SentryMode` 1초뿐이면 실제 등록합니다. `alert_types` 와 잠금·기어·문 필드는 본문에 없습니다. `ca` 는 길이와 지문만 보입니다.

```sh
curl -sS -X POST -H "X-API-Key: $API_KEY" \
  "https://t.kwakhome.com/api/telemetry/config/7SAXCBE66TF488989"
```

이 호출은 기존 `tesla-http-proxy` (`https://tesla-http-proxy:4443`) 의 `POST /api/1/vehicles/fleet_telemetry_config` 로 나갑니다. 프록시가 사용자 토큰과 명령 키로 서명한 뒤 Tesla 에 전달합니다.

차가 깨어 있어야 설정이 들어갑니다. 필요하면 기존 깨우기를 쓴 뒤 동기화를 확인합니다.

```sh
curl -sS -X POST -H "X-API-Key: $API_KEY" \
  "https://t.kwakhome.com/api/vehicles/7SAXCBE66TF488989/wake_up"

curl -sS -H "X-API-Key: $API_KEY" \
  "https://t.kwakhome.com/api/telemetry/config/7SAXCBE66TF488989"
```

응답의 `synced` 가 `true` 이면 차가 이 설정을 받은 것입니다. `false` 이면 다음에 백엔드에 붙을 때 적용합니다.

오류는 다음으로 봅니다.

```sh
curl -sS -H "X-API-Key: $API_KEY" \
  "https://t.kwakhome.com/api/telemetry/config/7SAXCBE66TF488989/errors"
```

Tesla 가 `exp` 를 요구하면 fleet-api 환경에 `TELEMETRY_CONFIG_TTL_DAYS=730` 을 넣어 다시 POST 합니다. 기본 요청에는 `exp` 가 없습니다. 이 값은 기존 컴포즈에 없으므로, 넣을 때만 그 컨테이너 환경에 직접 추가하면 됩니다.

## 7. 알림 확인

차량은 `SentryMode` 만 보냅니다. 릴레이는 예전 토픽도 구독해 두므로, 잠금·기어·문·alerts 가 오면 해롭지 않게 받고 알림 문장에는 알고 있는 것만 붙입니다.

토픽 (fleet-telemetry v0.10.2):

- `telemetry/<VIN>/v/SentryMode` (등록하는 필드)
- `telemetry/<VIN>/v/Locked|DoorState|Gear` 와 `telemetry/<VIN>/alerts/...` 는 구독만 유지

SentryMode 는 `Off`, `Idle`, `Armed`, `Aware`, `Panic`, `Quiet` 이고, 차량이 타입을 붙이면 `SentryModeStatePanic` 처럼 옵니다. 둘 다 같은 상태로 봅니다.

- Aware 로 **들어올 때** 알림, VIN 마다 5분 쿨다운
- Panic 으로 **들어올 때** 알림, VIN 마다 1분 쿨다운
- 예: `🚨 Xp 센트리 경보(Panic) 16:42 KST`
- 예: `👀 Xp 센트리 감지(Aware) 16:42 KST`
- 잠금·기어·문을 받은 뒤에만 ` · 잠김 · P · 문 닫힘` 처럼 뒤에 붙습니다.

v0.10.2 MQTT 지표 값에는 `created_at` 이 없습니다. 도착한 문자열 값은 지금 시각으로 보고 늦은 알림을 붙이지 않습니다. 페이로드가 `{ "value", "created_at" }` 봉투이고 시각이 10분보다 오래되면 앞에 `늦은 알림` 을 붙입니다.

첫 주 보정용 JSONL 은 호스트의 `~/tesla-telemetry/data/sentry-events.jsonl` 입니다. 센트리 **전환**과 수신한 **alerts** 레코드를 한 줄씩 남깁니다. 같은 상태가 1초마다 반복되는 것은 적지 않습니다.

24시간 무수신 경고는 기본으로 꺼져 있습니다. `.env` 의 `SILENCE_WARN_HOURS=24` 로 켭니다. 한 번 경고한 뒤에는 데이터가 다시 들어오기 전까지 반복하지 않습니다.

## 롤백

```sh
curl -sS -X DELETE -H "X-API-Key: $API_KEY" \
  "https://t.kwakhome.com/api/telemetry/config/7SAXCBE66TF488989"

docker compose --env-file telemetry/.env -f telemetry/docker-compose.telemetry.yml down
```

공유기에서 `8443 → 192.168.2.44:8443` 포워드를 지웁니다. `~/tesla-telemetry` 와 `data/telemetry-ca.pem` 은 남겨 두어도 차는 더 이상 이 서버로 보내지 않습니다. CA 개인키는 지우기 전에 따로 보관할 필요가 없으면 디렉터리째 삭제하면 됩니다.

## 테스트

저장소 루트에서:

```sh
npm test
```

alert-relay 만:

```sh
npm test --prefix telemetry/alert-relay
```

단위 테스트는 전환, 쿨다운, 10분 늦은 알림, VIN 허용 목록, 문장 형식, 알림 HTTP 재시도를 모의 MQTT 페이로드로 확인합니다. 토큰 문자열이 로그에 들어가는지도 검사합니다.
