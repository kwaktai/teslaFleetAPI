// 카카오맵 공유 문구("[카카오맵] 장소명 https://kko.to/…")에는 주소가 없다.
// kko.to 는 GET + redirect manual 이어야 한다. HEAD 는 405.
// 301 Location 의 applink.map.kakao.com/place?id=<숫자> 에서 id 만 꺼낸 뒤
// place.map.kakao.com/<id> HTML 메타를 읽는다.
//   og:title = 장소 이름
//   og:description = 도로명주소(건물·층 포함)
//   twitter:image 의 m=<lon>%2C<lat> = WGS84 (로그만, navigation_gps_request 로 쓰지 않음)
// 옛 JSON place.map.kakao.com/main/v/<id> 는 404 라 호출하지 않는다.
// 해석 예산은 약 5초. 실패해도 예외를 던지지 않고, 접두어와 URL 을 뺀 장소 이름으로 되돌린다.

export const KAKAO_SHORT_TIMEOUT_MS = 3_000;
export const KAKAO_PLACE_TIMEOUT_MS = 3_000;
export const KAKAO_RESOLVE_BUDGET_MS = 5_000;
export const KAKAO_MAX_REDIRECTS = 3;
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

// 요청 하나의 상한. fetch 가 signal 을 무시해도 타이머로 끝낸다.
async function requestOnce(fetchImpl, url, { timeoutMs, redirect }) {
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
    headers: kakaoHeaders(),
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
    html = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const err = new Error('timeout');
        err.name = 'TimeoutError';
        reject(err);
      }, textMs);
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
