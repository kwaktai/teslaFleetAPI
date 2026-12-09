// Parse + dry-run tests for POST/GET /bot/xp/nav, and SIRI_API_KEY scope.
// Addresses must not go through /say parseIntent (words like 열/잠금).
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const FULL_KEY = 'test-api-key';
const SIRI_KEY = 'test-siri-key';
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'nav-siri-'));
process.env.API_KEY = FULL_KEY;
process.env.SIRI_API_KEY = SIRI_KEY;
process.env.TESLA_DOMAIN = 'example.test';

const express = (await import('express')).default;
const { ensureApiKey, requireApiKey } = await import('../src/auth.js');
const { botRouter, normalizeNavText, buildNavPayload, navReplyText, parseIntent } = await import('../src/bot.js');
const { kakaoNavRuntime, kakaoKeywordSearchUrl, cleanAddressForSearch } = await import('../src/kakaoNav.js');
delete process.env.KAKAO_REST_API_KEY;

// 주소는 카카오 해석을 시도하고, 실패하면 원문을 보낸다. 네이버 공유 문구는 요청하지 않는다.
let kakaoFetches = 0;
kakaoNavRuntime.fetch = () => {
  kakaoFetches += 1;
  throw new Error('unexpected kakao network');
};

ensureApiKey();

const OPEN = '\u201c';
const CLOSE = '\u201d';

assert.equal(normalizeNavText('  서울\n\n시청\t1  '), '서울 시청 1');
assert.equal(normalizeNavText('   \n\t  '), '');
assert.equal(normalizeNavText('가'.repeat(250)).length, 200);
assert.equal(normalizeNavText('가'.repeat(200)).length, 200);
assert.equal(navReplyText('짧은주소'), `Xp 내비에 ${OPEN}짧은주소${CLOSE} 보냈어요`);
assert.equal(navReplyText('가'.repeat(40)), `Xp 내비에 ${OPEN}${'가'.repeat(30)}${CLOSE} 보냈어요`);

const shaped = buildNavPayload('서울시 강남구', 1700000000000);
assert.deepEqual(shaped, {
  type: 'share_ext_content_raw',
  locale: 'ko-KR',
  timestamp_ms: '1700000000000',
  value: { 'android.intent.extra.TEXT': '서울시 강남구' },
});

// 주소 문장은 /say 면 잠금·열림으로 읽히지만, nav 는 그 파서를 쓰지 않습니다.
assert.equal(parseIntent('문을 잠가 서울시 강남구').intent, 'lock');
assert.equal(parseIntent('문을 열어 주세요').intent, 'unlock');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(requireApiKey);
app.use('/bot', botRouter);

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

function request({ method = 'GET', path: reqPath, headers = {}, body = null, timeout = 5000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            type: String(res.headers['content-type'] || ''),
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.setTimeout(timeout, () => req.destroy(new Error(`timeout ${method} ${reqPath}`)));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function parseDry(text) {
  const prefix = '[dry] navigation_request ';
  assert.equal(text.startsWith(prefix), true, text);
  return JSON.parse(text.slice(prefix.length));
}

const siri = { 'X-API-Key': SIRI_KEY };
const full = { 'X-API-Key': FULL_KEY };

// SIRI key: nav allowed, other paths still 403. Full key also allowed.
{
  const textBody = '  서울시   강남구\n테헤란로  ';
  const res = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...siri, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(textBody) },
    body: textBody,
  });
  assert.equal(res.status, 200);
  assert.match(res.type, /text\/plain/);
  const payload = parseDry(res.body);
  assert.equal(payload.type, 'share_ext_content_raw');
  assert.equal(payload.locale, 'ko-KR');
  assert.match(payload.timestamp_ms, /^\d+$/);
  assert.deepEqual(payload.value, { 'android.intent.extra.TEXT': '서울시 강남구 테헤란로' });
}

