# Tesla Fleet API 서버 (시놀로지 Docker용)

시놀로지 NAS의 Docker(Container Manager)에서 실행하는 자가 호스팅 Tesla Fleet API 서버입니다.

- Tesla가 요구하는 공개키 호스팅 (`/.well-known/appspecific/com.tesla.3p.public-key.pem`)
- 파트너(도메인) 등록 API
- Tesla 계정 OAuth 로그인 + 토큰 자동 갱신
- 차량 목록/상태 조회, 깨우기(wake_up) API
- 차량 명령(잠금·공조·충전) — 서명 프록시 포함
- API 키 기반 접근 제어
- Owner API 연동 — 조회·깨우기를 무과금 경로로 (선택)

## 사전 준비물

| 항목 | 설명 |
|---|---|
| Tesla 개발자 계정 | https://developer.tesla.com 에서 앱 등록 (무료) |
| 공개 HTTPS 도메인 | 시놀로지 DDNS(`xxx.synology.me`) 또는 개인 도메인. **반드시 443 포트로 외부에서 접속 가능해야 함** |
| 시놀로지 DSM 7 이상 | Container Manager(구 Docker) 패키지 설치 |

> 한국에서 사용하는 경우 리전은 `na` (북미·아시아태평양)입니다.

## 1단계 — Tesla 개발자 앱 등록

1. https://developer.tesla.com 접속 → Tesla 계정으로 로그인
2. **Create App(앱 만들기)**:
   - **Allowed Origin URL(허용 오리진)**: `https://<내도메인>` (예: `https://mynas.synology.me`)
   - **Allowed Redirect URI(리디렉션 URI)**: `https://<내도메인>/auth/callback`
   - **Scopes(권한)**: 필요한 항목 선택 — 차량 데이터(`vehicle_device_data`), 위치(`vehicle_location`), 명령(`vehicle_cmds`), 충전 명령(`vehicle_charging_cmds`), 오프라인 액세스(`offline_access`) 등
3. 발급된 **Client ID / Client Secret**을 메모합니다.

## 2단계 — 시놀로지에 파일 올리기

1. File Station에서 `/volume1/docker/tesla-fleet-api` 폴더 생성 후 이 저장소 파일 전체 업로드
   (또는 SSH에서 `git clone`)
2. `.env` 파일 생성:

```sh
cd /volume1/docker/tesla-fleet-api
cp .env.example .env
vi .env    # CLIENT_ID / CLIENT_SECRET / 도메인 입력
```

### 키쌍에 대하여

**키는 컨테이너가 처음 실행될 때 자동으로 생성**되므로 별도 작업이 필요 없습니다.
`data/keys/` 폴더에 아래 두 파일이 만들어집니다.

- `private-key.pem` — **개인키. 절대 유출 금지** (차량 명령 서명에 사용, 권한 600)
- `com.tesla.3p.public-key.pem` — 서버가 `/.well-known/...` 경로로 호스팅하는 공개키

`openssl`로 직접 만들고 싶다면 컨테이너 실행 전에 아래를 돌려도 됩니다(선택 사항).
이미 키가 있으면 서버는 기존 키를 그대로 사용합니다.

```sh
sh scripts/generate-keys.sh          # ./data/keys 에 키쌍 생성
```

## 3단계 — 컨테이너 실행

SSH에서:

```sh
cd /volume1/docker/tesla-fleet-api
sudo docker compose up -d --build
```

`unknown shorthand flag: 'd'` 오류가 나면 구버전 Docker 패키지(DSM 7.0~7.1)이므로
하이픈이 들어간 명령을 쓰세요. 동작은 동일합니다.

```sh
sudo docker-compose up -d --build
```

또는 Container Manager GUI → **프로젝트 → 생성** → 경로에 위 폴더 지정 → `docker-compose.yml` 자동 인식.

확인: 브라우저에서 `http://<NAS내부IP>:8080` 접속 → 상태 페이지가 보이면 성공.

> 8080 포트가 다른 서비스와 겹치면 `.env` 에 `HOST_PORT=9101` 처럼 원하는 포트를 지정하세요.
> 이 값은 아래 역방향 프록시의 **대상 포트**와 반드시 같아야 합니다.

