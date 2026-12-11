import crypto from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import { config, assertConfigured, redirectUri } from './config.js';
import { ensureApiKey, getApiKey, requireApiKey } from './auth.js';
import { COMMON_COMMANDS, proxyReady, sendCommand } from './commands.js';
import { renderDocument } from './document.js';
import { renderS3xyDocument } from './s3xyDocument.js';
import { renderSpeedcam, loadCameraDb } from './speedcam.js';
import {
  authorizeUrl as ownerAuthorizeUrl,
  exchangeCode as ownerExchangeCode,
  extractCode,
  extractState,
  looksTruncated,
  newPkce,
} from './ownerApi.js';
import { clearOwnerTokens, ownerLinked, saveOwnerTokens } from './ownerStore.js';
import { readVehicleData, readVehicleList, requestWake } from './reads.js';
import { clearUsage, monthKey, snapshot } from './usage.js';
import { aliasEntries, resolveVehicle } from './vehicles.js';
import {
  readDay,
  readEvents,
  readLatest,
  renderCanlogPage,
  saveCanlog,
  saveEvents,
} from './canlog.js';
import { ensureKeys, publicKeyPath } from './keys.js';
import { botRouter } from './bot.js';
import { registerTelemetryRoutes } from './telemetry.js';
import { loadTokens, clearTokens } from './tokenStore.js';
import {
  buildAuthorizeUrl,
  exchangeCode,
  fleetFetch,
  registerPartnerAccount,
  checkPartnerPublicKey,
} from './tesla.js';

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// 공개키·콜백·헬스체크를 제외한 모든 경로에 API 키를 요구합니다.
ensureApiKey();
app.use(requireApiKey);

// OAuth CSRF 방지용 state 저장 (10분 유효)
const pendingStates = new Map();
function issueState() {
  const state = crypto.randomBytes(16).toString('hex');
  pendingStates.set(state, Date.now() + 10 * 60 * 1000);
  return state;
}
function consumeState(state) {
  const exp = pendingStates.get(state);
  pendingStates.delete(state);
  return exp !== undefined && Date.now() < exp;
}

// ---------- Tesla 공개키 호스팅 ----------
// Tesla가 https://<도메인>/.well-known/appspecific/com.tesla.3p.public-key.pem 을 검증합니다.
app.get('/.well-known/appspecific/com.tesla.3p.public-key.pem', (_req, res) => {
  if (!fs.existsSync(publicKeyPath)) {
    return res.status(500).send('공개키를 찾을 수 없습니다. 컨테이너 로그를 확인하세요.');
  }
  // text/plain 으로 내려야 iOS Safari가 구성 프로파일 설치로 오인하지 않고
  // 브라우저에서 바로 내용을 확인할 수 있습니다. Tesla는 본문만 읽습니다.
  res.type('text/plain; charset=utf-8').send(fs.readFileSync(publicKeyPath, 'utf8'));
});