{
  const addr = '문을 잠가 주세요 그리고 트렁크 열어 서울시 잠금동 12';
  const body = JSON.stringify({ q: `  ${addr}  ` });
  const res = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...full, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    body,
  });
  assert.equal(res.status, 200);
  const payload = parseDry(res.body);
  assert.equal(payload.value['android.intent.extra.TEXT'], addr);
  assert.equal(payload.type, 'share_ext_content_raw');
  assert.doesNotMatch(res.body, /door_lock|actuate_trunk|door_unlock/);
}

{
  const q = '가'.repeat(250);
  const res = await request({
    method: 'GET',
    path: `/bot/xp/nav/?q=${encodeURIComponent(q)}&dry=1`,
    headers: siri,
  });
  assert.equal(res.status, 200);
  const payload = parseDry(res.body);
  assert.equal(payload.value['android.intent.extra.TEXT'], '가'.repeat(200));
}

{
  const blocked = ['/api/vehicles', '/bot/kana/summary', '/bot/xp/navigation', '/'];
  for (const p of blocked) {
    const res = await request({ method: 'GET', path: p, headers: siri });
    assert.equal(res.status, 403, p);
    assert.match(res.body, /403/);
  }
}

{
  const res = await request({ method: 'GET', path: '/bot/xp/say?dry=1&q=' + encodeURIComponent('문 잠가'), headers: siri });
  assert.equal(res.status, 200);
  assert.match(res.body, /door_lock/);
}

{
  const res = await request({ method: 'POST', path: '/bot/xp/nav?dry=1', headers: {} });
  assert.equal(res.status, 401);
}

{
  const emptyText = await request({
    method: 'POST',
    path: '/bot/xp/nav',
    headers: { ...siri, 'Content-Type': 'text/plain', 'Content-Length': 0 },
    body: '',
  });
  assert.equal(emptyText.status, 200);
  assert.equal(emptyText.body, '복사된 주소가 없어요');

  const blank = JSON.stringify({ q: ' \n\t ' });
  const emptyJson = await request({
    method: 'POST',
    path: '/bot/xp/nav',
    headers: { ...siri, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(blank) },
    body: blank,
  });
  assert.equal(emptyJson.status, 200);
  assert.equal(emptyJson.body, '복사된 주소가 없어요');

  const emptyGet = await request({ method: 'GET', path: '/bot/xp/nav?q=', headers: full });
  assert.equal(emptyGet.status, 200);
  assert.equal(emptyGet.body, '복사된 주소가 없어요');
}

{
  const log = fs.readFileSync(path.join(process.env.DATA_DIR, 'siri-log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const nav = log.filter((e) => e.intent === 'nav');
  assert.ok(nav.length >= 4);
  const dry = nav.find((e) => e.address === '서울시 강남구 테헤란로');
  assert.ok(dry);
  assert.equal(dry.dry, true);
  assert.equal(dry.siri, true);
  assert.equal(dry.command, 'navigation_request');
  assert.ok(log.some((e) => e.intent === 'lock'));
  assert.ok(nav.some((e) => e.reply === '복사된 주소가 없어요'));
  assert.equal(kakaoFetches, 2);
  assert.equal(dry.kakaoId, undefined);
  assert.equal(dry.kakaoName, undefined);
  assert.equal(dry.kakaoReason, 'fetch_error');
}

const NOBLE = {
  share: '[카카오맵] 노블발렌티 대치점 https://kko.to/_7zylEDwb4',
  code: '_7zylEDwb4',
  id: '863978973',
  name: '노블발렌티 대치점',
  address: '서울 강남구 영동대로 325 S타워 지하1층',
  lon: 127.06556320330435,
  lat: 37.503307206862,
};
const CHEONGDAM = {
  share: '[카카오맵] 청담이룸의원 https://kko.to/uQJ6bS02P_',
  code: 'uQJ6bS02P_',
  id: '2085053495',
  name: '청담이룸의원',
  address: '서울 강남구 삼성로 620 2층',
  lon: 127.05262431791776,
  lat: 37.514965471363915,
};

function placeHtml(place, address = place.address) {
  return `<!doctype html><html><head>
<meta property="og:title" content="${place.name}">
<meta property="og:description" content="${address}">
<meta name="twitter:image" content="http://staticmap.kakao.com/staticmap/og?type=place&amp;srs=wgs84&amp;service=placeweb&amp;m=${place.lon}%2C${place.lat}">
</head><body><!-- SECRET_HTML_MARKER set-cookie: session=sekrit --></body></html>`;
}

function kakaoFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method, redirect: init.redirect, headers: init.headers || {} });
    const route = routes.find((r) => r.match(u));
    if (!route) throw new Error(`unexpected kakao url ${u}`);
    return route.handle(u, init);
  };
  fn.calls = calls;
  return fn;
}