## 4단계 — DSM 리버스 프록시로 HTTPS 연결

Tesla는 **`https://<도메인>` (443 포트)** 에서 공개키를 검증하므로 리버스 프록시가 필요합니다.

1. **제어판 → 로그인 포털 → 고급 → 역방향 프록시(Reverse Proxy) → 생성**
   - 원본(Source): HTTPS / 호스트 이름 `<내도메인>` / 포트 `443`
   - 대상(Destination): HTTP / `localhost` / 포트 `8080` (`.env` 의 `HOST_PORT` 와 동일하게)
2. **제어판 → 보안 → 인증서**: Let's Encrypt 인증서를 발급받아 해당 도메인에 연결
   - 서브도메인(`t.example.synology.me` 등)을 쓴다면 **인증서에 그 이름이 포함**되어야 합니다.
     인증서 발급 시 "주체 대체 이름"에 서브도메인을 추가하거나 별도 인증서를 발급하세요.
   - 발급 후 **인증서 설정**에서 해당 도메인에 인증서가 매핑되었는지 확인하세요.
3. 공유기에서 **443 포트 포워딩**을 NAS로 설정
4. 외부(휴대폰 LTE 등)에서 확인:

```
https://<내도메인>/.well-known/appspecific/com.tesla.3p.public-key.pem
```

PEM 텍스트(`-----BEGIN PUBLIC KEY-----`)가 보여야 합니다.

> DSM 웹 포털이 이미 443을 쓰고 있다면, 역방향 프록시 규칙이 우선 적용되므로 그대로 두면 됩니다. DSM 관리 포트(5001)와는 충돌하지 않습니다.

## 5단계 — 파트너(도메인) 등록 (최초 1회)

공개키가 외부에서 열리는 상태에서, 브라우저로 상태 페이지(`https://<내도메인>/`)에 접속해
**도메인 등록하기** 버튼을 누르세요. 결과가 바로 아래에 표시됩니다.
**등록 상태 확인** 버튼으로 Tesla에 저장된 공개키를 조회할 수 있습니다.

터미널을 선호한다면 아래와 동일합니다. (등록은 POST라 브라우저 주소창으로는 호출할 수 없습니다.)

```sh
curl -X POST https://<내도메인>/admin/register-partner
curl https://<내도메인>/admin/public-key-status
```

## 6단계 — Tesla 계정 로그인 (토큰 발급)

브라우저에서 `https://<내도메인>/auth/login` 접속 → Tesla 계정 로그인 → 권한 동의.
완료되면 토큰이 `data/tokens.json`에 저장되고 이후 자동 갱신됩니다.

## 사용 예시

```sh
# 차량 목록
curl https://<내도메인>/api/vehicles

# 차량 깨우기 (id는 위 목록의 "id" 값)
curl -X POST https://<내도메인>/api/vehicles/<id>/wake_up

# 차량 상태 (깨어 있어야 응답)
curl https://<내도메인>/api/vehicles/<id>/vehicle_data
```

