// KakaoMap share text -> place name + road address. fetch is injected; no network and no car.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const {
  KAKAO_SHORT_TIMEOUT_MS,
  KAKAO_PLACE_TIMEOUT_MS,
  KAKAO_SEARCH_TIMEOUT_MS,
  KAKAO_RESOLVE_BUDGET_MS,
  KAKAO_MAX_REDIRECTS,
  PLACE_KEYWORD_MAX_LEN,
  KAKAO_BRIDGE_DESCRIPTION,
  kakaoNavRuntime,
  extractPlaceId,
  findKakaoTarget,
  fallbackKakaoText,
  parsePlaceHtml,
  parseCoords,
  resolveKakaoShare,
  looksLikeAddress,
  isPlaceKeyword,
  isAddressQuery,
  stripPhones,
  maskPhones,
  cleanAddressForSearch,
  kakaoKeywordSearchUrl,
  kakaoOfficialKeywordUrl,
  kakaoOfficialAddressUrl,
  resolvePlaceKeyword,
  resolveAddressQuery,
} = await import('../src/kakaoNav.js');

delete process.env.KAKAO_REST_API_KEY;

kakaoNavRuntime.fetch = () => {
  throw new Error('global fetch blocked');
};

assert.equal(KAKAO_SHORT_TIMEOUT_MS, 3_000);
assert.equal(KAKAO_PLACE_TIMEOUT_MS, 3_000);
assert.equal(KAKAO_SEARCH_TIMEOUT_MS, 3_000);
assert.equal(KAKAO_RESOLVE_BUDGET_MS, 5_000);
assert.equal(KAKAO_MAX_REDIRECTS, 3);
assert.equal(PLACE_KEYWORD_MAX_LEN, 40);
assert.ok(KAKAO_SEARCH_TIMEOUT_MS <= KAKAO_RESOLVE_BUDGET_MS);
assert.ok(KAKAO_RESOLVE_BUDGET_MS < 25_000);

const botSrc = fs.readFileSync(new URL('../src/bot.js', import.meta.url), 'utf8');
const kakaoSrc = fs.readFileSync(new URL('../src/kakaoNav.js', import.meta.url), 'utf8');
assert.match(botSrc, /const deadline = Date\.now\(\) \+ SAY_BUDGET_MS/);
assert.equal(kakaoSrc.includes('navigation_gps_request('), false);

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

function placeHtml(place, { address = place.address, name = place.name, image } = {}) {
  const m = image ?? `http://staticmap.kakao.com/staticmap/og?type=place&amp;srs=wgs84&amp;size=400x200&amp;service=placeweb&amp;m=${place.lon}%2C${place.lat}`;
  return `<!doctype html><html><head>
<meta content="${name}" property="og:title">
<meta content='${address}' property='og:description'>
<meta name="twitter:image" content="${m}">
</head><body><!-- SECRET_HTML_MARKER set-cookie: session=sekrit --><p>${KAKAO_BRIDGE_DESCRIPTION}</p></body></html>`;
}

function redirect(id) {
  return new Response('SECRET_SHORT_BODY', {
    status: 301,
    headers: {
      location: `https://applink.map.kakao.com/place?id=${id}&t_src=share&t_ch=copy_url&t_obj=place`,
      'set-cookie': 'session=sekrit; HttpOnly',
    },
  });
}

function routesFor(place, html = placeHtml(place)) {
  return [
    {
      match: (u) => u === `https://kko.to/${place.code}`,
      handle: () => redirect(place.id),
    },
    {
      match: (u) => u === `https://place.map.kakao.com/${place.id}`,
      handle: () => new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html', 'set-cookie': 'session=sekrit' },
      }),
    },
  ];
}

function mockFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET', redirect: init.redirect, headers: { ...(init.headers || {}) } });
    if (init.method && init.method !== 'GET') throw new Error(`method ${init.method}`);
    const route = routes.find((r) => r.match(u));
    if (!route) throw new Error(`unexpected url ${u}`);
    return route.handle(u, init);
  };
  fn.calls = calls;
  return fn;
}

function assertClean(result) {
  const dumped = JSON.stringify(result);
  for (const secret of ['SECRET_HTML_MARKER', 'SECRET_SHORT_BODY', 'sekrit', 'set-cookie', '<meta', 'staticmap', 't_src', 'User-Agent', 'navigation_gps']) {
    assert.equal(dumped.includes(secret), false, secret);
  }
}