function sampleRoutes(place, address) {
  return [
    {
      match: (u) => u === `https://kko.to/${place.code}`,
      handle: () => new Response('SECRET_SHORT_BODY', {
        status: 301,
        headers: {
          location: `https://applink.map.kakao.com/place?id=${place.id}&t_src=share&t_ch=copy_url&t_obj=place`,
          'set-cookie': 'session=sekrit; HttpOnly',
        },
      }),
    },
    {
      match: (u) => u === `https://place.map.kakao.com/${place.id}`,
      handle: () => new Response(placeHtml(place, address), {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'session=sekrit' },
      }),
    },
  ];
}

function assertNoLeak(text) {
  assert.equal(text.includes('SECRET_HTML_MARKER'), false, text.slice(0, 200));
  assert.equal(text.includes('SECRET_SHORT_BODY'), false);
  assert.equal(text.includes('set-cookie'), false);
  assert.equal(text.includes('sekrit'), false);
  assert.equal(text.includes('<meta'), false);
  assert.equal(text.includes('staticmap'), false);
  assert.equal(text.includes('t_src'), false);
  assert.equal(text.includes('User-Agent'), false);
  assert.equal(text.includes('navigation_gps_request'), false);
}

// dry=1 에서도 카카오 공유 문구를 풀어 기존 navigation_request 페이로드로 보여 준다. 차에는 안 보낸다.
{
  const fetchImpl = kakaoFetch(sampleRoutes(NOBLE));
  kakaoNavRuntime.fetch = fetchImpl;
  const res = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...siri, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(NOBLE.share) },
    body: NOBLE.share,
  });
  assert.equal(res.status, 200);
  const payload = parseDry(res.body);
  const sent = `${NOBLE.name} ${NOBLE.address}`;
  assert.equal(payload.type, 'share_ext_content_raw');
  assert.equal(payload.locale, 'ko-KR');
  assert.equal(payload.value['android.intent.extra.TEXT'], sent);
  assert.equal('lat' in payload, false);
  assert.equal('lon' in payload, false);
  assert.equal(navReplyText(sent).includes(sent.slice(0, 30)), true);
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), [
    `https://kko.to/${NOBLE.code}`,
    `https://place.map.kakao.com/${NOBLE.id}`,
  ]);
  assert.equal(fetchImpl.calls[0].method, 'GET');
  assert.equal(fetchImpl.calls[0].redirect, 'manual');
  assert.equal(fetchImpl.calls[1].method, 'GET');
  assertNoLeak(res.body);
}

{
  const fetchImpl = kakaoFetch(sampleRoutes(CHEONGDAM));
  kakaoNavRuntime.fetch = fetchImpl;
  const res = await request({
    method: 'GET',
    path: `/bot/xp/nav?dry=1&q=${encodeURIComponent(CHEONGDAM.share)}`,
    headers: siri,
  });
  assert.equal(res.status, 200);
  const payload = parseDry(res.body);
  assert.equal(payload.value['android.intent.extra.TEXT'], `${CHEONGDAM.name} ${CHEONGDAM.address}`);
  assert.equal(payload.type, 'share_ext_content_raw');
  assertNoLeak(res.body);
}