## API 목록

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/` | 상태 페이지 |
| GET | `/control` | 차량 제어 페이지 (버튼) |
| GET | `/document` | API 문서 (전체 명령 목록) |
| GET | `/owner` | Owner API 연결 (조회·깨우기 비용 절감) |
| GET | `/s3xydocument` | S3XY Buttons 기능 정리 (참고 문서) |
| GET | `/speedcam` | 과속카메라 경고 페이지 (휴대폰 GPS) |
| GET | `/api/speedcam/db` | 과속카메라 좌표 DB (JSON) |
| GET | `/.well-known/appspecific/com.tesla.3p.public-key.pem` | Tesla 검증용 공개키 |
| GET | `/auth/login` | Tesla OAuth 로그인 시작 |
| GET | `/auth/callback` | OAuth 콜백 (Tesla가 호출) |
| POST | `/auth/logout` | 저장된 토큰 삭제 |
| POST | `/admin/register-partner` | 도메인 파트너 등록 |
| GET | `/admin/public-key-status` | Tesla에 등록된 공개키 확인 |
| GET | `/api/vehicles` | 차량 목록 |
| GET | `/api/vehicles/:id/vehicle_data` | 차량 상세 상태 |
| POST | `/api/vehicles/:id/wake_up` | 차량 깨우기 |
| POST | `/api/vehicles/:id/command/:command` | 차량 명령 (서명 프록시 경유) |
| POST | `/api/vehicles/:id/command/:command?wake=1` | 자고 있을 때만 깨운 뒤 자동 재시도 |
| GET | `/healthz` | 헬스체크 |

`/.well-known/...`, `/auth/callback`, `/healthz` 를 제외한 모든 경로는 API 키가 필요합니다.

## 7단계 — 차량 명령 (잠금/공조/충전)

문 잠금이나 공조 같은 **명령**은 Tesla가 개인키 서명을 요구합니다.
`docker-compose.yml` 에 포함된 `tesla-http-proxy`
([Tesla 공식 vehicle-command](https://github.com/teslamotors/vehicle-command))가 이 서명을 담당합니다.

프록시는 `data/keys/private-key.pem` 을 그대로 사용하므로 키 설정은 필요 없습니다.

서버는 도커 내부 네트워크(`https://tesla-http-proxy:4443`)로 프록시에 접근합니다.
`.env` 의 `PROXY_HOST_PORT`(기본 9102)로 호스트에도 포트를 열 수 있는데, 이는 직접 확인·디버깅용입니다.

> **이 포트에는 역방향 프록시나 공유기 포트포워딩을 연결하지 마세요.**
> 프록시에는 이 서버의 API 키 인증이 적용되지 않고 Tesla 액세스 토큰만으로 명령을 받습니다.
> 외부에 노출할 이유가 없으며, 필요 없다면 `docker-compose.yml` 에서 `ports` 를 지워도 정상 동작합니다.

### 가상 키 등록 (차량마다 한 번)

Tesla 앱(4.27.3 이상)이 설치된 휴대폰에서 아래 링크를 열고 차량에서 승인하세요.

```
https://tesla.com/_ak/<내도메인>
```

이 절차를 건너뛰면 명령이 권한 오류로 실패합니다. 조회 기능에는 영향이 없습니다.

### 차량 지정 방법

차량은 아래 넷 중 아무거나로 지정할 수 있습니다. 서버가 내부적으로 VIN 으로 변환합니다.

| 방식 | 예 |
|---|---|
| **별칭** (`.env` 에서 정의) | `3`, `X` |
| 차량 이름 (Tesla 앱에서 정한 이름) | `내차`, `세컨드` |
| 차량 ID | `1234567890123456` |
| VIN | `5YJ3E1EA7HF000001` |

별칭은 `.env` 에 `이름=VIN` 을 쉼표로 나열해 정의합니다.

```
VEHICLE_ALIASES=3=5YJ3E1EA7HF000001,X=7SAXCBE67NF000001
```

```sh
curl -X POST -H "X-API-Key: <API_KEY>" \
  https://<내도메인>/api/vehicles/3/command/door_lock
```

대소문자는 구분하지 않습니다. 현재 등록된 별칭은 상태 페이지에서 확인할 수 있습니다.

> 차량 이름은 첫 조회 때 Tesla 목록에서 읽어 캐시합니다.
> Tesla 앱에서 이름을 바꿨다면 컨테이너를 재시작해야 반영됩니다.

### 잠든 차량 자동 처리 (`?wake=1`)

명령 URL 뒤에 `?wake=1` 을 붙이면, **차량이 자고 있어 명령이 거부된 경우에만** 서버가 깨우고
온라인이 되는 즉시 재시도합니다.

| 차량 상태 | 동작 |
|---|---|
| 깨어 있음 | 바로 실행 — 추가 호출도 대기도 없음 |
| 자고 있음 | 깨우기 → 2초 간격으로 온라인 확인 → 재시도 |
| 제한 시간 초과 | 원래 오류를 그대로 반환 (기본 30초, `.env` 의 `WAKE_TIMEOUT_SECONDS`) |