// ---------- 상태 페이지 ----------
app.get('/', (_req, res) => {
  const missing = assertConfigured();
  const tokens = loadTokens();
  const keyExists = fs.existsSync(publicKeyPath);
  const domain = config.domain || '(미설정)';
  res.type('html').send(`<!doctype html>
<meta charset="utf-8">
<title>Tesla Fleet API 서버</title>
<style>body{font-family:sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.6}
code{background:#eee;padding:2px 6px;border-radius:4px}li{margin:6px 0}
button{font-size:15px;padding:8px 16px;border-radius:6px;border:1px solid #888;
background:#3457d5;color:#fff;cursor:pointer}button:disabled{opacity:.6;cursor:default}
pre{background:#f4f4f4;padding:10px;border-radius:6px;overflow-x:auto;white-space:pre-wrap}
table.usage{border-collapse:collapse;font-size:15px;margin:8px 0}
table.usage th,table.usage td{padding:6px 14px 6px 0;text-align:left}
table.usage .num{text-align:right;padding-right:0;padding-left:18px}
table.usage tr.total td{border-top:1px solid #ccc}
.muted{opacity:.6;font-size:.85em;font-weight:normal}</style>
<h1>Tesla Fleet API 서버</h1>
<ul>
  <li>환경변수: ${missing.length ? `❌ 누락 — ${missing.join(', ')}` : '✅ 설정됨'}</li>
  <li>공개키 파일: ${keyExists ? '✅ 자동 생성됨' : '❌ 없음 — 컨테이너 로그 확인 필요'}</li>
  <li>Tesla 계정 토큰: ${tokens ? '✅ 발급됨' : '❌ 없음'}</li>
  <li>명령 서명 프록시: ${proxyReady() ? '✅ 준비됨' : '❌ 미실행 (명령 불가, 조회는 가능)'}</li>
  <li>Owner API: ${ownerLinked() ? '✅ 연결됨 — 조회·깨우기가 Fleet API 요금 없이 나갑니다' : '❌ 미연결 — 조회·깨우기도 Fleet API 사용'} (<a href="/owner">설정</a>)</li>
  <li>리전: <code>${config.region}</code> / 도메인: <code>${domain}</code></li>
</ul>
<h2>설정 순서</h2>
<ol>
  <li>외부에서 공개키가 열리는지 확인:
      <code>https://${domain}/.well-known/appspecific/com.tesla.3p.public-key.pem</code>
      (<a href="/.well-known/appspecific/com.tesla.3p.public-key.pem">내부에서 열기</a>)</li>
  <li>도메인을 Tesla에 등록 (최초 1회):<br>
      <button id="reg">도메인 등록하기</button>
      <button id="chk">등록 상태 확인</button>
      <pre id="out" hidden></pre></li>
  <li><a href="/auth/login">Tesla 계정 로그인</a> — 사용자 토큰 발급</li>
  <li><a href="/api/vehicles">차량 목록 조회</a></li>
</ol>
<p><a href="/control"><strong>차량 제어 페이지 →</strong></a> &nbsp; <a href="/document"><strong>API 문서 →</strong></a> &nbsp; <a href="/s3xydocument">S3XY Buttons 기능 →</a> &nbsp; <a href="/speedcam">과속카메라 경고 →</a> &nbsp; <a href="/canlog">T-2CAN 로그 →</a><br>
휴대폰에서 북마크해 두면 버튼으로 문 열기·공조를 바로 실행할 수 있습니다.</p>
<h2>차량 명령</h2>
<p>명령을 보내려면 차량에 <strong>가상 키</strong>가 등록되어 있어야 합니다.
Tesla 앱이 설치된 휴대폰에서 아래 링크를 열고 차량에서 승인하세요. 차량마다 한 번씩 필요합니다.</p>
<pre>https://tesla.com/_ak/${domain}</pre>
<p>차량은 <strong>별칭·차량 이름·차량 ID·VIN</strong> 중 아무거나로 지정할 수 있습니다.
${
  aliasEntries().length
    ? `현재 별칭: ${aliasEntries().map(([n, v]) => `<code>${n}</code> → ${v}`).join(', ')}`
    : '별칭을 쓰려면 <code>.env</code> 에 <code>VEHICLE_ALIASES=3=VIN1,X=VIN2</code> 형식으로 추가하세요.'
}</p>
<p>등록 후에는 아래처럼 호출합니다. 자주 쓰는 명령:
${COMMON_COMMANDS.map(([c, label]) => `<code>${c}</code>(${label})`).join(', ')}</p>
<pre>curl -X POST -H "X-API-Key: ${getApiKey()}" \\
  https://${domain}/api/vehicles/&lt;차량ID&gt;/command/door_lock

curl -X POST -H "X-API-Key: ${getApiKey()}" -H "Content-Type: application/json" \\
  -d '{"percent":80}' \\
  https://${domain}/api/vehicles/&lt;차량ID&gt;/command/set_charge_limit</pre>

<h2>이번 달 API 사용량 <span style="font-size:14px;font-weight:normal">(${monthKey()})</span></h2>
<p>Fleet API 는 요청마다 과금됩니다. Owner API 로 나간 것은 요금이 붙지 않습니다.
서버가 직접 센 값이라 Tesla 청구서와 소수점까지 같지는 않지만, 어느 쪽이 얼마나 쓰이는지
바로 알 수 있습니다.</p>
${usageTable()}
<p><a href="/api/usage">전체 기록 (JSON)</a> — 지난달 이전까지 함께 볼 수 있습니다.</p>

<h2>터미널에서 호출하기</h2>
<p>이 페이지는 API 키로 보호됩니다. 브라우저는 쿠키로 유지되지만,
터미널에서는 헤더를 함께 보내야 합니다.</p>
<pre>curl -H "X-API-Key: ${getApiKey()}" https://${domain}/api/vehicles</pre>
<p>다른 기기의 브라우저에서 열 때는 아래 주소로 한 번 접속하세요.</p>
<pre>https://${domain}/?key=${getApiKey()}</pre>
<script>
const out = document.getElementById('out');
async function call(method, url, btn) {
  const buttons = document.querySelectorAll('button');
  buttons.forEach(b => b.disabled = true);
  out.hidden = false;
  out.textContent = '요청 중...';
  try {
    const res = await fetch(url, { method });
    const text = await res.text();
    let body = text;
    try { body = JSON.stringify(JSON.parse(text), null, 2); } catch {}
    out.textContent = 'HTTP ' + res.status + '\\n\\n' + body;
  } catch (e) {
    out.textContent = '요청 실패: ' + e.message;
  } finally {
    buttons.forEach(b => b.disabled = false);
  }
}
document.getElementById('reg').onclick = () => call('POST', '/admin/register-partner');
document.getElementById('chk').onclick = () => call('GET', '/admin/public-key-status');
</script>`);
});

