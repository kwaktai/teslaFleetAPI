// 카카오맵 공유 문구("[카카오맵] 장소명 https://kko.to/…")에는 주소가 없다.
// kko.to 는 GET + redirect manual 이어야 한다. HEAD 는 405.
// 301 Location 의 applink.map.kakao.com/place?id=<숫자> 에서 id 만 꺼낸 뒤
// place.map.kakao.com/<id> HTML 메타를 읽는다.
//   og:title = 장소 이름
//   og:description = 도로명주소(건물·층 포함)
//   twitter:image 의 m=<lon>%2C<lat> = WGS84 (로그만, navigation_gps_request 로 쓰지 않음)
// 옛 JSON place.map.kakao.com/main/v/<id> 는 404 라 호출하지 않는다.
// 해석 예산은 약 5초. 실패해도 예외를 던지지 않고, 접두어와 URL 을 뺀 장소 이름으로 되돌린다.
//
// 주소도 링크도 없는 장소 이름은 카카오맵 공개 검색
//   GET https://search.map.kakao.com/mapsearch/map.daum?q=<키워드>&msFlag=A&sort=0
// 의 place[0].confirmid 를 쓴다. 키는 필요 없다.
// 이어서 같은 장소 페이지 메타를 읽고, 그게 실패하면 검색 결과의 이름·도로명주소를 쓴다.
// KAKAO_REST_API_KEY 가 있으면 로컬 키워드 API 를 먼저 본다. 없거나 실패하면 공개 검색으로 간다.
// 검색도 요청당 약 3초이고, 장소 페이지와 합쳐 약 5초다. 실패하면 원문을 그대로 둔다.
//
// 주소로 보이는 문장도 같은 예산 안에서 도로명으로 다듬는다.
// 검색 전에 전화번호, 층·호, 주소 뒤에 붙은 사람·상호를 걷어 낸다.
// 키가 있으면 로컬 주소 검색(address.json)을 먼저 보고, 없거나 실패하면 공개 검색의
// address[0] 도로명·건물명을 쓴다. 애매하거나 실패하면 전화번호만 뺀 원문을 보낸다.

export const KAKAO_SHORT_TIMEOUT_MS = 3_000;
export const KAKAO_PLACE_TIMEOUT_MS = 3_000;
export const KAKAO_SEARCH_TIMEOUT_MS = 3_000;
export const KAKAO_RESOLVE_BUDGET_MS = 5_000;
export const KAKAO_MAX_REDIRECTS = 3;
// 장소 이름만 검색한다. 이보다 긴 문장은 주소·메모로 보고 원문을 보낸다.
export const PLACE_KEYWORD_MAX_LEN = 40;
export const KAKAO_BRIDGE_DESCRIPTION = '좋은 곳을 함께 찾아가는 지도, 카카오맵';
export const KAKAO_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PLACE_ID_RE = /^\d{1,20}$/;
const SHORT_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;

// 테스트가 fetch 를 갈아 끼운다. 호출 시점에 읽으므로 대입만으로 바뀐다.
export const kakaoNavRuntime = {
  fetch: (url, init) => globalThis.fetch(url, init),
};

function isTimeout(err) {
  return err?.name === 'AbortError' || err?.name === 'TimeoutError';
}

function safeReason(reason) {
  const s = String(reason || 'error');
  return /^[a-z0-9_]{1,40}$/.test(s) ? s : 'error';
}

function httpReason(status) {
  const n = Number(status);
  if (!Number.isInteger(n) || n < 100 || n > 599) return 'http_error';
  return `http_${n}`;
}

function decodeHtml(s) {
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = Number(n);
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => {
      const cp = parseInt(n, 16);
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : '';
    });
}

function plainMeta(s) {
  return decodeHtml(s).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseAttrs(tag) {
  const attrs = {};
  const re = /([:\w-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(tag))) {
    attrs[m[1].toLowerCase()] = m[3] ?? m[4] ?? m[5] ?? '';
  }
  return attrs;
}

function isBridgeDescription(s) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > 0 && (t === KAKAO_BRIDGE_DESCRIPTION || t.includes(KAKAO_BRIDGE_DESCRIPTION));
}

function isShortHost(hostname) {
  return String(hostname || '').toLowerCase().replace(/\.$/, '') === 'kko.to';
}

function stripUrlTrail(url) {
  return String(url).replace(/[),.;，。]+$/g, '');
}

// applink ?id= 또는 place.map.kakao.com/<id> 에서 숫자 id 만.
// 숫자 아닌 id 는 { invalid: true }. 장소 URL 이 아니면 null.
export function extractPlaceId(input) {
  let u;
  try {
    u = input instanceof URL ? input : new URL(String(input));
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'applink.map.kakao.com' && /^\/place\/?$/.test(u.pathname)) {
    const id = (u.searchParams.get('id') || '').trim();
    if (!id) return { missing: true };
    if (!PLACE_ID_RE.test(id)) return { invalid: true };
    return { id };
  }
  if (host === 'place.map.kakao.com') {
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length !== 1) return null;
    if (!PLACE_ID_RE.test(parts[0])) return { invalid: true };
    return { id: parts[0] };
  }
  return null;
}