{
  kakaoNavRuntime.fetch = kakaoFetch([
    {
      match: (u) => u.startsWith('https://kko.to/'),
      handle: () => new Response('SECRET_405_BODY', { status: 405, headers: { 'set-cookie': 'session=sekrit' } }),
    },
  ]);
  const res = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...siri, 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(NOBLE.share) },
    body: NOBLE.share,
  });
  assert.equal(res.status, 200);
  const payload = parseDry(res.body);
  assert.equal(payload.value['android.intent.extra.TEXT'], NOBLE.name);
  assert.equal(payload.type, 'share_ext_content_raw');
  assertNoLeak(res.body);

  const onlyUrl = '[카카오맵] https://kko.to/zzzz';
  const empty = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...siri, 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(onlyUrl) },
    body: onlyUrl,
  });
  assert.equal(empty.status, 200);
  assert.equal(empty.body, '복사된 주소가 없어요');
  assertNoLeak(empty.body);
}

{
  kakaoNavRuntime.fetch = kakaoFetch([
    {
      match: (u) => u === 'https://kko.to/notplace',
      handle: () => new Response('', { status: 302, headers: { location: 'https://example.com/not-a-place' } }),
    },
  ]);
  const share = '[카카오맵] 어디선가 https://kko.to/notplace';
  const res = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...full, 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(share) },
    body: share,
  });
  assert.equal(res.status, 200);
  assert.equal(parseDry(res.body).value['android.intent.extra.TEXT'], '어디선가');
  assert.deepEqual(kakaoNavRuntime.fetch.calls.map((c) => c.url), ['https://kko.to/notplace']);
}

{
  const naver = '[네이버 지도]\n청담이룸의원\n서울 강남구 삼성로 620\nhttps://naver.me/xAbCdEfGh';
  let calls = 0;
  kakaoNavRuntime.fetch = () => {
    calls += 1;
    throw new Error('naver must not fetch');
  };
  const res = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...siri, 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(naver) },
    body: naver,
  });
  assert.equal(calls, 0);
  assert.equal(res.status, 200);
  const payload = parseDry(res.body);
  assert.equal(payload.value['android.intent.extra.TEXT'], normalizeNavText(naver));
  assert.equal(payload.value['android.intent.extra.TEXT'].includes('https://naver.me/xAbCdEfGh'), true);
  assert.equal(payload.value['android.intent.extra.TEXT'].includes('[네이버 지도]'), true);
}

{
  const fetchImpl = kakaoFetch(sampleRoutes(NOBLE, '서울 ' + '가'.repeat(250)));
  kakaoNavRuntime.fetch = fetchImpl;
  const res = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...siri, 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(NOBLE.share) },
    body: NOBLE.share,
  });
  const sent = parseDry(res.body).value['android.intent.extra.TEXT'];
  assert.equal(sent.length, 200);
  assert.equal(sent.startsWith(`${NOBLE.name} 서울`), true);
}

{
  kakaoNavRuntime.fetch = async () => {
    throw new Error('boom SECRET_KEY');
  };
  const res = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...siri, 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(NOBLE.share) },
    body: NOBLE.share,
  });
  assert.equal(res.status, 200);
  assert.equal(parseDry(res.body).value['android.intent.extra.TEXT'], NOBLE.name);
  assert.equal(res.body.includes('SECRET_KEY'), false);
  assert.equal(res.body.includes('문제가 생겼어요'), false);
}

const KAMAGOL = {
  keyword: '송추카마골 포천송우점',
  id: '25046713',
  name: '송추가마골 포천송우점',
  address: '경기 포천시 소흘읍 송우로 93 2층',
  road: '경기 포천시 소흘읍 송우로 93',
  lon: 127.13888894,
  lat: 37.83040578,
};