function assertBrowserGet(call) {
  assert.equal(call.method, 'GET');
  assert.match(call.headers['User-Agent'] || '', /Mozilla\/5\.0/);
  assert.match(call.headers['User-Agent'] || '', /Chrome\//);
  const keys = Object.keys(call.headers).map((k) => k.toLowerCase());
  assert.equal(keys.includes('cookie'), false);
  assert.equal(keys.includes('authorization'), false);
  assert.equal(keys.includes('x-api-key'), false);
}

async function within(ms, fn) {
  let timer;
  try {
    return await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('test watchdog')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

assert.deepEqual(extractPlaceId('https://applink.map.kakao.com/place?id=863978973&t_src=share'), { id: '863978973' });
assert.deepEqual(extractPlaceId('https://applink.map.kakao.com/place?t_obj=place&id=2085053495'), { id: '2085053495' });
assert.deepEqual(extractPlaceId('https://place.map.kakao.com/863978973'), { id: '863978973' });
assert.equal(extractPlaceId('https://applink.map.kakao.com/place?id=abc')?.invalid, true);
assert.equal(extractPlaceId('https://place.map.kakao.com/main/v/863978973'), null);
assert.equal(parseCoords('http://staticmap.kakao.com/og?m=127.06556320330435%2C37.503307206862').lon, NOBLE.lon);
assert.equal(parseCoords('http://staticmap.kakao.com/og?m=127.06556320330435%2C37.503307206862').lat, NOBLE.lat);
assert.deepEqual(parseCoords('http://staticmap.kakao.com/og?m=999%2C999'), {});

{
  const parsed = parsePlaceHtml(placeHtml(NOBLE));
  assert.equal(parsed.name, NOBLE.name);
  assert.equal(parsed.address, NOBLE.address);
  assert.equal(parsed.lon, NOBLE.lon);
  assert.equal(parsed.lat, NOBLE.lat);
  const swapped = parsePlaceHtml('<meta content="이름 &amp; 상호" property="og:title"><meta property="og:description" content="서울 &amp; 강남">');
  assert.equal(swapped.name, '이름 & 상호');
  assert.equal(swapped.address, '서울 & 강남');
}

for (const place of [NOBLE, CHEONGDAM]) {
  const fetchImpl = mockFetch(routesFor(place));
  const result = await resolveKakaoShare(place.share, { fetch: fetchImpl });
  assert.equal(result.kakao, true);
  assert.equal(result.resolved, true);
  assert.equal(result.text, `${place.name} ${place.address}`);
  assert.equal(result.id, place.id);
  assert.equal(result.name, place.name);
  assert.equal(result.address, place.address);
  assert.equal(result.lon, place.lon);
  assert.equal(result.lat, place.lat);
  assert.equal(result.text.includes('kko.to'), false);
  assert.equal(result.text.includes('[카카오맵]'), false);
  assert.equal(result.text.includes(String(place.lon)), false);
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), [
    `https://kko.to/${place.code}`,
    `https://place.map.kakao.com/${place.id}`,
  ]);
  assert.equal(fetchImpl.calls[0].redirect, 'manual');
  assert.equal(fetchImpl.calls[1].redirect, 'manual');
  for (const call of fetchImpl.calls) assertBrowserGet(call);
  assert.equal(fetchImpl.calls.some((c) => c.url.includes('/main/v/')), false);
  assert.equal(fetchImpl.calls.some((c) => c.url.includes('applink.map.kakao.com')), false);
  assertClean(result);
}

{
  const share = `[카카오맵] ${NOBLE.name}\nhttps://kko.to/${NOBLE.code}`;
  const fetchImpl = mockFetch(routesFor(NOBLE));
  const result = await resolveKakaoShare(share, { fetch: fetchImpl });
  assert.equal(result.text, `${NOBLE.name} ${NOBLE.address}`);
}

{
  const share = `[카카오맵] ${NOBLE.name} https://applink.map.kakao.com/place?id=${NOBLE.id}&t_src=share`;
  const fetchImpl = mockFetch([routesFor(NOBLE)[1]]);
  const result = await resolveKakaoShare(share, { fetch: fetchImpl });
  assert.equal(result.resolved, true);
  assert.equal(result.text, `${NOBLE.name} ${NOBLE.address}`);
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), [`https://place.map.kakao.com/${NOBLE.id}`]);
  assertClean(result);
}

{
  const share = `[카카오맵] ${CHEONGDAM.name} https://place.map.kakao.com/${CHEONGDAM.id}`;
  const fetchImpl = mockFetch([routesFor(CHEONGDAM)[1]]);
  const result = await resolveKakaoShare(share, { fetch: fetchImpl });
  assert.equal(result.text, `${CHEONGDAM.name} ${CHEONGDAM.address}`);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].method, 'GET');
}

{
  const fetchImpl = mockFetch([
    {
      match: (u) => u.startsWith('https://kko.to/'),
      handle: () => new Response('SECRET_405_BODY', { status: 405, headers: { 'set-cookie': 'session=sekrit' } }),
    },
  ]);
  const result = await resolveKakaoShare(NOBLE.share, { fetch: fetchImpl });
  assert.equal(result.resolved, false);
  assert.equal(result.reason, 'http_405');
  assert.equal(result.text, NOBLE.name);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].method, 'GET');
  assert.equal(fetchImpl.calls[0].redirect, 'manual');
  assertClean(result);

  const empty = await resolveKakaoShare('[카카오맵] https://kko.to/zzzz', { fetch: fetchImpl });
  assert.equal(empty.text, '');
  assert.equal(empty.reason, 'http_405');
}

{
  const started = Date.now();
  let placeCalls = 0;
  const result = await within(800, () => resolveKakaoShare(NOBLE.share, {
    fetch: (url) => {
      if (String(url).includes('place.map.kakao.com')) placeCalls += 1;
      return new Promise(() => {});
    },
    shortTimeoutMs: 40,
    budgetMs: 5_000,
    placeTimeoutMs: 40,
  }));
  assert.equal(result.reason, 'timeout');
  assert.equal(result.resolved, false);
  assert.equal(result.text, NOBLE.name);
  assert.equal(placeCalls, 0);
  assert.ok(Date.now() - started < 500, `elapsed ${Date.now() - started}`);
}

{
  const started = Date.now();
  const fetchImpl = mockFetch([
    routesFor(NOBLE)[0],
    { match: () => true, handle: () => new Promise(() => {}) },
  ]);
  const result = await within(800, () => resolveKakaoShare(NOBLE.share, {
    fetch: fetchImpl,
    budgetMs: 70,
    shortTimeoutMs: 3_000,
    placeTimeoutMs: 3_000,
  }));
  assert.equal(result.reason, 'timeout');
  assert.equal(result.id, NOBLE.id);
  assert.equal(result.text, NOBLE.name);
  assert.equal(fetchImpl.calls.some((c) => c.url === `https://place.map.kakao.com/${NOBLE.id}`), true);
  assert.ok(Date.now() - started < 500, `elapsed ${Date.now() - started}`);
  assertClean(result);
}

{
  const fetchImpl = mockFetch([
    {
      match: () => true,
      handle: () => new Response('', { status: 302, headers: { location: 'https://example.com/not-a-place' } }),
    },
  ]);
  const result = await resolveKakaoShare('[카카오맵] 어디선가 https://kko.to/notplace', { fetch: fetchImpl });
  assert.equal(result.reason, 'no_place_id');
  assert.equal(result.text, '어디선가');
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), ['https://kko.to/notplace']);
  assert.equal(JSON.stringify(result).includes('example.com'), false);
}