// ---------- OAuth ----------
app.get('/auth/login', (_req, res) => {
  const missing = assertConfigured();
  if (missing.length) {
    return res.status(500).send(`환경변수 누락: ${missing.join(', ')}`);
  }
  res.redirect(buildAuthorizeUrl(issueState()));
});

app.get('/auth/callback', async (req, res) => {
  const { code, state, error, error_description } = req.query;
  if (error) {
    return res.status(400).send(`Tesla 인증 실패: ${error} ${error_description ?? ''}`);
  }
  if (!code || !consumeState(String(state))) {
    return res.status(400).send('잘못된 요청입니다 (code/state 오류). /auth/login 부터 다시 시도하세요.');
  }
  try {
    await exchangeCode(String(code));
    res.redirect('/');
  } catch (e) {
    res.status(500).send(`토큰 교환 실패: ${e.message}`);
  }
});

app.post('/auth/logout', (_req, res) => {
  clearTokens();
  res.json({ ok: true });
});

// ---------- 관리 ----------
app.post('/admin/register-partner', async (_req, res) => {
  try {
    const result = await registerPartnerAccount();
    res.status(result.status).json(result.body);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/admin/public-key-status', async (_req, res) => {
  try {
    const result = await checkPartnerPublicKey();
    res.status(result.status).json(result.body);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


// ---------- Owner API 연결 (조회·깨우기 비용 절감용) ----------
// tesla://auth/callback 은 브라우저가 열 수 없는 커스텀 스킴이라, 콜백을 서버가 직접
// 받을 수 없습니다. 로그인 후 이동하려던 주소를 사용자가 붙여넣는 방식으로 처리합니다.
const pkceFile = () => `${config.dataDir}/owner-pkce.json`;

function savePkce(pkce) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(pkceFile(), JSON.stringify({ ...pkce, created: Date.now() }), { mode: 0o600 });
}

function takePkce() {
  try {
    const saved = JSON.parse(fs.readFileSync(pkceFile(), 'utf8'));
    // 로그인은 보통 몇 분 안에 끝납니다. 30분이 지나면 무효로 봅니다.
    if (Date.now() - saved.created > 30 * 60 * 1000) return null;
    return saved;
  } catch {
    return null;
  }
}

// PKCE 는 로그인을 시작할 때만 새로 만듭니다.
// 오류 화면을 다시 그릴 때마다 새로 만들면, 이미 받아 둔 code 와 verifier 가 어긋나
// 재시도가 무조건 실패합니다(code 는 발급 당시의 verifier 와만 짝이 맞습니다).
function currentPkce({ force = false } = {}) {
  if (!force) {
    const saved = takePkce();
    if (saved) return saved;
  }
  const pkce = newPkce();
  savePkce(pkce);
  return pkce;
}

function ownerPage({ message = '', error = '', pkce = currentPkce() } = {}) {
  const linked = ownerLinked();
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Owner API 연결</title>
<style>
:root{color-scheme:light dark}
body{font-family:-apple-system,sans-serif;max-width:760px;margin:0 auto;padding:20px;line-height:1.6}
code{background:#8882;padding:2px 5px;border-radius:4px;font-size:.9em}
pre{background:#8881;padding:12px;border-radius:8px;overflow-x:auto;font-size:13px;white-space:pre-wrap;word-break:break-all}
textarea{width:100%;min-height:90px;font-size:14px;padding:10px;border-radius:8px;
border:1px solid #8886;background:transparent;color:inherit}
button{font-size:16px;padding:12px 20px;border-radius:8px;border:1px solid #888;
background:#3457d5;color:#fff;margin-top:8px}
.ok{border-left:3px solid #3a7d3a;background:#3a7d3a18;padding:10px 14px;border-radius:4px}
.bad{border-left:3px solid #d05050;background:#d0505018;padding:10px 14px;border-radius:4px}
.note{border-left:3px solid #e0a030;background:#e0a03018;padding:10px 14px;border-radius:4px}
.muted{opacity:.7;font-size:.9em}
ol li{margin:10px 0}
</style>
<h1>Owner API 연결</h1>
<p><a href="/">← 상태 페이지</a></p>
${message ? `<p class="ok">${message}</p>` : ''}
${error ? `<p class="bad">${error}</p>` : ''}
<p>연결 상태: <strong>${linked ? '✅ 연결됨' : '❌ 미연결'}</strong>
${linked ? '— 차량 조회와 깨우기가 Owner API 로 나갑니다 (Fleet API 요금 없음).' : '— 지금은 모든 요청이 Fleet API 로 나갑니다.'}</p>

<div class="note"><strong>Owner API 는 Tesla 공식 앱의 비공개 경로입니다.</strong>
Tesla 가 예고 없이 막을 수 있고 2026년 들어 여러 번 조여졌습니다. 막히면 서버가 자동으로
Fleet API 로 되돌아가므로 기능이 멈추지는 않습니다. 명령(문 잠금 등)은 서명이 필요해
항상 Fleet API 를 씁니다.</div>

<h2>연결 방법</h2>
<div class="note"><strong>아이폰이 아니라 컴퓨터 브라우저에서 진행하세요.</strong>
로그인 후 Tesla 는 <code>tesla://auth/callback?code=…</code> 로 이동시키는데,
아이폰에서는 Tesla 앱이 이 주소를 가로채 버려 코드를 볼 수 없습니다.</div>
<ol>
  <li><strong>브라우저 개발자 도구를 먼저 엽니다.</strong>
      Chrome: <code>⌥⌘I</code> → Network 탭 → <em>Preserve log</em> 체크.
      Safari: 설정에서 개발자용 메뉴를 켠 뒤 <code>⌥⌘I</code> → 네트워크.</li>
  <li>아래 주소를 같은 창에서 열고 Tesla 계정으로 로그인합니다.
      <pre>${ownerAuthorizeUrl(pkce)}</pre>
      <a href="${ownerAuthorizeUrl(pkce)}">이 링크로 열기</a></li>
  <li>로그인이 끝나면 "페이지를 열 수 없습니다" / <code>scheme does not have a registered
      handler</code> 오류가 납니다. <strong>정상입니다.</strong></li>
  <li>이제 <code>code</code> 를 가져옵니다.
      <strong>화면에 보이는 글자를 드래그해 복사하면 안 됩니다</strong> —
      개발자 도구가 긴 주소를 <code>…</code> 로 줄여 표시하기 때문에 뒷부분이 잘립니다.
      아래 둘 중 하나로 <em>전체 값</em>을 복사하세요.
      <ul>
        <li><strong>Network 탭</strong> → <code>authorize?client_id=…</code> 항목 클릭 →
            <strong>Headers → Response Headers → <code>location</code></strong>
            (잘리지 않은 원본이라 가장 확실합니다)</li>
        <li><strong>Console 탭</strong> → 파란색 <code>tesla://…</code> 링크
            <strong>우클릭 → 링크 주소 복사</strong></li>
      </ul></li>
  <li>복사한 주소를 아래에 붙여넣고 연결을 누릅니다. (주소 전체를 넣어도 되고 code 값만 넣어도 됩니다.)</li>
</ol>

<p class="muted"><a href="/owner?new=1">↻ 새 로그인 세션으로 다시 시작</a>
— code 가 만료되었거나 이미 사용된 경우 여기를 눌러 새 주소를 받으세요.</p>

<form method="POST" action="/owner/callback">
  <textarea name="pasted" placeholder="tesla://auth/callback?code=... 를 붙여넣으세요" autofocus></textarea>
  <button type="submit">연결하기</button>
</form>

${linked ? `<form method="POST" action="/owner/logout" style="margin-top:24px">
  <button type="submit" style="background:#a33">연결 해제</button>
</form>` : ''}`;
}

app.get('/owner', (req, res) =>
  res.type('html').send(ownerPage({ pkce: currentPkce({ force: req.query.new === '1' }) }))
);

app.post('/owner/callback', async (req, res) => {
  const pasted = String(req.body?.pasted || '');
  const code = extractCode(pasted);
  const pkce = takePkce();

  if (looksTruncated(pasted)) {
    return res.type('html').send(
      ownerPage({
        error:
          '붙여넣은 주소가 잘려 있습니다(… 이 포함됨). 개발자 도구에 <em>보이는 글자</em>를 ' +
          '드래그해 복사하면 뒷부분이 잘립니다. 콘솔의 링크를 <strong>우클릭 → 링크 주소 복사</strong>' +
          ' 하거나, 네트워크 탭에서 <code>authorize</code> 요청의 <strong>응답 헤더 location</strong> 값을 복사하세요.',
      })
    );
  }
  if (!code) {
    return res.type('html').send(ownerPage({ error: '붙여넣은 값에서 code 를 찾지 못했습니다.' }));
  }
  if (!pkce) {
    return res
      .type('html')
      .send(ownerPage({ error: '로그인 세션이 만료되었습니다. 아래 주소로 다시 시작하세요.' }));
  }
  const state = extractState(pasted);
  if (state && state !== pkce.state) {
    return res.type('html').send(ownerPage({ error: 'state 값이 일치하지 않습니다. 다시 시도하세요.' }));
  }

  try {
    const tokens = await ownerExchangeCode(code, pkce.verifier);
    saveOwnerTokens(tokens);
    fs.rmSync(pkceFile(), { force: true });
    res.type('html').send(ownerPage({ message: 'Owner API 연결이 완료되었습니다.' }));
  } catch (e) {
    res.type('html').send(ownerPage({ error: e.message }));
  }
});

app.post('/owner/logout', (_req, res) => {
  clearOwnerTokens();
  res.type('html').send(ownerPage({ message: '연결을 해제했습니다.' }));
});


// 이번 달 사용량을 표로 그립니다. 종류는 Tesla 과금 구분과 같습니다.
function usageTable() {
  const [current] = snapshot();
  const { currency, credit, command, data, wake } = config.pricing;
  const money = (n) => `${currency}${n.toLocaleString()}`;

  if (!current) {
    return '<p><em>아직 기록된 호출이 없습니다.</em></p>';
  }

  const kinds = [
    ['data', '조회', data],
    ['wake', '깨우기', wake],
    ['command', '명령', command],
  ];
  const rows = kinds
    .map(([kind, label, unit]) => {
      const fleetCount = current.fleet[kind] || 0;
      const ownerCount = current.owner[kind] || 0;
      if (!fleetCount && !ownerCount) return '';
      return `<tr>
        <td>${label} <span class="muted">(건당 ${money(unit)})</span></td>
        <td class="num">${fleetCount || 0}</td>
        <td class="num">${fleetCount ? money(Math.round(fleetCount * unit)) : '-'}</td>
        <td class="num">${ownerCount || 0}</td>
      </tr>`;
    })
    .join('');

  const remaining = Math.max(0, credit - current.fleetCost);
  const pct = credit ? Math.min(100, Math.round((current.fleetCost / credit) * 100)) : 0;

  return `<table class="usage">
  <tr><th>종류</th><th class="num">Fleet 요청</th><th class="num">예상 요금</th>
      <th class="num">Owner 요청<br><span class="muted">(무료)</span></th></tr>
  ${rows}
  <tr class="total"><td><strong>합계</strong></td>
    <td class="num"><strong>${current.fleetTotal}</strong></td>
    <td class="num"><strong>${money(current.fleetCost)}</strong></td>
    <td class="num">${current.ownerTotal}</td></tr>
</table>
<p>월 크레딧 ${money(credit)} 중 <strong>${money(current.fleetCost)}</strong> 사용 (${pct}%),
남은 금액 <strong>${money(remaining)}</strong>.
${
  current.savedCost > 0
    ? `Owner API 로 <strong>${money(current.savedCost)}</strong> 아꼈습니다.`
    : ''
}</p>`;
}

app.get('/api/usage', (_req, res) => {
  res.json({ current: monthKey(), months: snapshot() });
});

app.post('/api/usage/reset', (_req, res) => {
  clearUsage();
  res.json({ ok: true });
});

// ---------- 차량 API ----------
app.get('/api/vehicles', async (_req, res) => {
  try {
    const result = await readVehicleList();
    res.set('X-Data-Source', result.source).status(result.status).json(result.body);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 조회와 깨우기는 Owner API 가 연결되어 있으면 그쪽을 씁니다 (Fleet API 요금 절약).
// 어느 쪽으로 나갔는지는 X-Data-Source 헤더로 알 수 있습니다.
app.get('/api/vehicles/:id/vehicle_data', async (req, res) => {
  try {
    const vin = await resolveVehicle(req.params.id);
    const endpoints = typeof req.query.endpoints === 'string' ? req.query.endpoints : undefined;
    const result = await readVehicleData(vin, endpoints);
    res.set('X-Data-Source', result.source).status(result.status).json(result.body);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/vehicles/:id/wake_up', async (req, res) => {
  try {
    const vin = await resolveVehicle(req.params.id);
    const result = await requestWake(vin);
    res.set('X-Data-Source', result.source).status(result.status).json(result.body);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- API 문서 ----------
app.get('/document', (_req, res) => {
  res.type('html').send(renderDocument());
});

// S3XY Buttons 기능 정리 (참고 문서 — 이 서버 기능과는 별개)
app.get('/s3xydocument', (_req, res) => {
  res.type('html').send(renderS3xyDocument());
});

// ---------- 과속카메라 경고 ----------
// 브라우저가 GPS 로 직접 판정하므로 서버는 페이지와 DB 만 내려 줍니다.
app.get('/speedcam', (_req, res) => {
  res.type('html').send(renderSpeedcam());
});

app.get('/api/speedcam/db', (_req, res) => {
  res.json(loadCameraDb());
});

// T-2CAN FD 로거가 차 Wi-Fi 에서 밀어 올린 CSV. Tailscale 은 보드가 아니라
// 이 NAS(또는 차 공유기)에 두고, 원격에서는 이 페이지를 엽니다.
app.get('/canlog', (_req, res) => {
  res.type('html').send(renderCanlogPage());
});

app.get('/api/canlog', (req, res) => {
  const day = typeof req.query.day === 'string' ? req.query.day : '';
  if (req.query.kind === 'events') {
    const text = readEvents(day);
    if (!text) {
      return res.status(404).type('text/plain; charset=utf-8').send('아직 기기 동작 로그가 없습니다.');
    }
    res.set('Content-Disposition', `attachment; filename="t2can-events-${day || 'latest'}.log"`);
    return res.type('text/plain; charset=utf-8').send(text);
  }
  const csv = day ? readDay(day) : readLatest();
  if (!csv) {
    return res.status(404).type('text/plain; charset=utf-8').send('아직 업로드된 로그가 없습니다.');
  }
  const name = day ? `canlog-${day}.csv` : 'canlog.csv';
  res.set('Content-Disposition', `attachment; filename="${name}"`);
  res.type('text/csv; charset=utf-8').send(csv);
});

app.post(
  '/api/canlog',
  express.text({ type: '*/*', limit: '8mb' }),
  (req, res) => {
    const body = typeof req.body === 'string' ? req.body : '';
    if (req.query.kind === 'events') {
      // 보드가 빈 본문으로 "이 서버가 events 를 아는지" 확인한다. 구버전은 400.
      if (!body.trim()) {
        return res.json({ ok: true, kind: 'events', probe: true });
      }
      return res.json({ ok: true, kind: 'events', ...saveEvents(body) });
    }
    if (!body.trim()) {
      return res.status(400).json({ error: 'empty log' });
    }
    const meta = saveCanlog(body);
    res.json({ ok: true, kind: 'canlog', ...meta });
  }
);

// ---------- 제어 페이지 ----------
// 명령은 POST 전용이라 주소창으로는 호출할 수 없습니다. (브라우저·메신저가 링크를
// 미리 열어보는 경우가 있어, GET 으로 열어두면 실수로 차가 열릴 수 있습니다.)
// 이 페이지를 북마크해 두고 버튼으로 실행하세요.
// body 가 있으면 그대로 JSON 본문으로 보냅니다.
// enable 을 받는 토글 명령은 켜기/끄기를 각각 버튼으로 둡니다.
const CONTROL_BUTTONS = [
  { command: 'wake_up', label: '깨우기' },
  { command: 'door_unlock', label: '문 열기', confirm: true },
  { command: 'door_lock', label: '문 잠금' },
  { command: 'auto_conditioning_start', label: '공조 켜기' },
  { command: 'auto_conditioning_stop', label: '공조 끄기' },
  { command: 'flash_lights', label: '전조등' },
  { command: 'honk_horn', label: '경적' },
  { command: 'keep_accessory_power_mode', label: '액세서리 전원 유지', body: { enable: true } },
  { command: 'keep_accessory_power_mode', label: '액세서리 전원 해제', body: { enable: false } },
  { command: 'set_low_power_mode', label: '저전력 모드 켜기', body: { enable: true } },
  { command: 'set_low_power_mode', label: '저전력 모드 끄기', body: { enable: false } },
];

app.get('/control', (_req, res) => {
  res.type('html').send(`<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>차량 제어</title>
<style>
body{font-family:-apple-system,sans-serif;max-width:560px;margin:0 auto;padding:16px;
background:#111;color:#eee;line-height:1.5}
h1{font-size:20px}h2{font-size:17px;margin:24px 0 8px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px}
button{font-size:16px;padding:14px 8px;border-radius:10px;border:1px solid #444;
background:#222;color:#eee}button:active{background:#333}
button.warn{border-color:#a55;background:#2a1a1a}
button:disabled{opacity:.5}
pre{background:#1c1c1c;padding:12px;border-radius:10px;overflow-x:auto;
white-space:pre-wrap;font-size:13px;min-height:1em}
.state{font-size:13px;color:#999;font-weight:normal}
</style>
<h1>차량 제어</h1>
<div id="cars">차량 목록을 불러오는 중...</div>
<h2>결과</h2>
<pre id="out">대기 중</pre>
<script>
const BUTTONS = ${JSON.stringify(CONTROL_BUTTONS)};
const out = document.getElementById('out');

async function run(vehicle, button) {
  if (button.confirm && !confirm(vehicle.name + ' — ' + button.label + ' 실행할까요?')) return;
  const url = button.command === 'wake_up'
    ? '/api/vehicles/' + encodeURIComponent(vehicle.vin) + '/wake_up'
    // 자고 있으면 서버가 깨운 뒤 재시도합니다. 깨어 있으면 지연 없이 바로 실행됩니다.
    : '/api/vehicles/' + encodeURIComponent(vehicle.vin) + '/command/' + button.command + '?wake=1';
  document.querySelectorAll('button').forEach(b => b.disabled = true);
  const detail = button.body ? ' ' + JSON.stringify(button.body) : '';
  out.textContent = vehicle.name + ' — ' + button.label + detail + ' 요청 중...';
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(button.body || {}),
    });
    const text = await res.text();
    let body = text;
    try { body = JSON.stringify(JSON.parse(text), null, 2); } catch {}
    out.textContent = vehicle.name + ' — ' + button.label + '\\nHTTP ' + res.status + '\\n\\n' + body;
  } catch (e) {
    out.textContent = '요청 실패: ' + e.message;
  } finally {
    document.querySelectorAll('button').forEach(b => b.disabled = false);
  }
}

(async () => {
  const box = document.getElementById('cars');
  try {
    const res = await fetch('/api/vehicles');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const list = (await res.json()).response || [];
    if (!list.length) { box.textContent = '차량이 없습니다.'; return; }
    box.textContent = '';
    for (const v of list) {
      const vehicle = { name: v.display_name || v.vin, vin: v.vin, state: v.state };
      const title = document.createElement('h2');
      title.textContent = vehicle.name + ' ';
      const state = document.createElement('span');
      state.className = 'state';
      state.textContent = '(' + (vehicle.state || '?') + ')';
      title.appendChild(state);
      box.appendChild(title);
      const grid = document.createElement('div');
      grid.className = 'grid';
      for (const b of BUTTONS) {
        const el = document.createElement('button');
        el.textContent = b.label;
        if (b.confirm) el.className = 'warn';
        el.onclick = () => run(vehicle, b);
        grid.appendChild(el);
      }
      box.appendChild(grid);
    }
  } catch (e) {
    box.textContent = '차량 목록을 불러오지 못했습니다: ' + e.message;
  }
})();
</script>`);
});

// 차량 명령 — 서명 프록시를 거쳐 전달합니다.
// 예: POST /api/vehicles/<id>/command/door_lock
//     POST /api/vehicles/<id>/command/set_charge_limit  {"percent": 80}
// ?wake=1 을 붙이면 차량이 자고 있을 때만 깨운 뒤 자동으로 재시도합니다.
// 이미 깨어 있으면 그대로 즉시 실행되므로 지연이 없습니다.
app.post('/api/vehicles/:id/command/:command', async (req, res) => {
  try {
    const wake = ['1', 'true', 'yes'].includes(String(req.query.wake || '').toLowerCase());
    const result = await sendCommand(req.params.id, req.params.command, req.body, { wake });
    res.status(result.status).json(result.body);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

registerTelemetryRoutes(app);

app.use('/bot', botRouter);

app.get('/healthz', (_req, res) => res.json({ ok: true }));

ensureKeys();

app.listen(config.port, () => {
  console.log(`Tesla Fleet API 서버 시작: 포트 ${config.port}, 리전 ${config.region}`);
  const missing = assertConfigured();
  if (missing.length) {
    console.warn(`⚠️ 환경변수 누락: ${missing.join(', ')}`);
  }
  console.log('');
  console.log('API 키가 필요합니다. 브라우저에서 아래 주소로 한 번 접속하세요:');
  console.log(`  https://${config.domain || '<도메인>'}/?key=${getApiKey()}`);
  console.log('');
});