function keywordSearchBody() {
  return JSON.stringify({
    place: [
      {
        confirmid: KAMAGOL.id,
        name: KAMAGOL.name,
        new_address: KAMAGOL.road,
        address: '경기 포천시 소흘읍 송우리 728-3',
        lon: KAMAGOL.lon,
        lat: KAMAGOL.lat,
        tel: 'SECRET_TEL',
        img: 'SECRET_IMG',
      },
      {
        confirmid: '618375990',
        name: '주차장',
        new_address: KAMAGOL.road,
        tel: 'SECRET_TEL',
      },
    ],
  });
}

{
  const fetchImpl = kakaoFetch([
    {
      match: (u) => u === kakaoKeywordSearchUrl(KAMAGOL.keyword),
      handle: () => new Response(keywordSearchBody(), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': 'session=sekrit' },
      }),
    },
    {
      match: (u) => u === `https://place.map.kakao.com/${KAMAGOL.id}`,
      handle: () => new Response(placeHtml(KAMAGOL), {
        status: 200,
        headers: { 'set-cookie': 'session=sekrit' },
      }),
    },
  ]);
  kakaoNavRuntime.fetch = fetchImpl;
  const res = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...siri, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(KAMAGOL.keyword) },
    body: KAMAGOL.keyword,
  });
  assert.equal(res.status, 200);
  const payload = parseDry(res.body);
  const sent = `${KAMAGOL.name} ${KAMAGOL.address}`;
  assert.equal(payload.type, 'share_ext_content_raw');
  assert.equal(payload.locale, 'ko-KR');
  assert.match(payload.timestamp_ms, /^\d+$/);
  assert.deepEqual(payload.value, { 'android.intent.extra.TEXT': sent });
  assert.equal('lat' in payload, false);
  assert.equal('lon' in payload, false);
  assert.deepEqual(Object.keys(payload).sort(), ['locale', 'timestamp_ms', 'type', 'value']);
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), [
    kakaoKeywordSearchUrl(KAMAGOL.keyword),
    `https://place.map.kakao.com/${KAMAGOL.id}`,
  ]);
  assert.equal(fetchImpl.calls[0].method, 'GET');
  assert.equal(fetchImpl.calls[0].redirect, 'manual');
  assert.equal(fetchImpl.calls[0].headers.Authorization, undefined);
  assertNoLeak(res.body);
  assert.equal(res.body.includes('SECRET_TEL'), false);
  assert.equal(res.body.includes('SECRET_IMG'), false);
}

{
  kakaoNavRuntime.fetch = kakaoFetch([
    {
      match: (u) => u === kakaoKeywordSearchUrl('없는장소이름'),
      handle: () => new Response(JSON.stringify({ place: [], tel: 'SECRET_TEL' }), {
        status: 200,
        headers: { 'set-cookie': 'session=sekrit' },
      }),
    },
  ]);
  const res = await request({
    method: 'GET',
    path: `/bot/xp/nav?dry=1&q=${encodeURIComponent('없는장소이름')}`,
    headers: siri,
  });
  assert.equal(res.status, 200);
  const payload = parseDry(res.body);
  assert.equal(payload.type, 'share_ext_content_raw');
  assert.equal(payload.value['android.intent.extra.TEXT'], '없는장소이름');
  assert.deepEqual(kakaoNavRuntime.fetch.calls.map((c) => c.url), [kakaoKeywordSearchUrl('없는장소이름')]);
  assertNoLeak(res.body);
  assert.equal(res.body.includes('SECRET_TEL'), false);
}

{
  kakaoNavRuntime.fetch = () => new Promise(() => {});
  const started = Date.now();
  const res = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...siri, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength('느린장소이름') },
    body: '느린장소이름',
    timeout: 8000,
  });
  assert.equal(res.status, 200);
  assert.equal(parseDry(res.body).value['android.intent.extra.TEXT'], '느린장소이름');
  assert.equal(res.body.includes('문제가 생겼어요'), false);
  assert.ok(Date.now() - started < 7_000, `elapsed ${Date.now() - started}`);
}