{
  const fetchImpl = mockFetch([
    {
      match: (u) => u === 'https://kko.to/bridge',
      handle: () => new Response('', { status: 301, headers: { location: 'https://map.kakao.com/' } }),
    },
  ]);
  const result = await resolveKakaoShare('[카카오맵] 집 https://kko.to/bridge', { fetch: fetchImpl });
  assert.equal(result.reason, 'no_place_id');
  assert.equal(result.text, '집');
  assert.equal(fetchImpl.calls.length, 1);
}

{
  const fetchImpl = mockFetch([
    {
      match: () => true,
      handle: () => new Response('', {
        status: 301,
        headers: { location: 'https://applink.map.kakao.com/place?id=abc&t_src=share' },
      }),
    },
  ]);
  const result = await resolveKakaoShare(NOBLE.share, { fetch: fetchImpl });
  assert.equal(result.reason, 'non_numeric_id');
  assert.equal(result.text, NOBLE.name);
  assert.equal(fetchImpl.calls.length, 1);
}

{
  let calls = 0;
  const result = await resolveKakaoShare(
    `[카카오맵] ${NOBLE.name} https://applink.map.kakao.com/place?id=not-numeric`,
    { fetch: () => { calls += 1; throw new Error('should not fetch'); } },
  );
  assert.equal(calls, 0);
  assert.equal(result.reason, 'non_numeric_id');
  assert.equal(result.text, NOBLE.name);
}

{
  const fetchImpl = mockFetch([
    routesFor(NOBLE)[0],
    {
      match: (u) => u.startsWith('https://place.map.kakao.com/'),
      handle: () => new Response('SECRET_HTML_MARKER', { status: 404 }),
    },
  ]);
  const result = await resolveKakaoShare(NOBLE.share, { fetch: fetchImpl });
  assert.equal(result.reason, 'http_404');
  assert.equal(result.id, NOBLE.id);
  assert.equal(result.text, NOBLE.name);
  assertClean(result);
}

{
  const fetchImpl = mockFetch([
    routesFor(NOBLE)[0],
    {
      match: () => true,
      handle: () => new Response('SECRET_HTML_MARKER', {
        status: 302,
        headers: { location: 'https://evil.example/phish' },
      }),
    },
  ]);
  const result = await resolveKakaoShare(NOBLE.share, { fetch: fetchImpl });
  assert.equal(result.reason, 'http_302');
  assert.equal(result.text, NOBLE.name);
  assert.equal(fetchImpl.calls.some((c) => c.url.includes('evil.example')), false);
  assertClean(result);
}

{
  const html = placeHtml(NOBLE, { address: KAKAO_BRIDGE_DESCRIPTION });
  const result = await resolveKakaoShare(NOBLE.share, { fetch: mockFetch(routesFor(NOBLE, html)) });
  assert.equal(result.reason, 'bridge_description');
  assert.equal(result.resolved, false);
  assert.equal(result.text, NOBLE.name);
  assert.equal(result.address, undefined);
  assert.equal(result.text.includes('좋은 곳'), false);
}

{
  const spaced = KAKAO_BRIDGE_DESCRIPTION.replace('좋은 곳', '좋은  곳');
  const html = placeHtml(NOBLE, { address: spaced });
  const result = await resolveKakaoShare(NOBLE.share, { fetch: mockFetch(routesFor(NOBLE, html)) });
  assert.equal(result.reason, 'bridge_description');
}

{
  const noDesc = `<html><head><meta property="og:title" content="${NOBLE.name}"></head></html>`;
  const result = await resolveKakaoShare(NOBLE.share, { fetch: mockFetch(routesFor(NOBLE, noDesc)) });
  assert.equal(result.reason, 'missing_description');
  assert.equal(result.text, NOBLE.name);
}

{
  const result = await resolveKakaoShare(NOBLE.share, {
    fetch: mockFetch(routesFor(NOBLE, `<html><head><meta property="og:description" content="${NOBLE.address}"></head></html>`)),
  });
  assert.equal(result.reason, 'missing_title');
}

{
  const calls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    calls.push(u);
    const code = u.split('/').pop();
    const next = { a: 'b', b: 'c', c: 'd' }[code];
    return new Response('', { status: 302, headers: { location: `https://kko.to/${next}` } });
  };
  const result = await resolveKakaoShare('[카카오맵] 장소 https://kko.to/a', { fetch: fetchImpl });
  assert.deepEqual(calls, ['https://kko.to/a', 'https://kko.to/b', 'https://kko.to/c']);
  assert.equal(result.reason, 'too_many_redirects');
  assert.equal(result.text, '장소');
}

{
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    calls.push(u);
    assert.equal(init.method, 'GET');
    if (u === `https://place.map.kakao.com/${NOBLE.id}`) {
      return new Response(placeHtml(NOBLE), { status: 200 });
    }
    const code = u.split('/').pop();
    const next = {
      a: 'https://kko.to/b',
      b: 'https://kko.to/c',
      c: `https://applink.map.kakao.com/place?id=${NOBLE.id}&t_src=share`,
    }[code];
    return new Response('', { status: 302, headers: { location: next } });
  };
  const result = await resolveKakaoShare(`[카카오맵] ${NOBLE.name} https://kko.to/a`, { fetch: fetchImpl });
  assert.equal(result.resolved, true);
  assert.equal(result.text, `${NOBLE.name} ${NOBLE.address}`);
  assert.deepEqual(calls, [
    'https://kko.to/a',
    'https://kko.to/b',
    'https://kko.to/c',
    `https://place.map.kakao.com/${NOBLE.id}`,
  ]);
}

{
  const plain = '서울 강남구 영동대로 325';
  let calls = 0;
  const result = await resolveKakaoShare(plain, { fetch: () => { calls += 1; throw new Error('no'); } });
  assert.equal(calls, 0);
  assert.equal(result.kakao, false);
  assert.equal(result.text, plain);
}