// 본문에서 첫 카카오 장소 대상을 찾는다. 없으면 null (네이버·일반 주소는 그대로).
export function findKakaoTarget(raw) {
  const text = String(raw ?? '');
  const found = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    found.push({ index: m.index, url: stripUrlTrail(m[0]) });
  }
  for (const m of text.matchAll(/(?:^|[\s([「"])(kko\.to\/([A-Za-z0-9_-]{1,64}))/gi)) {
    const code = m[2];
    const start = m.index + m[0].length - m[1].length;
    found.push({ index: start, url: `https://kko.to/${code}` });
  }
  found.sort((a, b) => a.index - b.index);
  for (const item of found) {
    let u;
    try {
      u = new URL(item.url);
    } catch {
      continue;
    }
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (host === 'kko.to') {
      const code = u.pathname.replace(/^\//, '').split('/')[0];
      if (!SHORT_CODE_RE.test(code)) continue;
      return { kind: 'short', url: `https://kko.to/${code}` };
    }
    if (host === 'applink.map.kakao.com' || host === 'place.map.kakao.com') {
      const id = extractPlaceId(u);
      if (!id) continue;
      if (id.invalid) return { kind: 'invalid_id' };
      if (id.missing) return { kind: 'missing_id' };
      return { kind: 'id', id: id.id };
    }
  }
  return null;
}

// 해석 실패 시 차에 보낼 문구. [카카오맵] 과 URL 만 걷어 낸 장소 이름.
export function fallbackKakaoText(raw) {
  let s = String(raw ?? '');
  s = s.replace(/\[\s*카카오맵\s*\]/g, ' ');
  s = s.replace(/https?:\/\/\S+/gi, ' ');
  s = s.replace(/(^|\s)(?:kko\.to|applink\.map\.kakao\.com|place\.map\.kakao\.com)\/\S+/gi, '$1');
  return s.replace(/\s+/g, ' ').trim();
}

export function parseCoords(imageUrl) {
  if (!imageUrl) return {};
  const candidates = [String(imageUrl)];
  try {
    candidates.unshift(decodeURIComponent(String(imageUrl)));
  } catch {
    // 인코딩이 깨져 있으면 원문에서 %2C 를 본다.
  }
  for (const decoded of candidates) {
    const m = /(?:^|[?&#\s])m=(-?\d+(?:\.\d+)?)(?:,|%2C)(-?\d+(?:\.\d+)?)(?:&|%26|$)/i.exec(decoded);
    if (!m) continue;
    const lon = Number(m[1]);
    const lat = Number(m[2]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    if (lon < -180 || lon > 180 || lat < -90 || lat > 90) continue;
    return { lon, lat };
  }
  return {};
}

export function parsePlaceHtml(html) {
  const src = String(html ?? '');
  const headEnd = src.toLowerCase().indexOf('</head>');
  const scope = headEnd >= 0 ? src.slice(0, headEnd + 7) : src.slice(0, 200_000);
  const tags = scope.match(/<meta\b[^>]*>/gi) || [];
  let name = '';
  let address = '';
  let image = '';
  for (const tag of tags) {
    const attrs = parseAttrs(tag);
    const key = (attrs.property || attrs.name || '').toLowerCase();
    const content = plainMeta(attrs.content || '');
    if (!content) continue;
    if (!name && key === 'og:title') name = content;
    else if (!address && key === 'og:description') address = content;
    else if (!image && key === 'twitter:image') image = decodeHtml(attrs.content || '');
  }
  return { name, address, ...parseCoords(image) };
}

function kakaoHeaders() {
  return {
    'User-Agent': KAKAO_USER_AGENT,
    Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ko-KR,ko;q=0.9',
  };
}

async function discardBody(res) {
  try {
    if (res?.body?.cancel) await res.body.cancel();
  } catch {
    // 본문은 쓰지 않는다.
  }
}

async function readResponseText(res, timeoutMs) {
  if (!(timeoutMs > 0)) {
    const err = new Error('timeout');
    err.name = 'TimeoutError';
    throw err;
  }
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error('timeout');
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);
    Promise.resolve()
      .then(() => res.text())
      .then((t) => {
        clearTimeout(timer);
        resolve(t);
      }, (err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

// 요청 하나의 상한. fetch 가 signal 을 무시해도 타이머로 끝낸다.
// headers 를 주면 kakaoHeaders() 위에 덮어 쓴다. 공유 링크 요청은 그대로다.
async function requestOnce(fetchImpl, url, { timeoutMs, redirect, headers }) {
  if (!(timeoutMs > 0)) {
    const err = new Error('timeout');
    err.name = 'TimeoutError';
    throw err;
  }
  const ac = new AbortController();
  let timer;
  const init = {
    method: 'GET',
    redirect,
    headers: { ...kakaoHeaders(), ...headers },
    signal: ac.signal,
  };
  try {
    return await new Promise((resolve, reject) => {
      const failTimeout = () => {
        const err = new Error('timeout');
        err.name = 'TimeoutError';
        reject(err);
      };
      timer = setTimeout(() => {
        ac.abort();
        failTimeout();
      }, timeoutMs);
      Promise.resolve()
        .then(() => fetchImpl(url, init))
        .then((res) => {
          clearTimeout(timer);
          resolve(res);
        }, (err) => {
          clearTimeout(timer);
          if (isTimeout(err) || ac.signal.aborted) {
            failTimeout();
            return;
          }
          reject(err);
        });
    });
  } finally {
    clearTimeout(timer);
  }
}

function timeLeft(deadline) {
  return deadline - Date.now();
}

async function resolveShortId(fetchImpl, startUrl, { deadline, shortTimeoutMs, maxRedirects }) {
  let url = startUrl;
  for (let hop = 0; hop < maxRedirects; hop++) {
    const timeoutMs = Math.min(shortTimeoutMs, timeLeft(deadline));
    let res;
    try {
      res = await requestOnce(fetchImpl, url, { timeoutMs, redirect: 'manual' });
    } catch (err) {
      if (isTimeout(err)) return { reason: 'timeout' };
      return { reason: 'fetch_error' };
    }
    const status = Number(res?.status);
    if (status >= 300 && status < 400 && status !== 304) {
      const loc = res?.headers?.get?.('location');
      await discardBody(res);
      if (!loc) return { reason: 'no_location' };
      let next;
      try {
        next = new URL(loc, url);
      } catch {
        return { reason: 'no_place_id' };
      }
      const id = extractPlaceId(next);
      if (id?.invalid) return { reason: 'non_numeric_id' };
      if (id?.id) return { id: id.id };
      // id 가 없는 카카오 페이지(앱 브릿지 포함)는 따라가지 않는다. kko.to 체인만 이어 간다.
      const follow = (next.protocol === 'https:' || next.protocol === 'http:') && isShortHost(next.hostname);
      if (id?.missing || !follow) return { reason: 'no_place_id' };
      url = next.toString();
      continue;
    }
    await discardBody(res);
    if (status === 405) return { reason: 'http_405' };
    if (status !== 200) return { reason: httpReason(status) };
    const id = extractPlaceId(res?.url || url);
    if (id?.id) return { id: id.id };
    if (id?.invalid) return { reason: 'non_numeric_id' };
    return { reason: 'no_place_id' };
  }
  return { reason: 'too_many_redirects' };
}

async function fetchPlace(fetchImpl, id, { deadline, placeTimeoutMs }) {
  if (!PLACE_ID_RE.test(String(id))) return { ok: false, reason: 'non_numeric_id' };
  const timeoutMs = Math.min(placeTimeoutMs, timeLeft(deadline));
  const url = `https://place.map.kakao.com/${id}`;
  let res;
  try {
    res = await requestOnce(fetchImpl, url, { timeoutMs, redirect: 'manual' });
  } catch (err) {
    if (isTimeout(err)) return { ok: false, reason: 'timeout' };
    return { ok: false, reason: 'fetch_error' };
  }
  const status = Number(res?.status);
  if (status !== 200) {
    await discardBody(res);
    return { ok: false, reason: httpReason(status) };
  }
  let html = '';
  try {
    const textMs = Math.min(placeTimeoutMs, timeLeft(deadline));
    if (!(textMs > 0)) {
      await discardBody(res);
      return { ok: false, reason: 'timeout' };
    }
    html = await readResponseText(res, textMs);
  } catch (err) {
    await discardBody(res);
    if (isTimeout(err)) return { ok: false, reason: 'timeout' };
    return { ok: false, reason: 'fetch_error' };
  }
  const parsed = parsePlaceHtml(String(html).slice(0, 200_000));
  if (!parsed.name) return { ok: false, reason: 'missing_title' };
  if (!parsed.address) return { ok: false, reason: 'missing_description' };
  if (isBridgeDescription(parsed.address) || isBridgeDescription(parsed.name)) {
    return { ok: false, reason: 'bridge_description' };
  }
  return {
    ok: true,
    name: parsed.name,
    address: parsed.address,
    lon: parsed.lon,
    lat: parsed.lat,
  };
}

function failed(raw, reason, extra = {}) {
  const out = {
    kakao: true,
    resolved: false,
    text: fallbackKakaoText(raw),
    reason: safeReason(reason),
  };
  if (extra.id && PLACE_ID_RE.test(String(extra.id))) out.id = String(extra.id);
  return out;
}

/**
 * 클립보드 문구를 내비에 넣을 문자열로 바꾼다.
 * 카카오 장소 링크가 없으면 text 는 원문 그대로다 (네이버 공유 문구 유지).
 * options.fetch 를 주면 그걸로 요청한다.
 */
export async function resolveKakaoShare(raw, options = {}) {
  const text = String(raw ?? '');
  let target;
  try {
    target = findKakaoTarget(text);
  } catch {
    return { kakao: false, resolved: false, text };
  }
  if (!target) return { kakao: false, resolved: false, text };
  if (target.kind === 'invalid_id') return failed(text, 'non_numeric_id');
  if (target.kind === 'missing_id') return failed(text, 'no_place_id');

  const fetchImpl = options.fetch || kakaoNavRuntime.fetch;
  const budgetMs = options.budgetMs ?? KAKAO_RESOLVE_BUDGET_MS;
  const shortTimeoutMs = options.shortTimeoutMs ?? KAKAO_SHORT_TIMEOUT_MS;
  const placeTimeoutMs = options.placeTimeoutMs ?? KAKAO_PLACE_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? KAKAO_MAX_REDIRECTS;
  const deadline = Date.now() + budgetMs;

  try {
    let id = target.kind === 'id' ? target.id : null;
    if (!id) {
      const short = await resolveShortId(fetchImpl, target.url, { deadline, shortTimeoutMs, maxRedirects });
      if (!short.id) return failed(text, short.reason || 'no_place_id');
      id = short.id;
    }
    const place = await fetchPlace(fetchImpl, id, { deadline, placeTimeoutMs });
    if (!place.ok) return failed(text, place.reason, { id });
    const sent = `${place.name} ${place.address}`.replace(/\s+/g, ' ').trim();
    const out = {
      kakao: true,
      resolved: true,
      text: sent,
      id,
      name: place.name,
      address: place.address,
    };
    if (Number.isFinite(place.lon) && Number.isFinite(place.lat)) {
      out.lon = place.lon;
      out.lat = place.lat;
    }
    return out;
  } catch (err) {
    return failed(text, isTimeout(err) ? 'timeout' : 'fetch_error');
  }
}

function keywordText(raw) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim();
}

function cleanPlain(s, max) {
  return String(s ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function finiteCoord(n, min, max) {
  const x = typeof n === 'number' ? n : Number(String(n ?? '').trim());
  if (!Number.isFinite(x) || x < min || x > max) return undefined;
  return x;
}

const ADMIN_TOKEN_RE = /(?:^|\s)[가-힣]{1,12}(?:특별자치시|특별자치도|특별시|광역시|시|도|구|군)(?=\s|$)/;

// 주소로 보이면 장소 검색을 하지 않는다. 애매하면 주소로 본다.
// 예: 시·도·구·군 토큰과 로·길·번길이 함께 있거나, 도로명·동·번에 숫자가 붙는 경우.
export function looksLikeAddress(raw) {
  const s = keywordText(raw);
  if (!s) return false;
  if (/[가-힣]{1,30}(?:대로|로)\s*\d/.test(s)) return true;
  if (/[가-힣]{1,30}길\s*\d/.test(s)) return true;
  if (/[가-힣0-9]{1,30}번길/.test(s)) return true;
  if (/[가-힣]{1,20}\d*(?:동|리)\s*\d{1,5}(?:-\d{1,5})?/.test(s)) return true;
  if (/[가-힣]{1,20}\d+가\s*\d{1,5}(?:-\d{1,5})?/.test(s)) return true;
  if (/번지/.test(s)) return true;
  const admins = s.match(new RegExp(ADMIN_TOKEN_RE.source, 'g')) || [];
  const roads = s.match(/(?:^|\s)[가-힣0-9]{1,30}(?:대로|번길|로|길)(?=\s|$)/g) || [];
  if (admins.length && roads.length) return true;
  if (admins.length >= 2) return true;
  if (admins.length && /\d/.test(s)) return true;
  if (admins.length) {
    const rest = s.replace(new RegExp(ADMIN_TOKEN_RE.source, 'g'), ' ').replace(/\s+/g, '').trim();
    if (!rest) return true;
  }
  return false;
}

function hasLink(text) {
  if (/https?:\/\//i.test(text)) return true;
  if (/(?:^|[\s([「"])(?:kko\.to|naver\.me|map\.kakao\.com|place\.map\.kakao\.com|applink\.map\.kakao\.com)\//i.test(text)) return true;
  return false;
}

// 링크가 없고 주소 꼴이 아닌 짧은 한글 장소 이름만 검색한다.
export function isPlaceKeyword(raw) {
  const s = keywordText(raw);
  if (s.length < 2 || s.length > PLACE_KEYWORD_MAX_LEN) return false;
  if (!/[가-힣]/.test(s)) return false;
  if (hasLink(s)) return false;
  if (looksLikeAddress(s)) return false;
  return true;
}

export function kakaoKeywordSearchUrl(keyword) {
  return `https://search.map.kakao.com/mapsearch/map.daum?q=${encodeURIComponent(keyword)}&msFlag=A&sort=0`;
}

export function kakaoOfficialKeywordUrl(keyword) {
  return `https://dapi.kakao.com/v2/local/search/keyword.json?query=${encodeURIComponent(keyword)}`;
}

function usableRestKey(key) {
  const s = String(key || '').trim();
  if (!/^[A-Za-z0-9]{10,128}$/.test(s)) return '';
  return s;
}

function restApiKey(options) {
  if (Object.prototype.hasOwnProperty.call(options, 'apiKey')) return usableRestKey(options.apiKey);
  return usableRestKey(process.env.KAKAO_REST_API_KEY);
}

function hitFromFields(id, name, road, jibun, lon, lat) {
  if (!PLACE_ID_RE.test(id)) return null;
  return {
    id,
    name: cleanPlain(name, 120),
    road: cleanPlain(road, 200),
    jibun: cleanPlain(jibun, 200),
    lon: finiteCoord(lon, -180, 180),
    lat: finiteCoord(lat, -90, 90),
  };
}

function parseJsonBody(body) {
  try {
    return JSON.parse(String(body ?? '').slice(0, 200_000));
  } catch {
    return null;
  }
}

// 공개 검색은 place[0] 만. 두 번째 결과(주차장 등)로 넘어가지 않는다.
function parseKeyFreePlaces(body) {
  const data = parseJsonBody(body);
  if (!data || typeof data !== 'object' || !Array.isArray(data.place)) return { error: 'bad_json' };
  if (!data.place.length) return { places: [] };
  const item = data.place[0];
  const hit = hitFromFields(String(item?.confirmid ?? '').trim(), item?.name, item?.new_address, item?.address, item?.lon, item?.lat);
  return { places: hit ? [hit] : [] };
}

function parseOfficialPlaces(body) {
  const data = parseJsonBody(body);
  if (!data || typeof data !== 'object' || !Array.isArray(data.documents)) return { error: 'bad_json' };
  if (!data.documents.length) return { places: [] };
  const item = data.documents[0];
  const hit = hitFromFields(
    String(item?.id ?? '').trim(),
    item?.place_name,
    item?.road_address_name,
    item?.address_name,
    item?.x,
    item?.y,
  );
  return { places: hit ? [hit] : [] };
}

function keywordHitText(hit) {
  const address = hit?.road || hit?.jibun || '';
  if (!hit?.name || !address) return null;
  if (isBridgeDescription(hit.name) || isBridgeDescription(address)) return null;
  return { name: hit.name, address };
}

async function fetchOkText(fetchImpl, url, { deadline, timeoutMs, headers }) {
  const budget = Math.min(timeoutMs, timeLeft(deadline));
  if (!(budget > 0)) return { reason: 'timeout' };
  let res;
  try {
    res = await requestOnce(fetchImpl, url, { timeoutMs: budget, redirect: 'manual', headers });
  } catch (err) {
    return { reason: isTimeout(err) ? 'timeout' : 'fetch_error' };
  }
  const status = Number(res?.status);
  if (status !== 200) {
    await discardBody(res);
    return { reason: httpReason(status) };
  }
  try {
    const textMs = Math.min(timeoutMs, timeLeft(deadline));
    if (!(textMs > 0)) {
      await discardBody(res);
      return { reason: 'timeout' };
    }
    const text = await readResponseText(res, textMs);
    return { text: String(text).slice(0, 200_000) };
  } catch (err) {
    await discardBody(res);
    return { reason: isTimeout(err) ? 'timeout' : 'fetch_error' };
  }
}

async function searchKeyword(fetchImpl, url, { deadline, timeoutMs, headers, parse }) {
  const got = await fetchOkText(fetchImpl, url, { deadline, timeoutMs, headers });
  if (got.reason) return { reason: got.reason };
  const parsed = parse(got.text);
  if (parsed.error) return { reason: parsed.error };
  if (!parsed.places.length) return { reason: 'no_result' };
  return { hit: parsed.places[0] };
}

function keywordFail(original, reason, extra = {}) {
  const out = {
    kakao: true,
    keyword: true,
    resolved: false,
    text: original,
    reason: safeReason(reason),
  };
  if (extra.id && PLACE_ID_RE.test(String(extra.id))) out.id = String(extra.id);
  return out;
}

function keywordSuccess(id, name, address, lon, lat) {
  const out = {
    kakao: true,
    keyword: true,
    resolved: true,
    text: `${name} ${address}`.replace(/\s+/g, ' ').trim(),
    id: String(id),
    name,
    address,
  };
  if (Number.isFinite(lon) && Number.isFinite(lat)) {
    out.lon = lon;
    out.lat = lat;
  }
  return out;
}

/**
 * 주소·링크가 없는 장소 이름을 "<이름> <도로명주소>" 로 바꾼다.
 * 키워드가 아니면 text 는 원문 그대로이고 요청도 하지 않는다.
 * 실패해도 예외를 던지지 않고 원문을 돌려준다.
 * options.apiKey 가 있으면 그 키를, 없으면 KAKAO_REST_API_KEY 를 공식 API 에 쓴다.
 * 빈 문자열을 넘기면 공식 API 를 건너뛴다.
 */
export async function resolvePlaceKeyword(raw, options = {}) {
  const original = String(raw ?? '');
  let keyword = '';
  try {
    keyword = keywordText(original);
    if (!isPlaceKeyword(keyword)) return { kakao: false, keyword: false, resolved: false, text: original };
  } catch {
    return { kakao: false, keyword: false, resolved: false, text: original };
  }

  const fetchImpl = options.fetch || kakaoNavRuntime.fetch;
  const budgetMs = options.budgetMs ?? KAKAO_RESOLVE_BUDGET_MS;
  const searchTimeoutMs = options.searchTimeoutMs ?? KAKAO_SEARCH_TIMEOUT_MS;
  const placeTimeoutMs = options.placeTimeoutMs ?? KAKAO_PLACE_TIMEOUT_MS;
  const deadline = Date.now() + budgetMs;
  let key = '';
  try {
    key = restApiKey(options);
  } catch {
    key = '';
  }

  try {
    let hit = null;
    let lastReason = 'no_result';
    if (key && timeLeft(deadline) > 0) {
      const official = await searchKeyword(fetchImpl, kakaoOfficialKeywordUrl(keyword), {
        deadline,
        timeoutMs: searchTimeoutMs,
        headers: { Authorization: `KakaoAK ${key}`, Accept: 'application/json' },
        parse: parseOfficialPlaces,
      });
      if (official.hit) hit = official.hit;
      else lastReason = official.reason || 'no_result';
    }
    if (!hit && timeLeft(deadline) > 0) {
      const found = await searchKeyword(fetchImpl, kakaoKeywordSearchUrl(keyword), {
        deadline,
        timeoutMs: searchTimeoutMs,
        parse: parseKeyFreePlaces,
      });
      if (found.hit) hit = found.hit;
      else return keywordFail(original, found.reason || lastReason);
    }
    if (!hit) return keywordFail(original, lastReason === 'no_result' ? 'timeout' : lastReason);

    if (timeLeft(deadline) > 0) {
      const place = await fetchPlace(fetchImpl, hit.id, { deadline, placeTimeoutMs });
      if (place.ok) {
        return keywordSuccess(hit.id, place.name, place.address, place.lon ?? hit.lon, place.lat ?? hit.lat);
      }
      const fromSearch = keywordHitText(hit);
      if (fromSearch) return keywordSuccess(hit.id, fromSearch.name, fromSearch.address, hit.lon, hit.lat);
      return keywordFail(original, place.reason || 'no_result', { id: hit.id });
    }
    const fromSearch = keywordHitText(hit);
    if (fromSearch) return keywordSuccess(hit.id, fromSearch.name, fromSearch.address, hit.lon, hit.lat);
    return keywordFail(original, 'timeout', { id: hit.id });
  } catch (err) {
    return keywordFail(original, isTimeout(err) ? 'timeout' : 'fetch_error');
  }
}

// 010 / 02 / 지역번호. 구분자는 공백·하이픈·점. 번지(197-7)나 호수와 겹치지 않게 번호 덩어리만 본다.
function phonePattern() {
  return /(?<!\d)(?:01[016789]|02|0(?:3[1-3]|4[1-4]|5[1-5]|6[1-4]))[-\s.]*\d{3,4}[-\s.]*\d{4}(?!\d)/g;
}

export function stripPhones(raw) {
  return String(raw ?? '').replace(phonePattern(), ' ');
}

export function maskPhones(raw) {
  return String(raw ?? '').replace(phonePattern(), (full) => {
    const digits = full.replace(/\D/g, '');
    const prefix = digits.startsWith('02') ? '02' : digits.slice(0, 3);
    return `${prefix}-****-****`;
  });
}

function phoneStrippedNavText(raw) {
  return stripPhones(raw).replace(/\s+/g, ' ').trim();
}

const BUILDING_HINT_RE = /타워|빌딩|아파트|오피스텔|센터|플라자|빌라|맨션|타운|상가|하우스/;
const COMPANY_SUFFIX_RE = /(?:전자|산업|상사|물산|제약|통신|건설)$/;

function isAddressAnchor(token) {
  if (/^\d{1,5}(?:-\d{1,5})?$/.test(token)) return true;
  if (BUILDING_HINT_RE.test(token)) return true;
  if (/[가-힣]/.test(token) && /\d/.test(token) && /(?:동|리|로|길|대로|번길|가|차)$/.test(token)) return true;
  return false;
}

function isTrailingName(token) {
  if (!token || BUILDING_HINT_RE.test(token)) return false;
  if (/^(?:\(주\)|㈜|주식회사)$/.test(token)) return true;
  if (/(?:시|도|구|군|읍|면|동|리|로|길|대로)$/.test(token)) return false;
  if (COMPANY_SUFFIX_RE.test(token) && !/\d/.test(token)) return true;
  return /^[가-힣]{2,4}$/.test(token);
}

// 검색용. 전화번호·층·호를 빼고, 번지·건물 뒤에 붙은 사람·상호만 걷어 낸다.
export function cleanAddressForSearch(raw) {
  let s = phoneStrippedNavText(raw);
  s = s.replace(/(?:지하\s*)?\d{1,4}\s*층/g, ' ');
  s = s.replace(/\d{1,5}\s*호(?!\d)/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  const tokens = s.split(' ').filter(Boolean);
  let anchor = -1;
  for (let i = 0; i < tokens.length; i++) {
    if (isAddressAnchor(tokens[i])) anchor = i;
  }
  if (anchor < 0) return s;
  const kept = tokens.slice(0, anchor + 1);
  for (const token of tokens.slice(anchor + 1)) {
    if (!isTrailingName(token)) kept.push(token);
  }
  return kept.join(' ').replace(/\s+/g, ' ').trim();
}

export function isAddressQuery(raw) {
  const s = keywordText(raw);
  if (!s || s.length > 160) return false;
  if (hasLink(s)) return false;
  if (!looksLikeAddress(s)) return false;
  return true;
}

export function kakaoOfficialAddressUrl(query) {
  return `https://dapi.kakao.com/v2/local/search/address.json?query=${encodeURIComponent(query)}`;
}

function foldName(s) {
  return String(s ?? '')
    .replace(/\s+/g, '')
    .replace(/Ⅱ/g, '2')
    .replace(/Ⅲ/g, '3')
    .replace(/Ⅰ/g, '1')
    .replace(/(\d)차/g, '$1')
    .toLowerCase();
}

function foldSpace(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

function roadPiece(related) {
  const first = String(related || '').split('|')[0];
  const name = first.split('^')[0].trim();
  if (!/[가-힣]/.test(name) || !/\d/.test(name)) return '';
  return name;
}

function pickBuildingPlace(places, building, road) {
  const want = foldName(building);
  const roadKey = foldSpace(road);
  if (!want || !roadKey) return null;
  const sameRoad = [];
  for (const item of places) {
    const name = cleanPlain(item?.name, 80);
    const itemRoad = cleanPlain(item?.new_address, 200);
    const id = String(item?.confirmid ?? '').trim();
    if (!name || !itemRoad || foldSpace(itemRoad) !== roadKey || !PLACE_ID_RE.test(id)) continue;
    sameRoad.push({
      name,
      id,
      lon: finiteCoord(item?.lon, -180, 180),
      lat: finiteCoord(item?.lat, -90, 90),
      folded: foldName(name),
    });
  }
  const exact = sameRoad.filter((p) => p.folded === want);
  if (exact.length === 1) return exact[0];
  return null;
}

function parseOfficialAddress(body) {
  const data = parseJsonBody(body);
  if (!data || typeof data !== 'object' || !Array.isArray(data.documents)) return { error: 'bad_json' };
  const total = Number(data.meta?.total_count);
  if ((Number.isFinite(total) && total > 1) || data.documents.length > 1) return { ambiguous: true };
  if (!data.documents.length) return { empty: true };
  const doc = data.documents[0];
  const road = cleanPlain(doc?.road_address?.address_name, 200);
  const building = cleanPlain(doc?.road_address?.building_name, 80);
  if (!road || !/[가-힣]/.test(road) || !/\d/.test(road)) return { empty: true };
  if (isBridgeDescription(road) || (building && isBridgeDescription(building))) return { empty: true };
  return {
    hit: {
      name: building,
      road,
      lon: finiteCoord(doc?.x, -180, 180),
      lat: finiteCoord(doc?.y, -90, 90),
    },
  };
}

function parseKeyFreeAddress(body) {
  const data = parseJsonBody(body);
  if (!data || typeof data !== 'object') return { error: 'bad_json' };
  const addrList = Array.isArray(data.address) ? data.address : null;
  if (!addrList && !Array.isArray(data.place)) return { error: 'bad_json' };
  const list = addrList || [];
  const addrCount = Number(data.addr_count);
  if ((Number.isFinite(addrCount) && addrCount > 1) || list.length > 1) return { ambiguous: true };
  const places = Array.isArray(data.place) ? data.place : [];
  if (list.length === 1) {
    const item = list[0];
    const piece = roadPiece(item?.related_address);
    const prefix = cleanPlain(item?.related_prefix_address, 40)
      || cleanPlain([item?.d1_name, item?.d2_name].filter(Boolean).join(' '), 40);
    const road = cleanPlain(`${prefix} ${piece}`.trim(), 200);
    const building = cleanPlain(item?.related_address_building_name, 80);
    if (road && /[가-힣]/.test(road) && /\d/.test(road) && !isBridgeDescription(road) && !(building && isBridgeDescription(building))) {
      const matched = pickBuildingPlace(places, building, road);
      return {
        hit: {
          name: matched?.name || building || '',
          road,
          id: matched?.id || '',
          lon: matched?.lon ?? finiteCoord(item?.lon, -180, 180),
          lat: matched?.lat ?? finiteCoord(item?.lat, -90, 90),
        },
      };
    }
  }
  return { empty: true, places };
}

function addressFail(original, reason, extra = {}) {
  const out = {
    kakao: true,
    addressQuery: true,
    resolved: false,
    text: phoneStrippedNavText(original),
    reason: safeReason(reason),
  };
  if (extra.id && PLACE_ID_RE.test(String(extra.id))) out.id = String(extra.id);
  return out;
}

function addressSuccess(hit) {
  const name = cleanPlain(hit?.name, 80);
  const road = cleanPlain(hit?.road, 200);
  const text = phoneStrippedNavText(name ? `${name} ${road}` : road);
  const out = {
    kakao: true,
    addressQuery: true,
    resolved: true,
    text,
    address: road,
  };
  if (name) out.name = name;
  if (hit?.id && PLACE_ID_RE.test(String(hit.id))) out.id = String(hit.id);
  if (Number.isFinite(hit?.lon) && Number.isFinite(hit?.lat)) {
    out.lon = hit.lon;
    out.lat = hit.lat;
  }
  return out;
}

/**
 * 주소로 보이는 문장을 "<건물·장소 이름> <도로명주소>" 로 바꾼다.
 * 링크가 있거나 주소가 아니면 요청하지 않는다.
 * 실패·애매하면 전화번호만 뺀 원문을 돌려주고 예외는 던지지 않는다.
 */
export async function resolveAddressQuery(raw, options = {}) {
  const original = String(raw ?? '');
  let query = '';
  try {
    if (!isAddressQuery(original)) return { kakao: false, addressQuery: false, resolved: false, text: original };
    query = cleanAddressForSearch(original);
    if (!query) return addressFail(original, 'no_result');
  } catch {
    return { kakao: false, addressQuery: false, resolved: false, text: original };
  }

  const fetchImpl = options.fetch || kakaoNavRuntime.fetch;
  const budgetMs = options.budgetMs ?? KAKAO_RESOLVE_BUDGET_MS;
  const searchTimeoutMs = options.searchTimeoutMs ?? KAKAO_SEARCH_TIMEOUT_MS;
  const deadline = Date.now() + budgetMs;
  let key = '';
  try {
    key = restApiKey(options);
  } catch {
    key = '';
  }

  const applyParsed = (parsed) => {
    if (parsed?.hit?.road) return { hit: parsed.hit };
    if (parsed?.ambiguous) return { reason: 'ambiguous' };
    if (parsed?.error) return { reason: parsed.error };
    return { reason: 'no_result' };
  };

  try {
    let hit = null;
    let lastReason = 'no_result';
    if (key && timeLeft(deadline) > 0) {
      const official = await fetchOkText(fetchImpl, kakaoOfficialAddressUrl(query), {
        deadline,
        timeoutMs: searchTimeoutMs,
        headers: { Authorization: `KakaoAK ${key}`, Accept: 'application/json' },
      });
      if (official.text) {
        const applied = applyParsed(parseOfficialAddress(official.text));
        if (applied.hit) hit = applied.hit;
        else lastReason = applied.reason;
      } else {
        // 401/403 은 키 비활성(NotAuthorizedError) 포함. 본문은 읽지 않고 http_401/http_403 만 남긴 뒤 공개 검색으로 간다.
        lastReason = official.reason || 'fetch_error';
      }
    }
    if (!hit && timeLeft(deadline) > 0) {
      const found = await fetchOkText(fetchImpl, kakaoKeywordSearchUrl(query), {
        deadline,
        timeoutMs: searchTimeoutMs,
      });
      if (found.text) {
        const applied = applyParsed(parseKeyFreeAddress(found.text));
        if (applied.hit) hit = applied.hit;
        else lastReason = applied.reason;
      } else return addressFail(original, found.reason || lastReason);
    }
    if (!hit) return addressFail(original, lastReason === 'no_result' && timeLeft(deadline) <= 0 ? 'timeout' : lastReason);
    return addressSuccess(hit);
  } catch (err) {
    return addressFail(original, isTimeout(err) ? 'timeout' : 'fetch_error');
  }
}