{
  let calls = 0;
  kakaoNavRuntime.fetch = () => {
    calls += 1;
    throw new Error('address lookup failed SECRET_TEL');
  };
  const address = '서울시 강남구 테헤란로 152';
  const naver = '[네이버 지도]\n청담이룸의원\n서울 강남구 삼성로 620\nhttps://naver.me/xAbCdEfGh';
  const addressRes = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...siri, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(address) },
    body: address,
  });
  assert.equal(addressRes.status, 200);
  assert.equal(parseDry(addressRes.body).value['android.intent.extra.TEXT'], address);
  assert.equal(parseDry(addressRes.body).type, 'share_ext_content_raw');
  assert.equal(addressRes.body.includes('SECRET_TEL'), false);
  const naverRes = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...siri, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(naver) },
    body: naver,
  });
  assert.equal(naverRes.status, 200);
  assert.equal(parseDry(naverRes.body).value['android.intent.extra.TEXT'], normalizeNavText(naver));
  const shareRes = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...siri, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(NOBLE.share) },
    body: NOBLE.share,
  });
  assert.equal(shareRes.status, 200);
  assert.equal(parseDry(shareRes.body).value['android.intent.extra.TEXT'], NOBLE.name);
  assert.equal(calls, 2);
  assert.equal(shareRes.body.includes('SECRET_TEL'), false);
}

const GURO_FULL = '서울시 구로구 구로3동 197-7 에이스테크노타워2차 501호 송우전자 곡일태 010 8873 0008';
const GURO_ROAD = '서울 구로구 디지털로31길 19';
const GURO_NAME = '에이스테크노타워 2차';

{
  const query = cleanAddressForSearch(GURO_FULL);
  kakaoNavRuntime.fetch = kakaoFetch([{
    match: (u) => u === kakaoKeywordSearchUrl(query),
    handle: () => new Response(JSON.stringify({
      addr_count: 1,
      address: [{
        related_prefix_address: '서울 구로구',
        related_address: '디지털로31길 19^1,1',
        related_address_building_name: '에이스테크노타워Ⅱ',
        lon: '126.89368987',
        lat: '37.48493532',
      }],
      place: [
        { confirmid: '8238486', name: 'IBK기업은행 구로디지털', new_address: GURO_ROAD, tel: 'SECRET_TEL' },
        { confirmid: '17360546', name: GURO_NAME, new_address: GURO_ROAD, tel: 'SECRET_TEL' },
      ],
    }), { status: 200, headers: { 'set-cookie': 'session=sekrit' } }),
  }]);
  const res = await request({
    method: 'POST',
    path: '/bot/xp/nav?dry=1',
    headers: { ...siri, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(GURO_FULL) },
    body: GURO_FULL,
  });
  assert.equal(res.status, 200);
  const payload = parseDry(res.body);
  assert.equal(payload.type, 'share_ext_content_raw');
  assert.equal(payload.locale, 'ko-KR');
  assert.deepEqual(payload.value, { 'android.intent.extra.TEXT': `${GURO_NAME} ${GURO_ROAD}` });
  assert.equal('lat' in payload, false);
  const sent = payload.value['android.intent.extra.TEXT'];
  assert.equal(sent.includes('8873'), false);
  assert.equal(sent.includes('0008'), false);
  assert.equal(sent.includes('501'), false);
  assert.equal(sent.includes('SECRET_TEL'), false);
  assertNoLeak(res.body);
}