{
  const naver = '[네이버 지도]\n청담이룸의원\n서울 강남구 삼성로 620\nhttps://naver.me/xAbCdEfGh';
  let calls = 0;
  const result = await resolveKakaoShare(naver, { fetch: () => { calls += 1; throw new Error('no'); } });
  assert.equal(calls, 0);
  assert.equal(result.kakao, false);
  assert.equal(result.text, naver);
}

{
  const named = '[카카오맵] 노블발렌티 대치점';
  let calls = 0;
  const result = await resolveKakaoShare(named, { fetch: () => { calls += 1; throw new Error('no'); } });
  assert.equal(calls, 0);
  assert.equal(result.kakao, false);
  assert.equal(result.text, named);
}

{
  const oldJson = 'https://place.map.kakao.com/main/v/863978973';
  let calls = 0;
  const result = await resolveKakaoShare(oldJson, { fetch: () => { calls += 1; throw new Error('no'); } });
  assert.equal(calls, 0);
  assert.equal(result.kakao, false);
  assert.equal(result.text, oldJson);
}

{
  const fetchImpl = mockFetch([
    { match: () => true, handle: () => { throw new Error('network down SECRET'); } },
  ]);
  const result = await resolveKakaoShare(NOBLE.share, { fetch: fetchImpl });
  assert.equal(result.reason, 'fetch_error');
  assert.equal(result.text, NOBLE.name);
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
  assert.equal(JSON.stringify(result).includes('network down'), false);
}

{
  assert.equal(fallbackKakaoText('[카카오맵]   노블   발렌티\nhttps://kko.to/x'), '노블 발렌티');
  assert.equal(fallbackKakaoText('[ 카카오맵 ] https://place.map.kakao.com/1'), '');
  assert.equal(findKakaoTarget('서울시 강남구 테헤란로'), null);
  assert.equal(findKakaoTarget('[네이버 지도] https://naver.me/abc') , null);
  assert.equal(findKakaoTarget('kko.to/_7zylEDwb4')?.url, 'https://kko.to/_7zylEDwb4');
  assert.equal(findKakaoTarget('(https://kko.to/uQJ6bS02P_).')?.url, 'https://kko.to/uQJ6bS02P_');
}

{
  const far = placeHtml(NOBLE, { image: 'http://staticmap.kakao.com/og?m=999%2C999' });
  const result = await resolveKakaoShare(NOBLE.share, { fetch: mockFetch(routesFor(NOBLE, far)) });
  assert.equal(result.resolved, true);
  assert.equal(result.text, `${NOBLE.name} ${NOBLE.address}`);
  assert.equal(result.lon, undefined);
  assert.equal(result.lat, undefined);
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
const FAKE_REST_KEY = '0123456789abcdef';

function searchJson(place, { road = place.road, name = place.name, id = place.id, jibun = '경기 포천시 소흘읍 송우리 728-3' } = {}) {
  return JSON.stringify({
    place: [
      {
        confirmid: id,
        name,
        new_address: road,
        address: jibun,
        lon: place.lon,
        lat: place.lat,
        tel: 'SECRET_TEL',
        img: 'SECRET_IMG',
      },
      {
        confirmid: '618375990',
        name: '송추가마골 포천송우점 주차장',
        new_address: road,
        address: '주차장주소',
        tel: 'SECRET_TEL',
      },
    ],
  });
}

function assertNoKeywordSecret(result) {
  const dumped = JSON.stringify(result);
  for (const secret of ['SECRET_TEL', 'SECRET_IMG', 'SECRET_HTML_MARKER', 'sekrit', 'set-cookie', FAKE_REST_KEY, 'KakaoAK', '주차장']) {
    assert.equal(dumped.includes(secret), false, secret);
  }
}

assert.equal(isPlaceKeyword(KAMAGOL.keyword), true);
assert.equal(looksLikeAddress(KAMAGOL.keyword), false);
assert.equal(isPlaceKeyword('스타벅스 강남점'), true);
assert.equal(isPlaceKeyword('서울역'), true);
assert.equal(isPlaceKeyword('강남구청'), true);
assert.equal(isPlaceKeyword('포천시외버스터미널'), true);
assert.equal(isPlaceKeyword('서울시 스타벅스'), true);
assert.equal(isPlaceKeyword('가'.repeat(PLACE_KEYWORD_MAX_LEN)), true);
assert.equal(isPlaceKeyword('가'.repeat(PLACE_KEYWORD_MAX_LEN + 1)), false);
assert.equal(isPlaceKeyword('가'.repeat(250)), false);
assert.equal(isPlaceKeyword(''), false);
assert.equal(isPlaceKeyword('  '), false);
assert.equal(isPlaceKeyword('a'), false);
assert.equal(isPlaceKeyword('12345'), false);
assert.equal(isPlaceKeyword('Starbucks Gangnam'), false);
assert.equal(looksLikeAddress('서울시 강남구 테헤란로'), true);
assert.equal(isPlaceKeyword('서울시 강남구 테헤란로'), false);
assert.equal(looksLikeAddress('서울시 강남구 테헤란로 152'), true);
assert.equal(looksLikeAddress('서울 강남구 영동대로 325'), true);
assert.equal(isPlaceKeyword('서울 강남구 영동대로 325'), false);
assert.equal(looksLikeAddress('테헤란로 152'), true);
assert.equal(looksLikeAddress('문을 잠가 주세요 그리고 트렁크 열어 서울시 잠금동 12'), true);
assert.equal(isPlaceKeyword('문을 잠가 주세요 그리고 트렁크 열어 서울시 잠금동 12'), false);
assert.equal(looksLikeAddress('역삼동 123-4'), true);
assert.equal(looksLikeAddress('종로1가 50'), true);
assert.equal(looksLikeAddress('경기도 포천시'), true);
assert.equal(looksLikeAddress('해운대구'), true);
assert.equal(isPlaceKeyword('해운대구'), false);
assert.equal(looksLikeAddress('서울시 12'), true);
assert.equal(isPlaceKeyword('[네이버 지도]\n청담이룸의원\n서울 강남구 삼성로 620\nhttps://naver.me/xAbCdEfGh'), false);
assert.equal(isPlaceKeyword(NOBLE.share), false);
assert.equal(isPlaceKeyword('kko.to/_7zylEDwb4'), false);
assert.equal(isPlaceKeyword('https://map.kakao.com/'), false);

{
  const kw = KAMAGOL.keyword;
  let calls = 0;
  const share = await resolveKakaoShare(kw, { fetch: () => { calls += 1; throw new Error('no'); } });
  assert.equal(calls, 0);
  assert.equal(share.kakao, false);
  assert.equal(share.text, kw);
}

for (const plain of [
  '서울시 강남구 테헤란로',
  '서울 강남구 영동대로 325',
  '문을 잠가 주세요 그리고 트렁크 열어 서울시 잠금동 12',
  '[네이버 지도]\n청담이룸의원\n서울 강남구 삼성로 620\nhttps://naver.me/xAbCdEfGh',
  NOBLE.share,
  '가'.repeat(250),
]) {
  let calls = 0;
  const result = await resolvePlaceKeyword(plain, { fetch: () => { calls += 1; throw new Error('no'); } });
  assert.equal(calls, 0, plain);
  assert.equal(result.keyword, false);
  assert.equal(result.kakao, false);
  assert.equal(result.text, plain);
}

{
  const fetchImpl = mockFetch([
    {
      match: (u) => u === kakaoKeywordSearchUrl(KAMAGOL.keyword),
      handle: () => new Response(searchJson(KAMAGOL), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': 'session=sekrit' },
      }),
    },
    {
      match: (u) => u === `https://place.map.kakao.com/${KAMAGOL.id}`,
      handle: () => new Response(placeHtml(KAMAGOL), {
        status: 200,
        headers: { 'content-type': 'text/html', 'set-cookie': 'session=sekrit' },
      }),
    },
  ]);
  const result = await resolvePlaceKeyword(`  ${KAMAGOL.keyword}\n`, { fetch: fetchImpl });
  assert.equal(result.keyword, true);
  assert.equal(result.resolved, true);
  assert.equal(result.text, `${KAMAGOL.name} ${KAMAGOL.address}`);
  assert.equal(result.id, KAMAGOL.id);
  assert.equal(result.name, KAMAGOL.name);
  assert.equal(result.address, KAMAGOL.address);
  assert.equal(result.lon, KAMAGOL.lon);
  assert.equal(result.lat, KAMAGOL.lat);
  assert.equal(result.text.includes(KAMAGOL.road) && result.address !== KAMAGOL.road, true);
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), [
    kakaoKeywordSearchUrl(KAMAGOL.keyword),
    `https://place.map.kakao.com/${KAMAGOL.id}`,
  ]);
  assert.equal(fetchImpl.calls[0].redirect, 'manual');
  assert.equal(fetchImpl.calls[1].redirect, 'manual');
  for (const call of fetchImpl.calls) assertBrowserGet(call);
  assert.equal(fetchImpl.calls.some((c) => c.url.includes('618375990')), false);
  assert.equal(fetchImpl.calls.some((c) => c.url.includes('dapi.kakao.com')), false);
  assertNoKeywordSecret(result);
  assertClean(result);
}