```sh
curl -X POST -H "X-API-Key: <API_KEY>" \
  "https://<내도메인>/api/vehicles/3/command/door_unlock?wake=1"
```

덕분에 iOS 단축어에서 상태를 먼저 조회해 분기할 필요가 없습니다. 동작 하나면 충분합니다.
제어 페이지의 버튼도 이 방식을 씁니다.

### 사용법 — 제어 페이지 (휴대폰 권장)

```
https://<내도메인>/control
```

차량별로 아래 버튼이 나옵니다. 휴대폰 홈 화면에 추가해 두면 앱처럼 쓸 수 있습니다.
문 열기는 확인창을 한 번 거칩니다.

깨우기 · 문 열기 · 문 잠금 · 공조 켜기/끄기 · 전조등 · 경적 ·
액세서리 전원 유지/해제 · 저전력 모드 켜기/끄기

`enable` 같은 값을 받는 토글 명령은 켜기·끄기를 각각 버튼으로 두고 해당 JSON 본문을 보냅니다.

> 명령은 `POST` 전용이라 **주소창에 명령 URL을 직접 입력하면 `Cannot GET` 이 납니다.**
> 브라우저와 메신저가 링크를 미리 열어보는 경우가 있어, GET 으로 열어두면
> 링크를 스치기만 해도 차 문이 열릴 수 있습니다. 그래서 버튼 방식으로 제공합니다.

### 사용법 — 도우미 스크립트

NAS에서는 `scripts/cmd.sh` 가 API 키와 포트를 `.env`(또는 `data/api-key.txt`)에서 읽어
대신 호출해 줍니다. 키를 직접 입력할 일이 없습니다.

```sh
./scripts/cmd.sh <차량(별칭/이름/ID/VIN)> <명령> [JSON 본문]
```

```sh
./scripts/cmd.sh 3 wake                        # 깨우기
./scripts/cmd.sh 3 door_unlock                 # 문 열기
./scripts/cmd.sh 3 door_lock                   # 문 잠그기
./scripts/cmd.sh X set_charge_limit '{"percent":80}'
```

`wake` 는 서명이 필요 없는 `wake_up` 엔드포인트로, 나머지는 서명 프록시로 전달됩니다.

### 사용법 — 직접 호출

```sh
# 문 잠금
curl -X POST -H "X-API-Key: <API_KEY>" \
  https://<내도메인>/api/vehicles/<차량>/command/door_lock

# 충전 한도 80%
curl -X POST -H "X-API-Key: <API_KEY>" -H "Content-Type: application/json" \
  -d '{"percent":80}' \
  https://<내도메인>/api/vehicles/<차량>/command/set_charge_limit
```

### 전체 명령 목록

**81개 명령**과 각 명령의 파라미터를 문서 페이지에서 확인할 수 있습니다. 검색창으로 걸러볼 수 있습니다.

```
https://<내도메인>/document
```

명령은 전달 경로가 두 가지이며, 문서에 배지로 표시됩니다.

| 배지 | 개수 | 전달 경로 |
|---|---|---|
| **서명** | 69 | 서명 프록시가 개인키로 서명해 전송. 2021년 이후 차량의 정식 경로 |
| **직접** | 12 | 프록시가 구현하지 않은 명령이라 Fleet API 로 서명 없이 전달. 차량이 서명을 요구하면 Tesla가 거부할 수 있음 |

"서명" 목록은 `vehicle-command v0.4.1` 소스에서 추출했으므로 파라미터 이름과 필수 여부가
프록시의 실제 동작과 일치합니다. 분류는 도어·트렁크·창문(9), 공조·시트(12), 충전(15),
보안·접근 제한(12), 미디어(9), 기타·차량 관리(12), 프록시 미지원(12) 입니다.

> 프록시는 모르는 명령을 받으면 `invalid_command`(400)로 거부하고 전달하지 않습니다.
> 그래서 "직접" 명령은 서버가 프록시를 건너뛰고 Fleet API 로 보냅니다.