{
  const log = fs.readFileSync(path.join(process.env.DATA_DIR, 'siri-log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const noble = log.find((e) => e.kakaoId === NOBLE.id && e.kakaoName === NOBLE.name);
  assert.ok(noble);
  assert.equal(noble.kakaoAddress, NOBLE.address);
  assert.equal(noble.kakaoLon, NOBLE.lon);
  assert.equal(noble.kakaoLat, NOBLE.lat);
  assert.equal(noble.dry, true);
  assert.equal(noble.command, 'navigation_request');
  assert.equal(noble.address, `${NOBLE.name} ${NOBLE.address}`);
  assert.equal(noble.kakaoReason, undefined);
  assertNoLeak(JSON.stringify(noble));

  const failed = log.find((e) => e.kakaoReason === 'http_405' && e.address === NOBLE.name);
  assert.ok(failed);
  assert.equal(failed.kakaoName, undefined);
  assert.equal(failed.kakaoAddress, undefined);
  assertNoLeak(JSON.stringify(failed));

  const empty = log.find((e) => e.q === '[카카오맵] https://kko.to/zzzz');
  assert.ok(empty);
  assert.equal(empty.reply, '복사된 주소가 없어요');
  assert.equal(empty.kakaoReason, 'http_405');
  assert.equal(empty.address, '');

  const missed = log.find((e) => e.kakaoReason === 'no_place_id');
  assert.ok(missed);
  assert.equal(missed.address, '어디선가');
  assert.equal(JSON.stringify(missed).includes('example.com'), false);

  const naver = log.find((e) => String(e.q).includes('naver.me/xAbCdEfGh'));
  assert.ok(naver);
  assert.equal(naver.kakaoId, undefined);
  assert.equal(naver.kakaoReason, undefined);
  assert.equal(naver.address.includes('https://naver.me/xAbCdEfGh'), true);

  const boom = log.find((e) => e.kakaoReason === 'fetch_error' && e.address === NOBLE.name);
  assert.ok(boom);
  assert.equal(JSON.stringify(boom).includes('SECRET_KEY'), false);

  const kw = log.find((e) => e.q === KAMAGOL.keyword && e.kakaoId === KAMAGOL.id);
  assert.ok(kw);
  assert.equal(kw.kakaoName, KAMAGOL.name);
  assert.equal(kw.kakaoAddress, KAMAGOL.address);
  assert.equal(kw.address, `${KAMAGOL.name} ${KAMAGOL.address}`);
  assert.equal(kw.dry, true);
  assert.equal(kw.command, 'navigation_request');
  assert.equal(kw.intent, 'nav');
  assert.equal(kw.kakaoReason, undefined);
  assertNoLeak(JSON.stringify(kw));
  assert.equal(JSON.stringify(kw).includes('SECRET_TEL'), false);
  assert.equal(JSON.stringify(kw).includes('SECRET_IMG'), false);

  const missedKw = log.find((e) => e.q === '없는장소이름' && e.kakaoReason === 'no_result');
  assert.ok(missedKw);
  assert.equal(missedKw.address, '없는장소이름');
  assert.equal(missedKw.kakaoName, undefined);
  assert.equal(missedKw.kakaoAddress, undefined);
  assert.equal(missedKw.kakaoId, undefined);
  assertNoLeak(JSON.stringify(missedKw));

  const slow = log.find((e) => e.q === '느린장소이름' && e.kakaoReason === 'timeout');
  assert.ok(slow);
  assert.equal(slow.address, '느린장소이름');
  assert.equal(slow.kakaoName, undefined);
  assert.equal(JSON.stringify(slow).includes('SECRET'), false);

  const guro = log.find((e) => e.kakaoId === '17360546' && e.kakaoName === GURO_NAME);
  assert.ok(guro);
  assert.equal(guro.kakaoAddress, GURO_ROAD);
  assert.equal(guro.address, `${GURO_NAME} ${GURO_ROAD}`);
  assert.equal(guro.q.includes('8873'), false);
  assert.equal(guro.q.includes('0008'), false);
  assert.equal(guro.q.includes('010-****-****'), true);
  assert.equal(guro.q.includes('에이스테크노타워2차'), true);
  assert.equal(guro.address.includes('8873'), false);
  assert.equal(String(guro.reply).includes('8873'), false);
  assert.equal(String(guro.reply).includes('SECRET_TEL'), false);
  assertNoLeak(JSON.stringify(guro));
}

await new Promise((resolve) => server.close(resolve));
console.log('OK nav-siri');