{
  const raw = '  없는장소이름  ';
  const fetchImpl = mockFetch([
    {
      match: (u) => u === kakaoKeywordSearchUrl('없는장소이름'),
      handle: () => new Response(JSON.stringify({ place: [], tel: 'SECRET_TEL' }), {
        status: 200,
        headers: { 'set-cookie': 'session=sekrit' },
      }),
    },
  ]);
  const result = await resolvePlaceKeyword(raw, { fetch: fetchImpl });
  assert.equal(result.resolved, false);
  assert.equal(result.reason, 'no_result');
  assert.equal(result.text, raw);
  assert.equal(result.id, undefined);
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), [kakaoKeywordSearchUrl('없는장소이름')]);
  assertNoKeywordSecret(result);
}

{
  const started = Date.now();
  let calls = 0;
  const result = await within(800, () => resolvePlaceKeyword(KAMAGOL.keyword, {
    fetch: () => {
      calls += 1;
      return new Promise(() => {});
    },
    searchTimeoutMs: 40,
    placeTimeoutMs: 40,
    budgetMs: 5_000,
  }));
  assert.equal(result.reason, 'timeout');
  assert.equal(result.resolved, false);
  assert.equal(result.keyword, true);
  assert.equal(result.text, KAMAGOL.keyword);
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 500, `elapsed ${Date.now() - started}`);
  assertNoKeywordSecret(result);
}

{
  const fetchImpl = mockFetch([
    {
      match: (u) => u === kakaoKeywordSearchUrl(KAMAGOL.keyword),
      handle: () => new Response(searchJson(KAMAGOL), { status: 200 }),
    },
    {
      match: () => true,
      handle: () => new Response('SECRET_HTML_MARKER', { status: 404, headers: { 'set-cookie': 'session=sekrit' } }),
    },
  ]);
  const result = await resolvePlaceKeyword(KAMAGOL.keyword, { fetch: fetchImpl });
  assert.equal(result.resolved, true);
  assert.equal(result.text, `${KAMAGOL.name} ${KAMAGOL.road}`);
  assert.equal(result.address, KAMAGOL.road);
  assert.equal(result.id, KAMAGOL.id);
  assertNoKeywordSecret(result);
}

{
  const started = Date.now();
  const fetchImpl = mockFetch([
    {
      match: (u) => u === kakaoKeywordSearchUrl(KAMAGOL.keyword),
      handle: () => new Response(searchJson(KAMAGOL, { road: '', jibun: '' }), { status: 200 }),
    },
    { match: () => true, handle: () => new Promise(() => {}) },
  ]);
  const result = await within(800, () => resolvePlaceKeyword(KAMAGOL.keyword, {
    fetch: fetchImpl,
    budgetMs: 5_000,
    searchTimeoutMs: 3_000,
    placeTimeoutMs: 40,
  }));
  assert.equal(result.resolved, false);
  assert.equal(result.reason, 'timeout');
  assert.equal(result.text, KAMAGOL.keyword);
  assert.equal(result.id, KAMAGOL.id);
  assert.equal(result.name, undefined);
  assert.ok(Date.now() - started < 500, `elapsed ${Date.now() - started}`);
  assertNoKeywordSecret(result);
}