자주 쓰는 명령: `door_lock`, `door_unlock`, `auto_conditioning_start`, `auto_conditioning_stop`,
`set_temps`, `charge_start`, `charge_stop`, `set_charge_limit`, `flash_lights`, `honk_horn`.

### 명령이 실패할 때

| 증상 | 원인 |
|---|---|
| `프록시 인증서를 찾을 수 없습니다` | `tesla-http-proxy` 컨테이너 미실행 → `docker-compose ps` 확인 |
| 권한/서명 오류 | 가상 키 미등록 → 위 `tesla.com/_ak/...` 링크로 등록 |
| 응답 시간 초과 | 차량 절전 상태 → `wake_up` 후 재시도 |
| `unauthorized` | 개발자 포털에서 `vehicle_cmds` 권한 미선택 → 권한 추가 후 재로그인 |

## 8단계 — Owner API 연결 (선택, 비용 절감)

Fleet API 는 요청마다 과금됩니다. 월 $10 크레딧은 Tesla 문서 기준
*데이터 스트리밍 + 하루 명령 100회 + 차량 2대 하루 깨우기 2회* 를 덮으므로,
크레딧을 소진시키는 것은 보통 **명령이 아니라 잦은 상태 조회·깨우기** 입니다.

Owner API(Tesla 공식 앱이 쓰는 `ownerapi` 클라이언트)를 연결하면
**조회·깨우기·상태 폴링이 그쪽으로 나가고, 과금 대상인 Fleet API 는 명령에만 사용**됩니다.

| 기능 | 연결 전 | 연결 후 |
|---|---|---|
| 차량 목록 (`/api/vehicles`) | Fleet (과금) | Owner (무료) |
| 차량 상태 조회 | Fleet (과금) | Owner (무료) |
| 깨우기 · 온라인 폴링 | Fleet (과금) | Owner (무료) |
| 명령 (문 잠금 등) | Fleet | Fleet (서명 필요, 변경 없음) |

연결하면 **Fleet API 로 나가는 것은 명령뿐**입니다.
GET 요청도 "데이터" 범주로 과금되므로, 제어 페이지를 열 때마다 호출되는
차량 목록까지 Owner 로 돌립니다.

> **Owner API 는 비공식 경로입니다.** Tesla 가 예고 없이 막을 수 있고 2026년에 여러 번
> 조여졌습니다. 차단(401/403)되거나 오류가 나면 서버가 **자동으로 Fleet API 로 되돌아가므로**
> 기능이 멈추지는 않습니다. 응답의 `X-Data-Source` 헤더로 어느 쪽을 썼는지 확인할 수 있습니다.

### 연결 방법

```
https://<내도메인>/owner
```

**아이폰이 아니라 컴퓨터 브라우저에서** 진행하세요. 로그인 후 Tesla 는
`tesla://auth/callback?code=…` 로 이동시키는데, 아이폰에서는 Tesla 앱이 이 주소를
가로채 버려 코드를 볼 수 없습니다.

1. 브라우저 개발자 도구 → **Network** 탭 → *Preserve log* 체크
2. 페이지에 표시된 authorize 주소를 열고 Tesla 계정으로 로그인
3. "페이지를 열 수 없습니다" / `scheme does not have a registered handler` 오류가 나면 정상입니다.
4. `code` 를 가져옵니다. **화면에 보이는 글자를 드래그해 복사하면 안 됩니다** —
   개발자 도구가 긴 주소를 `…` 로 줄여 표시해 뒷부분이 잘립니다. 둘 중 하나를 쓰세요.
   - **Network 탭** → `authorize?client_id=…` 항목 → **Headers → Response Headers → `location`**
     (잘리지 않은 원본이라 가장 확실)
   - **Console 탭** → 파란색 `tesla://…` 링크 **우클릭 → 링크 주소 복사**
5. 페이지의 입력칸에 붙여넣고 **연결하기**

`…` 가 섞인 값을 넣으면 서버가 잘린 주소임을 알려줍니다.

`invalid_auth_code` 가 나오면 code 가 만료되었거나 이미 사용된 것입니다.
페이지의 **↻ 새 로그인 세션으로 다시 시작** 을 눌러 새 주소를 받은 뒤 다시 로그인하세요.
code 는 발급 당시의 `code_verifier` 와만 짝이 맞으므로, 오래된 창에 떠 있는 주소를
재사용하면 실패합니다.

토큰은 `data/owner-tokens.json` 에 저장되고 자동 갱신됩니다.
연결 해제는 같은 페이지의 **연결 해제** 버튼입니다.

### 구현 메모

- 2026-06 부터 `auth.tesla.com` 과 `owner-api` 는 **HTTP/2 만** 받습니다.
  Node 의 기본 `fetch` 는 HTTP/1.1 이라 `node:http2` 로 직접 요청합니다.
- 차량 목록은 `/api/1/products` 를 씁니다. `/api/1/vehicles` 는 2026년부터
  `412 only available on fleetapi` 로 막혔습니다.
- `vehicle_data` 는 `endpoints` 필터를 붙여 호출합니다. 필터 없이 부르면 차량 화면에
  "타사 앱이 실시간 위치 요청 중" 경고가 상시 표시됩니다.

## 사용량·요금 확인

상태 페이지(`https://<내도메인>/`)에 **이번 달 API 사용량** 표가 있습니다.
Fleet 로 나간 요청 수와 예상 요금, Owner 로 빠져 절약한 금액을 함께 보여줍니다.

```
GET  /api/usage         지난달 이전 기록까지 JSON 으로
POST /api/usage/reset   기록 초기화
```

### 단가

개발자 포털 → **청구 및 사용량** 의 "범주별 비용" 에서 역산한 값입니다.

| 종류 | 건당 | 비고 |
|---|---|---|
| 명령 | ₩1.4 | 문 잠금·공조 등 |
| 조회 | ₩2.7 | `vehicle_data` 등 |
| **깨우기** | **₩25** | **명령의 약 18배 — 가장 비쌉니다** |

깨우기가 압도적으로 비싸므로, Owner API 연결의 절감 효과 대부분은 여기서 나옵니다.
단가가 바뀌면 `.env` 의 `PRICE_COMMAND` / `PRICE_DATA` / `PRICE_WAKE` 로 조정하세요.