{
  const fetchImpl = mockFetch([
    {
      match: (u) => u === kakaoKeywordSearchUrl('깨진응답'),
      handle: () => new Response('<html>SECRET_HTML_MARKER</html>', { status: 200 }),
    },
  ]);
  const result = await resolvePlaceKeyword('깨진응답', { fetch: fetchImpl });
  assert.equal(result.reason, 'bad_json');
  assert.equal(result.text, '깨진응답');
  assertNoKeywordSecret(result);
}

{
  const fetchImpl = mockFetch([
    {
      match: (u) => u === kakaoOfficialKeywordUrl(KAMAGOL.keyword),
      handle: (_u, init) => {
        assert.equal(init.headers.Authorization, `KakaoAK ${FAKE_REST_KEY}`);
        assert.equal(init.method, 'GET');
        return new Response(JSON.stringify({
          documents: [{
            id: KAMAGOL.id,
            place_name: KAMAGOL.name,
            road_address_name: KAMAGOL.road,
            address_name: '지번',
            x: String(KAMAGOL.lon),
            y: String(KAMAGOL.lat),
            phone: 'SECRET_TEL',
          }, {
            id: '618375990',
            place_name: '주차장',
            road_address_name: KAMAGOL.road,
          }],
        }), { status: 200, headers: { 'set-cookie': 'sekrit' } });
      },
    },
    {
      match: (u) => u === `https://place.map.kakao.com/${KAMAGOL.id}`,
      handle: () => new Response(placeHtml(KAMAGOL), { status: 200 }),
    },
  ]);
  const result = await resolvePlaceKeyword(KAMAGOL.keyword, { fetch: fetchImpl, apiKey: FAKE_REST_KEY });
  assert.equal(result.text, `${KAMAGOL.name} ${KAMAGOL.address}`);
  assert.equal(result.id, KAMAGOL.id);
  assert.equal(fetchImpl.calls.some((c) => c.url.includes('search.map.kakao.com')), false);
  assert.equal(fetchImpl.calls.some((c) => c.url.includes(FAKE_REST_KEY)), false);
  assertNoKeywordSecret(result);
}

{
  process.env.KAKAO_REST_API_KEY = FAKE_REST_KEY;
  try {
    const fetchImpl = mockFetch([
      {
        match: (u) => u === kakaoKeywordSearchUrl(KAMAGOL.keyword),
        handle: () => new Response(searchJson(KAMAGOL), { status: 200 }),
      },
      {
        match: (u) => u === `https://place.map.kakao.com/${KAMAGOL.id}`,
        handle: () => new Response(placeHtml(KAMAGOL), { status: 200 }),
      },
    ]);
    const result = await resolvePlaceKeyword(KAMAGOL.keyword, { fetch: fetchImpl, apiKey: '' });
    assert.equal(result.resolved, true);
    assert.equal(fetchImpl.calls[0].url, kakaoKeywordSearchUrl(KAMAGOL.keyword));
    assert.equal(fetchImpl.calls[0].headers.Authorization, undefined);
    assert.equal(JSON.stringify(result).includes(FAKE_REST_KEY), false);
  } finally {
    delete process.env.KAKAO_REST_API_KEY;
  }
}

{
  process.env.KAKAO_REST_API_KEY = FAKE_REST_KEY;
  try {
    const fetchImpl = mockFetch([
      {
        match: (u) => u.startsWith('https://dapi.kakao.com/'),
        handle: () => new Response('SECRET_TEL', { status: 401, headers: { 'set-cookie': 'sekrit' } }),
      },
      {
        match: (u) => u === kakaoKeywordSearchUrl(KAMAGOL.keyword),
        handle: () => new Response(searchJson(KAMAGOL), { status: 200 }),
      },
      {
        match: (u) => u === `https://place.map.kakao.com/${KAMAGOL.id}`,
        handle: () => new Response(placeHtml(KAMAGOL), { status: 200 }),
      },
    ]);
    const result = await resolvePlaceKeyword(KAMAGOL.keyword, { fetch: fetchImpl });
    assert.equal(result.resolved, true);
    assert.equal(result.text, `${KAMAGOL.name} ${KAMAGOL.address}`);
    assert.deepEqual(fetchImpl.calls.map((c) => c.url), [
      kakaoOfficialKeywordUrl(KAMAGOL.keyword),
      kakaoKeywordSearchUrl(KAMAGOL.keyword),
      `https://place.map.kakao.com/${KAMAGOL.id}`,
    ]);
    assert.equal(fetchImpl.calls[0].headers.Authorization, `KakaoAK ${FAKE_REST_KEY}`);
    assertNoKeywordSecret(result);
  } finally {
    delete process.env.KAKAO_REST_API_KEY;
  }
}

const GURO_FULL = '서울시 구로구 구로3동 197-7 에이스테크노타워2차 501호 송우전자 곡일태 010 8873 0008';
const GURO_SHORT = '서울시 구로구 구로3동 197-7 에이스테크노타워2차 501호';
const GURO_QUERY = '서울시 구로구 구로3동 197-7 에이스테크노타워2차';
const GURO_ROAD = '서울 구로구 디지털로31길 19';
const GURO_NAME = '에이스테크노타워 2차';
const GURO_ID = '17360546';