> 서버가 직접 센 값이라 Tesla 청구서와 완전히 같지는 않을 수 있습니다.
> 정확한 청구액은 [개발자 포털](https://developer.tesla.com)에서 확인하세요.

## 접근 제어 (API 키)

서버는 인터넷에 노출되므로 아래 세 경로를 제외한 **모든 요청에 API 키를 요구**합니다.
이 세 경로는 Tesla가 직접 호출하거나 상태 확인용이라 열려 있어야 합니다.

- `/.well-known/appspecific/com.tesla.3p.public-key.pem` — Tesla가 공개키를 가져감
- `/auth/callback` — Tesla가 로그인 후 브라우저를 되돌림 (`state` 값으로 별도 검증)
- `/healthz` — 헬스체크

### 키 확인

`.env` 의 `API_KEY` 를 비워두면 첫 실행 시 자동 생성됩니다.

```sh
sudo docker exec tesla-fleet-api cat /data/api-key.txt
```

컨테이너 로그(`docker-compose logs`)에도 접속용 주소가 함께 출력됩니다.

### 사용법

**브라우저** — 아래 주소로 한 번 접속하면 쿠키가 저장되어 이후에는 그냥 도메인만 입력하면 됩니다.
키는 주소창에 남지 않도록 접속 직후 제거됩니다.

```
https://<내도메인>/?key=<API_KEY>
```

**터미널** — `X-API-Key` 헤더를 함께 보냅니다.

```sh
curl -H "X-API-Key: <API_KEY>" https://<내도메인>/api/vehicles
```

키를 바꾸려면 `.env` 의 `API_KEY` 에 새 값을 넣고 `docker-compose up -d --force-recreate` 하세요.
(자동 생성된 키를 새로 만들려면 `data/api-key.txt` 를 지우고 재시작하면 됩니다.)

## 시리 단축어 — 테슬라로 보내

아이폰에서 복사한 주소를 Xp 내비게이션으로 보냅니다. 단축어 이름은 **테슬라로 보내** 입니다.

1. **클립보드 가져오기** (Get Clipboard)
2. **URL 내용 가져오기** (Get Contents of URL)
   - 방법: `POST`
   - URL: `https://t.kwakhome.com/bot/xp/nav`
   - 헤더: `X-API-Key` = `<SIRI 키>`
   - 요청 본문: 클립보드 텍스트
3. **텍스트 말하기** (Speak Text) — 위 단계의 결과

`<SIRI 키>` 는 서버 `.env` 의 `SIRI_API_KEY` 입니다. 이 키는 `/bot/xp/say`, `/bot/xp/summary`, `/bot/xp/nav` 만 허용하고, 그 외 경로는 403 입니다. 전체 `API_KEY` 로도 같은 주소를 호출할 수 있습니다.

본문은 주소 그대로 보내면 됩니다. 비어 있으면 `복사된 주소가 없어요`, 성공하면 `Xp 내비에 “…” 보냈어요` 라고 답합니다. 차에 보내지 않고 확인할 때는 `?dry=1`, 주소창에서는 `GET /bot/xp/nav?q=주소` 도 됩니다. 카카오맵 공유 문구(`[카카오맵] 장소명 https://kko.to/…`)도 지원합니다. 주소나 링크 없이 장소 이름만 보내도 됩니다. 지번 주소는 건물 이름과 도로명으로 다듬어 보내고, 전화번호는 빼며, `.env` 의 `KAKAO_REST_API_KEY` 가 있으면 카카오 공식 주소 검색을 먼저 씁니다.

## 보안 주의사항

- `data/` 폴더(개인키, 토큰, API 키)는 절대 git에 커밋하거나 외부에 공유하지 마세요.
- API 키가 유출되면 차량 위치 조회와 깨우기가 가능해집니다. 유출이 의심되면 즉시 교체하세요.

## 문제 해결

| 증상 | 원인/해결 |
|---|---|
| 파트너 등록 시 412/424 오류 | 공개키 URL이 외부에서 안 열림 → 4단계(포트포워딩·인증서) 재확인 |
| 공개키 URL이 404 | 리버스 프록시가 `/.well-known/` 경로를 가로채는 경우 → DSM 규칙 확인 |
| `login_required` 오류 | 토큰 만료/폐기 → `/auth/login` 재로그인 |
| `vehicle unavailable` | 차량이 슬립 상태 → `wake_up` 후 수 초 뒤 재시도 |
| 콜백에서 redirect_uri 오류 | 개발자 포털의 Redirect URI가 `https://<도메인>/auth/callback`과 정확히 일치하는지 확인 |
| 도메인을 바꿨더니 인증 실패 | 개발자 포털의 출처 URL·리디렉션 URI, `.env` 의 `TESLA_DOMAIN`, 인증서, 역방향 프록시 4곳을 모두 새 도메인으로 맞춰야 합니다 |
| 502 Bad Gateway | 역방향 프록시의 대상 포트와 `.env` 의 `HOST_PORT` 불일치 → 두 값을 동일하게 |
| `unknown shorthand flag: 'd'` | 구버전 Docker 패키지 → `docker compose` 대신 `docker-compose` 사용 |
| `Bind mount failed: ... /data does not exist` | 프로젝트 폴더에서 `mkdir -p data` 실행 후 다시 기동 |

## S3XY Buttons 기능 정리 (`/s3xydocument`)

[Enhance Auto](https://www.enhauto.com/pages/buttons-functions) 의 S3XY Buttons 가
차종·연식별로 지원하는 기능을 한국어로 정리한 참고 문서입니다. **이 서버의 Fleet API 기능과는
무관**하며, 차 안에서 무엇을 버튼에 걸 수 있는지 찾아보기 위한 용도입니다.

수록 차종은 **Model 3 (2018–2020)** 과 **Model X (2021+ Plaid/LR)** 두 가지입니다.
기능 목록과 순서는 두 차종이 완전히 같고 **지원 여부만 다릅니다**. 전체 23개 분류 173개 기능 중
Model 3 는 140개, Model X 는 142개를 지원합니다.

페이지 위쪽에서 차종을 고르면 지원 여부(✓/✗)와 차종별 조건이 그 자리에서 바뀝니다.
검색창으로 기능을 찾을 수 있고, "지원되는 기능만 보기" 를 켜면 미지원 항목이 숨겨집니다.

내용은 `src/s3xy.js` 에 있습니다. 원본 페이지는 차종·연식을 고른 뒤에야 지원 여부를 보여 주고
목록을 자바스크립트로 그리기 때문에 자동으로 가져올 수 없어, 두 차종의 페이지를 PDF 로 받아
표를 그대로 옮겨 적었습니다.

```js
export const VEHICLES = [
  { id: 'model3-2018-2020', name: 'Model 3', year: '2018–2020', source: '...' },
  { id: 'modelx-2021-plaid-lr', name: 'Model X', year: '2021+ Plaid / Long Range', source: '...' },
];

export const CATEGORIES = [
  {
    title: '시트 열선 (Heated Seats)',
    desc: '분류 전체에 붙는 설명 (선택)',
    vehicles: { [M3]: '분류 전체에 붙는 차종별 안내 (선택)' },
    functions: [
      {
        name: 'Toggle Front Left',          // 원문 기능 이름
        ko: '앞 좌측 전환',                   // 한국어 이름
        desc: '한국어 설명 (선택)',
        vehicles: { [MX]: 'Gen2 커맨더 필요' }, // 차종별 추가 조건 (선택)
        support: { [M3]: true, [MX]: true },  // 차종별 지원 여부
      },
    ],
  },
];
```

차종을 추가하려면 `VEHICLES` 에 항목을 하나 더 넣고, 각 기능의 `support` 에 그 차종의
지원 여부를 채우면 됩니다. `supportedCount(vehicleId)` 로 차종별 지원 기능 수를 셀 수 있습니다.

## 과속카메라 경고 (`/speedcam`)

휴대폰을 차에 거치하고 브라우저로 여는 과속카메라 경고 화면입니다. 안드로이드·아이폰
모두 동작하며 앱 설치가 필요 없습니다. **Tesla API 와 무관**하게 휴대폰 GPS 만 씁니다.

- 현재 속도를 크게 표시하고, 전방 700m 이내 · 진행 방향 ±45° 의 카메라를 검사합니다.
- **제한속도 +9 km/h 이상일 때만** 차임(띵 띵 띵)이 울립니다. 음성 안내는 없습니다.
  같은 카메라는 10초에 한 번만 다시 울립니다.
- 판정은 전부 브라우저 안에서 돌고 카메라 DB 도 기기에 캐시되므로, 주행 중
  서버·인터넷이 끊겨도 계속 동작합니다. 화면 꺼짐도 자동으로 막습니다.
- 처음 열면 **시작** 버튼을 눌러야 합니다 (브라우저가 소리·위치 권한을 요구하기 때문).
- `?demo=1` 을 붙이면 GPS 없이 가짜 주행으로 경고 동작을 확인할 수 있습니다.

### 카메라 데이터 반입

서버에는 테스트용 샘플 6개만 들어 있습니다. 실제 데이터는 경찰청 공공데이터로 채웁니다.

1. [공공데이터포털](https://www.data.go.kr)에서 **"전국 무인교통단속카메라 표준데이터"** 를
   검색해 CSV 를 내려받습니다 (무료, 로그인만 필요).
2. CSV 를 NAS 의 프로젝트 폴더에 올린 뒤:

   ```bash
   node scripts/import-speedcam.js 내려받은파일.csv data/speedcam.json
   ```

   인코딩(EUC-KR/UTF-8)은 자동 인식하고, 제한속도가 있는 카메라만 추려 담습니다.
   신호 전용 카메라와 좌표 오류 행은 제외됩니다.
3. 서버 재시작 없이 페이지 새로고침만 하면 반영됩니다.

참고: GPS 속도는 실제 속도에 가깝고 차량 계기판은 그보다 약간 높게 표시되므로,
계기판 기준으로는 경고가 조금 더 일찍 울리는 셈입니다.