assert.equal(cleanAddressForSearch(GURO_FULL), GURO_QUERY);
assert.equal(cleanAddressForSearch(GURO_SHORT), GURO_QUERY);
assert.equal(cleanAddressForSearch('서울시 구로구 구로3동 197-7'), '서울시 구로구 구로3동 197-7');
assert.equal(stripPhones(GURO_FULL).includes('8873'), false);
assert.equal(stripPhones(GURO_FULL).includes('0008'), false);
assert.equal(stripPhones(GURO_FULL).includes('197-7'), true);
assert.equal(stripPhones('02-1234-5678 서울시 강남구').includes('1234'), false);
assert.equal(stripPhones('031 234 5678').trim(), '');
assert.equal(stripPhones('010.8873.0008').includes('8873'), false);
assert.equal(maskPhones(GURO_FULL).includes('8873'), false);
assert.equal(maskPhones(GURO_FULL).includes('0008'), false);
assert.equal(maskPhones(GURO_FULL).includes('010-****-****'), true);
assert.equal(maskPhones('02 1234 5678').includes('02-****-****'), true);
assert.equal(maskPhones('197-7').includes('197-7'), true);
assert.equal(isAddressQuery(GURO_FULL), true);
assert.equal(isAddressQuery(GURO_SHORT), true);
assert.equal(isPlaceKeyword(GURO_FULL), false);
assert.equal(isAddressQuery('[네이버 지도] 서울 강남구 삼성로 620 https://naver.me/abc'), false);
assert.equal(isAddressQuery(NOBLE.share), false);
assert.equal(isAddressQuery(KAMAGOL.keyword), false);

function guroSearchJson() {
  return JSON.stringify({
    addr_count: 1,
    address: [{
      docid: 'J149443306',
      addr: '서울 구로구 구로동 197-7',
      related_prefix_address: '서울 구로구',
      related_address: '디지털로31길 19^476511,1107077',
      related_address_building_name: '에이스테크노타워Ⅱ',
      lon: '126.893689871264',
      lat: '37.484935321959',
    }],
    place: [
      {
        confirmid: '8238486',
        name: 'IBK기업은행 구로디지털',
        new_address: GURO_ROAD,
        address: '서울 구로구 구로동 197-7',
        tel: 'SECRET_TEL',
      },
      {
        confirmid: GURO_ID,
        name: GURO_NAME,
        new_address: GURO_ROAD,
        address: '서울 구로구 구로동 197-7',
        tel: 'SECRET_TEL',
      },
      {
        confirmid: '1320908298',
        name: '에이스테크노타워2차 주차장',
        new_address: '',
        tel: 'SECRET_TEL',
      },
    ],
  });
}

function guroRoutes() {
  return [{
    match: (u) => u === kakaoKeywordSearchUrl(GURO_QUERY),
    handle: () => new Response(guroSearchJson(), {
      status: 200,
      headers: { 'content-type': 'application/json', 'set-cookie': 'session=sekrit' },
    }),
  }];
}

for (const raw of [GURO_FULL, GURO_SHORT]) {
  let calls = 0;
  const share = await resolvePlaceKeyword(raw, { fetch: () => { calls += 1; throw new Error('no'); } });
  assert.equal(calls, 0);
  assert.equal(share.keyword, false);
  assert.equal(share.text, raw);
  const fetchImpl = mockFetch(guroRoutes());
  const result = await resolveAddressQuery(raw, { fetch: fetchImpl, apiKey: '' });
  assert.equal(result.addressQuery, true);
  assert.equal(result.resolved, true);
  assert.equal(result.text, `${GURO_NAME} ${GURO_ROAD}`);
  assert.equal(result.name, GURO_NAME);
  assert.equal(result.address, GURO_ROAD);
  assert.equal(result.id, GURO_ID);
  assert.equal(result.text.includes('501'), false);
  assert.equal(result.text.includes('송우전자'), false);
  assert.equal(result.text.includes('곡일태'), false);
  assert.equal(result.text.includes('8873'), false);
  assert.equal(result.text.includes('IBK'), false);
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), [kakaoKeywordSearchUrl(GURO_QUERY)]);
  assert.equal(fetchImpl.calls[0].headers.Authorization, undefined);
  assert.equal(fetchImpl.calls.some((c) => c.url.includes('place.map.kakao.com')), false);
  assertNoKeywordSecret(result);
  assert.equal(JSON.stringify(result).includes('8873'), false);
}

{
  const raw = '서울시 구로구 구로3동 197-7 501호';
  const fetchImpl = mockFetch([{
    match: (u) => u === kakaoKeywordSearchUrl('서울시 구로구 구로3동 197-7'),
    handle: () => new Response(guroSearchJson(), { status: 200 }),
  }]);
  const result = await resolveAddressQuery(raw, { fetch: fetchImpl, apiKey: '' });
  assert.equal(result.text, `${GURO_NAME} ${GURO_ROAD}`);
  assert.equal(result.id, GURO_ID);
  assert.equal(result.text.includes('501'), false);
}

{
  const official = {
    meta: { total_count: 1 },
    documents: [{
      address_name: '서울 구로구 구로동 197-7',
      x: '126.89376718',
      y: '37.48487602',
      road_address: { address_name: GURO_ROAD, building_name: '에이스테크노타워2차' },
      phone: 'SECRET_TEL',
    }],
  };
  for (const raw of [GURO_FULL, GURO_SHORT]) {
    const fetchImpl = mockFetch([{
      match: (u) => u === kakaoOfficialAddressUrl(GURO_QUERY),
      handle: (_u, init) => {
        assert.equal(init.headers.Authorization, `KakaoAK ${FAKE_REST_KEY}`);
        return new Response(JSON.stringify(official), { status: 200, headers: { 'set-cookie': 'sekrit' } });
      },
    }]);
    const result = await resolveAddressQuery(raw, { fetch: fetchImpl, apiKey: FAKE_REST_KEY });
    assert.equal(result.resolved, true);
    assert.equal(result.text, `에이스테크노타워2차 ${GURO_ROAD}`);
    assert.equal(result.name, '에이스테크노타워2차');
    assert.equal(result.address, GURO_ROAD);
    assert.equal(fetchImpl.calls.some((c) => c.url.includes('search.map.kakao.com')), false);
    assert.equal(fetchImpl.calls.some((c) => c.url.includes(FAKE_REST_KEY)), false);
    assert.equal(JSON.stringify(result).includes('8873'), false);
    assert.equal(JSON.stringify(result).includes(FAKE_REST_KEY), false);
    assertNoKeywordSecret(result);
  }
}

{
  const fetchImpl = mockFetch([
    {
      match: (u) => u.startsWith('https://dapi.kakao.com/v2/local/search/address.json'),
      handle: () => new Response(JSON.stringify({ meta: { total_count: 0 }, documents: [] }), { status: 200 }),
    },
    ...guroRoutes(),
  ]);
  const result = await resolveAddressQuery(GURO_SHORT, { fetch: fetchImpl, apiKey: FAKE_REST_KEY });
  assert.equal(result.text, `${GURO_NAME} ${GURO_ROAD}`);
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), [
    kakaoOfficialAddressUrl(GURO_QUERY),
    kakaoKeywordSearchUrl(GURO_QUERY),
  ]);
}

for (const status of [401, 403]) {
  const fetchImpl = mockFetch([
    {
      match: (u) => u.startsWith('https://dapi.kakao.com/v2/local/search/address.json'),
      handle: () => new Response(JSON.stringify({
        errorType: 'NotAuthorizedError',
        message: 'disabled OPEN_MAP_AND_LOCAL service',
      }), { status, headers: { 'set-cookie': 'sekrit', 'www-authenticate': `KakaoAK ${FAKE_REST_KEY}` } }),
    },
    ...guroRoutes(),
  ]);
  const result = await resolveAddressQuery(GURO_FULL, { fetch: fetchImpl, apiKey: FAKE_REST_KEY });
  assert.equal(result.resolved, true, `status ${status}`);
  assert.equal(result.text, `${GURO_NAME} ${GURO_ROAD}`);
  assert.equal(result.reason, undefined);
  const dumped = JSON.stringify(result);
  assert.equal(dumped.includes('NotAuthorizedError'), false);
  assert.equal(dumped.includes('OPEN_MAP'), false);
  assert.equal(dumped.includes('disabled'), false);
  assert.equal(dumped.includes(FAKE_REST_KEY), false);
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), [
    kakaoOfficialAddressUrl(GURO_QUERY),
    kakaoKeywordSearchUrl(GURO_QUERY),
  ]);
  assertNoKeywordSecret(result);
}

{
  const fetchImpl = mockFetch([
    {
      match: (u) => u.startsWith('https://dapi.kakao.com/'),
      handle: () => new Response(JSON.stringify({
        errorType: 'NotAuthorizedError',
        message: 'disabled OPEN_MAP_AND_LOCAL service',
      }), { status: 403 }),
    },
    {
      match: (u) => u === kakaoKeywordSearchUrl(GURO_QUERY),
      handle: () => new Response(JSON.stringify({ addr_count: 0, address: [], place: [] }), { status: 200 }),
    },
  ]);
  const result = await resolveAddressQuery(GURO_SHORT, { fetch: fetchImpl, apiKey: FAKE_REST_KEY });
  assert.equal(result.resolved, false);
  assert.equal(result.reason, 'no_result');
  assert.equal(result.text.includes('OPEN_MAP'), false);
  assert.equal(result.text.includes('NotAuthorizedError'), false);
  assert.equal(/^[a-z0-9_]+$/.test(result.reason), true);
}

{
  const raw = GURO_FULL;
  const fetchImpl = mockFetch([{
    match: (u) => u === kakaoKeywordSearchUrl(GURO_QUERY),
    handle: () => new Response(JSON.stringify({ addr_count: 0, address: [], place: [], tel: 'SECRET_TEL' }), {
      status: 200,
      headers: { 'set-cookie': 'sekrit' },
    }),
  }]);
  const result = await resolveAddressQuery(raw, { fetch: fetchImpl, apiKey: '' });
  assert.equal(result.resolved, false);
  assert.equal(result.reason, 'no_result');
  assert.equal(result.text.includes('8873'), false);
  assert.equal(result.text.includes('0008'), false);
  assert.equal(result.text.includes('501호'), true);
  assert.equal(result.text.includes('송우전자'), true);
  assert.equal(result.text.includes('에이스테크노타워2차'), true);
  assertNoKeywordSecret(result);
}

{
  const fetchImpl = mockFetch([{
    match: () => true,
    handle: () => new Response(JSON.stringify({
      addr_count: 2,
      address: [{ related_prefix_address: '서울', related_address: '테헤란로 1^1,1', related_address_building_name: '가' }, { related_prefix_address: '서울', related_address: '테헤란로 2^1,1' }],
      place: [],
    }), { status: 200 }),
  }]);
  const result = await resolveAddressQuery('서울시 강남구 테헤란로 152', { fetch: fetchImpl, apiKey: '' });
  assert.equal(result.reason, 'ambiguous');
  assert.equal(result.resolved, false);
  assert.equal(result.text, '서울시 강남구 테헤란로 152');
}

{
  const started = Date.now();
  const result = await within(800, () => resolveAddressQuery(GURO_FULL, {
    fetch: () => new Promise(() => {}),
    apiKey: '',
    searchTimeoutMs: 40,
    budgetMs: 5_000,
  }));
  assert.equal(result.reason, 'timeout');
  assert.equal(result.resolved, false);
  assert.equal(result.text.includes('8873'), false);
  assert.equal(result.text.includes('501호'), true);
  assert.equal(result.text.includes('곡일태'), true);
  assert.ok(Date.now() - started < 500, `elapsed ${Date.now() - started}`);
}

{
  const naver = '[네이버 지도]\n청담이룸의원\n서울 강남구 삼성로 620\nhttps://naver.me/xAbCdEfGh';
  let calls = 0;
  const result = await resolveAddressQuery(naver, { fetch: () => { calls += 1; throw new Error('no'); } });
  assert.equal(calls, 0);
  assert.equal(result.addressQuery, false);
  assert.equal(result.text, naver);
  const share = await resolveAddressQuery(NOBLE.share, { fetch: () => { calls += 1; throw new Error('no'); } });
  assert.equal(calls, 0);
  assert.equal(share.addressQuery, false);
}

console.log('OK kakao-nav');
