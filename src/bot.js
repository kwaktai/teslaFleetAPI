import express from 'express';
import { config } from './config.js';
import fs from 'node:fs';
import path from 'node:path';
import { fleetFetch } from './tesla.js';
import { sendCommand } from './commands.js';
import { findKakaoTarget, fallbackKakaoText, resolveKakaoShare, resolvePlaceKeyword, resolveAddressQuery, isPlaceKeyword, isAddressQuery, stripPhones, maskPhones } from './kakaoNav.js';
import { DEFAULT_ENDPOINTS, products as ownerProducts, vehicleData as ownerVehicleData, wakeUp as ownerWake } from './ownerApi.js';
import { ownerAccessToken } from './ownerStore.js';

// 봇 전용 라우터. 매번 바로 조회합니다(캐시 없음).
// 무료 Owner API 를 먼저 쓰고, 실패할 때만 Fleet API(유료)로 넘어갑니다.
// 상태는 차량 목록으로 보고, vehicle_data 는 online 일 때만 부릅니다.
// 차를 깨우지 않으며, force_wake=1 일 때만 wake_up 을 호출합니다(Owner 우선).
const DEFAULT_ALIASES = { kana: '1492931239318942', xp: '3462872885153061' };

// 값은 차량 id 또는 VIN. .env VEHICLE_ALIASES 가 기본값을 덮어씁니다.
function loadAliases() {
  const map = new Map(Object.entries(DEFAULT_ALIASES));
  for (const entry of (config.vehicleAliases || '').split(',')) {
    const eq = entry.indexOf('=');
    if (eq === -1) continue;
    const k = entry.slice(0, eq).trim().toLowerCase();
    const v = entry.slice(eq + 1).trim();
    if (k && v) map.set(k, v);
  }
  return map;
}
const aliases = loadAliases();

// { source, token, list } — Owner products 우선, 실패 시 Fleet 차량 목록
async function getProducts() {
  const token = await ownerAccessToken();
  if (token) {
    try {
      return { source: 'owner', token, list: await ownerProducts(token) };
    } catch (e) {
      console.warn(`bot: Owner products 실패 (${e.message}) — Fleet 로 전환`);
    }
  }
  const { status, body } = await fleetFetch('/api/1/vehicles');
  if (status !== 200 || !Array.isArray(body?.response)) throw new Error(`차량 목록 실패 (Owner·Fleet, HTTP ${status})`);
  return { source: 'fleet', token: null, list: body.response };
}

async function readData(src, token, v) {
  if (src === 'owner') {
    try {
      const r = await ownerVehicleData(token, String(v.id_s || v.id), DEFAULT_ENDPOINTS);
      if (r.status !== 401 && r.status !== 403 && r.status < 500) return { ...r, source: 'owner' };
      console.warn(`bot: Owner vehicle_data HTTP ${r.status} — Fleet 로 전환`);
    } catch (e) {
      console.warn(`bot: Owner vehicle_data 실패 (${e.message}) — Fleet 로 전환`);
    }
  }
  const r = await fleetFetch(`/api/1/vehicles/${encodeURIComponent(v.vin)}/vehicle_data?endpoints=${encodeURIComponent(DEFAULT_ENDPOINTS)}`);
  return { ...r, source: 'fleet' };
}

async function doWake(src, token, v) {
  if (src === 'owner') {
    try {
      const r = await ownerWake(token, String(v.id_s || v.id));
      if (r.status === 200) return 'owner';
    } catch {
      // Fleet 로
    }
  }
  await fleetFetch(`/api/1/vehicles/${encodeURIComponent(v.vin)}/wake_up`, { method: 'POST' });
  return 'fleet';
}

function findVehicle(list, ref) {
  const r = String(ref).toUpperCase();
  return list.find((v) => String(v.id_s || v.id) === String(ref) || String(v.vehicle_id) === String(ref) || v.vin?.toUpperCase() === r);
}

const cacheFile = path.join(config.dataDir, 'bot-cache.json');
const cache = new Map(); // alias -> { at, summary } 마지막 값(참고용)
try {
  for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(cacheFile, 'utf8')))) cache.set(k, v);
} catch {
  // 캐시 파일 없음
}
function persist() {
  try {
    fs.writeFileSync(cacheFile, JSON.stringify(Object.fromEntries(cache)), { mode: 0o600 });
  } catch (e) {
    console.warn(`bot-cache 저장 실패: ${e.message}`);
  }
}
const mi2km = (mi) => (typeof mi === 'number' ? Math.round(mi * 1.609344 * 10) / 10 : null);
const ACTIVE_SHIFT = new Set(['D', 'R', 'N']);

function flatten(name, state, r) {
  const c = r.charge_state || {};
  const cl = r.climate_state || {};
  const vs = r.vehicle_state || {};
  const d = r.drive_state || {};
  return {
    name,
    state,
    battery_level: c.battery_level ?? null,
    range_km: mi2km(c.battery_range),
    charging_state: c.charging_state ?? null,
    plugged: c.charging_state ? c.charging_state !== 'Disconnected' : null,
    charge_limit: c.charge_limit_soc ?? null,
    inside_temp: cl.inside_temp ?? null,
    outside_temp: cl.outside_temp ?? null,
    climate_on: cl.is_climate_on ?? null,
    locked: vs.locked ?? null,
    sentry: vs.sentry_mode ?? null,
    odometer_km: mi2km(vs.odometer),
    shift_state: d.shift_state ?? null,
    speed: d.speed ?? null,
    front_trunk: vs.ft == null ? null : vs.ft !== 0,
    rear_trunk: vs.rt == null ? null : vs.rt !== 0,
    driver_temp: cl.driver_temp_setting ?? null,
  };
}

function isActive(s) {
  return ACTIVE_SHIFT.has(s?.shift_state) || s?.charging_state === 'Charging' || s?.charging_state === 'Starting';
}

const iso = (t) => new Date(t).toISOString();
// 잠든 차: 깨우지 않고 state 만, 마지막 값은 last 에 참고용으로
function sleeping(name, state, cached) {
  return { name, state, last_seen: cached ? iso(cached.at) : null, last: cached ? cached.summary : null };
}

async function summarize(alias, { wake = false } = {}, listed) {
  const ref = aliases.get(alias);
  if (!ref) throw Object.assign(new Error(`알 수 없는 별칭: ${alias}`), { status: 404 });
  const cached = cache.get(alias);

  let { source, token, list } = listed || (await getProducts());
  let v = findVehicle(list, ref);
  if (!v) throw Object.assign(new Error(`차량을 찾을 수 없습니다: ${alias}`), { status: 404 });
  const name = v.display_name || alias;
  let state = v.state;

  if (state !== 'online' && wake) {
    source = await doWake(source, token, v);
    for (let i = 0; i < 10 && state !== 'online'; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const again = await getProducts();
      state = findVehicle(again.list, ref)?.state || state;
      if (again.source === 'fleet') source = 'fleet';
    }
  }

  // 잠든/오프라인 차는 vehicle_data 를 부르지 않고 state + 마지막 값(참고용)
  if (state !== 'online') return { ...sleeping(name, state, cached), source };

  const r = await readData(source, token, v);
  if (r.status !== 200 || !r.body?.response) {
    return { ...sleeping(name, r.status === 408 ? 'asleep' : state, cached), source: r.source, error: `HTTP ${r.status}` };
  }
  const entry = { at: Date.now(), summary: flatten(name, 'online', r.body.response) };
  cache.set(alias, entry);
  persist();
  return { ...entry.summary, source: r.source, last_seen: iso(entry.at) };
}

const STATE_KO = { online: '온라인', asleep: '절전', offline: '오프라인' };
const yn = (b, t, f) => (b == null ? '?' : b ? t : f);
function ago(t) {
  const sec = Math.round((Date.now() - Date.parse(t)) / 1000);
  return sec >= 86400 ? `${Math.round(sec / 86400)}일 전` : sec >= 3600 ? `${Math.round(sec / 3600)}시간 전` : sec >= 60 ? `${Math.round(sec / 60)}분 전` : `${sec}초 전`;
}
function toText(s) {
  if (s.state !== 'online' && s.state !== 'error' && !s.battery_level) {
    const base = `${s.name}(${STATE_KO[s.state] || s.state})`;
    if (!s.last) return `${base}, 깨우지 않음, 이전 값 없음`;
    return `${base}, 깨우지 않음 | 마지막(${ago(s.last_seen)}): 배터리 ${s.last.battery_level}%/${Math.round(s.last.range_km)}km, ${yn(s.last.locked, '잠김', '열림')}`;
  }
  if (s.error && s.battery_level == null) return `${s.name}: ${STATE_KO[s.state] || s.state}, 데이터 없음 (${s.error})`;
  const parts = [`${s.name}(${STATE_KO[s.state] || s.state})`];
  if (s.battery_level != null) parts.push(`배터리 ${s.battery_level}%/${Math.round(s.range_km)}km`);
  else parts.push('캐시 없음');
  if (s.battery_level != null) {
    parts.push(s.plugged ? `충전 ${s.charging_state}(한도 ${s.charge_limit}%)` : '플러그 없음');
    parts.push(`실내 ${s.inside_temp ?? '?'}°/외부 ${s.outside_temp ?? '?'}°`);
    parts.push(`공조 ${yn(s.climate_on, '켜짐', '꺼짐')}`);
    parts.push(yn(s.locked, '잠김', '열림'));
    parts.push(`감시 ${yn(s.sentry, '켜짐', '꺼짐')}`);
    if (s.shift_state && s.shift_state !== 'P') parts.push(`주행 ${s.shift_state} ${s.speed ?? 0}mph`);
    if (s.odometer_km != null) parts.push(`누적 ${Math.round(s.odometer_km).toLocaleString('ko-KR')}km`);
  }
  return parts.join(', ');
}

export const botRouter = express.Router();

function opts(req) {
  return { wake: req.query.force_wake === '1' };
}
function send(req, res, data) {
  if (req.query.format === 'text') {
    const arr = Array.isArray(data) ? data : [data];
    res.type('text/plain; charset=utf-8').send(arr.map(toText).join('\n'));
  } else res.json(data);
}

botRouter.get('/all/summary', async (req, res) => {
  // 기본은 kana, xp. BOT_ALL="a,b" 로 바꿀 수 있습니다.
  const names = (process.env.BOT_ALL || Object.keys(DEFAULT_ALIASES).join(',')).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  let listed;
  try {
    listed = await getProducts(); // 목록은 한 번만
  } catch (e) {
    return send(req, res, names.map((a) => ({ name: a, state: 'error', error: e.message })));
  }
  const results = await Promise.all(
    names.map((a) => summarize(a, opts(req), listed).catch((e) => ({ name: a, state: 'error', error: e.message })))
  );
  send(req, res, results);
});

botRouter.get('/:alias/summary', async (req, res) => {
  try {
    send(req, res, await summarize(req.params.alias.toLowerCase(), opts(req)));
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message });
  }
});

// ---------- 시리 단축어: Xp 자연어 명령 ----------
// 띄어쓰기를 지우고 키워드로 의도를 찾습니다. 순서가 중요합니다(잠금해제 > 트렁크 > 잠금).
export function parseIntent(q) {
  const t = String(q || '').replace(/\s+/g, '').toLowerCase();
  const temp = t.match(/(\d{2}(?:\.\d)?)도/);
  if (!t) return { intent: 'unknown' };
  if (/잠금해제|잠금풀|언락|문(을)?열/.test(t)) return { intent: 'unlock' };
  if (/(앞|프렁크|프렁|본넷|보닛|프론트)/.test(t) && /열/.test(t)) return { intent: 'frunk' };
  // 지에 = 시리가 '뒤에'를 잘못 알아들은 경우
  if (/(뒤|트렁크|뒷|지에)/.test(t) && /닫/.test(t)) return { intent: 'trunk_close' };
  if (/(뒤|트렁크|뒷|지에)/.test(t) && /열/.test(t)) return { intent: 'trunk_open' };
  if (/잠가|잠궈|잠그|잠금|잠갈|락걸|문(을|좀)?닫|차(를|좀)?닫|문단속/.test(t)) return { intent: 'lock' };
  // 센출 = 시리가 '센트리'를 잘못 알아들은 경우
  if (/센트리|센출|감시모드|보초/.test(t)) return { intent: /꺼|끄|끌|off|해제|중지/.test(t) ? 'sentry_off' : 'sentry_on' };
  if (/(에어컨|공조|히터|시원|따뜻|난방|냉방|온도)/.test(t)) {
    if (/꺼|끄|끌|off|중지|멈/.test(t)) return { intent: 'climate_off' };
    return { intent: 'climate_on', temp: temp ? Number(temp[1]) : null };
  }
  if (/노래|음악|미디어/.test(t)) return { intent: 'media_toggle' };
  if (/상태|배터리|어때|어떄|충전|얼마|몇/.test(t)) return { intent: 'status' };
  return { intent: 'unknown' };
}

const PLAN = {
  frunk: { command: 'actuate_trunk', payload: { which_trunk: 'front' }, done: '프렁크 열었어요' },
  trunk_open: { command: 'actuate_trunk', payload: { which_trunk: 'rear' }, done: '트렁크 열었어요' },
  trunk_close: { command: 'actuate_trunk', payload: { which_trunk: 'rear' }, done: '트렁크 닫았어요' },
  lock: { command: 'door_lock', done: '문 잠갔어요' },
  unlock: { command: 'door_unlock', done: '문 열었어요' },
  sentry_on: { command: 'set_sentry_mode', payload: { on: true }, done: '센트리 모드 켰어요' },
  sentry_off: { command: 'set_sentry_mode', payload: { on: false }, done: '센트리 모드 껐어요' },
  climate_on: { command: 'auto_conditioning_start', done: '공조 켰어요' },
  climate_off: { command: 'auto_conditioning_stop', done: '공조 껐어요' },
  media_toggle: { command: 'media_toggle_playback', done: '재생을 전환했어요' },
};

// 이미 원하는 상태면 생략할 문장
function alreadyDone(intent, s) {
  if (intent === 'frunk' && s.front_trunk === true) return '프렁크는 이미 열려 있어요';
  if (intent === 'trunk_open' && s.rear_trunk === true) return '트렁크는 이미 열려 있어요';
  if (intent === 'trunk_close' && s.rear_trunk === false) return '트렁크는 이미 닫혀 있어요';
  if (intent === 'lock' && s.locked === true) return '이미 잠겨 있어요';
  if (intent === 'unlock' && s.locked === false) return '이미 열려 있어요';
  if (intent === 'climate_off' && s.climate_on === false) return '공조는 이미 꺼져 있어요';
  return null;
}

const siriHits = [];
function rateLimited() {
  const now = Date.now();
  while (siriHits.length && now - siriHits[0] > 60_000) siriHits.shift();
  if (siriHits.length >= 6) return true;
  siriHits.push(now);
  return false;
}
const siriLog = path.join(config.dataDir, 'siri-log');
function logSiri(entry) {
  try {
    fs.appendFileSync(siriLog, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
  } catch (e) {
    console.warn(`siri-log 기록 실패: ${e.message}`);
  }
}

function ok(r) {
  return r && r.status === 200 && r.body?.response?.result !== false;
}

async function xpVin() {
  const { list } = await getProducts();
  const v = findVehicle(list, aliases.get('xp'));
  if (!v?.vin) throw new Error('Xp 를 찾을 수 없어요');
  return v.vin;
}


// ---------- 깨우기·명령 재시도 (시리 25초 제한) ----------
const SAY_BUDGET_MS = 25_000;
const ASLEEP_MSG = '차가 아직 잠자고 있어요. 다시 말해주세요';
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
function withTimeout(promise, ms) {
  return Promise.race([promise, sleepMs(Math.max(0, ms)).then(() => ({ status: 0, body: { error: 'budget timeout' }, timedOut: true }))]);
}

// products 의 online 표시는 믿지 않고, Owner vehicle_data 가 실제로 200 을 줄 때만 깨어 있다고 봅니다.
// wake_up 을 보낸 뒤 2초 간격으로 최대 30초(남은 예산 안에서) 데이터를 확인합니다.
async function ensureAwake(deadline) {
  const { source, token, list } = await getProducts();
  const v = findVehicle(list, aliases.get('xp'));
  if (!v) throw new Error('Xp 를 찾을 수 없어요');
  const name = v.display_name || 'Xp';
  const tryData = async () => {
    const r = await withTimeout(readData(source, token, v), Math.min(8000, deadline - Date.now()));
    return r.status === 200 && r.body?.response ? r.body.response : null;
  };
  // 이미 데이터를 주면 깨어 있는 것
  let data = await tryData().catch(() => null);
  if (data) return { vin: v.vin, woke: false, summary: flatten(name, 'online', data) };

  const waitUntil = Math.min(deadline - 3000, Date.now() + 30_000);
  const wake = async () => {
    try {
      await withTimeout(doWake(source, token, v), Math.min(6000, deadline - Date.now()));
    } catch {
      // 다음 확인에서 판단
    }
  };
  await wake();
  let n = 0;
  while (Date.now() + 2000 < waitUntil) {
    await sleepMs(2000);
    data = await tryData().catch(() => null);
    if (data) return { vin: v.vin, woke: true, summary: flatten(name, 'online', data) };
    if (++n % 5 === 0) await wake(); // 10초마다 wake_up 다시
  }
  return null;
}

const isDeadlineError = (r) =>
  r?.timedOut || r?.status === 408 || r?.status === 504 ||
  /deadline|timeout|timed out|offline|asleep|unavailable/i.test(JSON.stringify(r?.body || '').slice(0, 500));

async function sendWithRetry(vin, command, payload, deadline) {
  let r = await withTimeout(sendCommand(vin, command, payload).catch((e) => ({ status: 0, body: { error: e.message } })), deadline - Date.now());
  if (ok(r) || !isDeadlineError(r) || deadline - Date.now() < 8000) return { r, retried: false };
  // 다시 깨우고 한 번만 재시도
  const awake = await ensureAwake(deadline - 4000);
  if (!awake) return { r, retried: true, asleep: true };
  r = await withTimeout(sendCommand(vin, command, payload).catch((e) => ({ status: 0, body: { error: e.message } })), deadline - Date.now());
  return { r, retried: true };
}

const R = (text, extra = {}) => ({ text, extra });
async function runIntent(p, dry) {
    if (p.intent === 'unknown') return R(`못 알아들었어요: ${String(p.raw || '').slice(0, 40)}`, { intent: p.intent });
    if (p.intent === 'status') {
      if (dry) return R('[dry] status', { intent: p.intent });
      return R(toText(await summarize('xp')), { intent: p.intent });
    }
    const plan = PLAN[p.intent];
    const payload = { ...(plan.payload || {}) };
    if (dry) {
      const extra = p.intent === 'climate_on' && p.temp ? ` + set_temps ${p.temp}°` : '';
      return R(`[dry] ${plan.command} ${JSON.stringify(payload)}${extra}`, { intent: p.intent });
    }

    // 명령 전: Owner wake_up + vehicle_data 가 실제로 응답할 때까지 대기 (전체 25초 제한)
    const deadline = Date.now() + SAY_BUDGET_MS;
    const awake = await ensureAwake(deadline);
    if (!awake) return R(ASLEEP_MSG, { intent: p.intent, asleep: true });
    const s = awake.summary;
    const tail = awake.woke ? '. 깨우는 중이라 조금 걸렸어요' : '';
    const skip = alreadyDone(p.intent, s);
    if (skip && !(p.intent === 'climate_on')) return R(skip + tail, { intent: p.intent, skipped: true, woke: awake.woke });

    const vin = awake.vin;
    if (p.intent === 'climate_on' && p.temp) {
      const t = await sendWithRetry(vin, 'set_temps', { driver_temp: p.temp, passenger_temp: p.temp }, deadline);
      if (t.asleep || (t.r?.timedOut && !ok(t.r))) return R(ASLEEP_MSG, { intent: p.intent, step: 'set_temps' });
      if (!ok(t.r)) return R('온도 설정에 실패했어요', { intent: p.intent, status: t.r?.status, why: String(t.r?.body?.error || t.r?.body?.response?.reason || '').slice(0, 120) });
    }
    if (p.intent === 'climate_on' && s.climate_on === true) {
      return R((p.temp ? `공조는 켜져 있고 ${p.temp}도로 맞췄어요` : '공조는 이미 켜져 있어요') + tail, { intent: p.intent, skipped: true });
    }
    const { r, retried, asleep } = await sendWithRetry(vin, plan.command, payload, deadline);
    if (asleep || (r?.timedOut && !ok(r))) return R(ASLEEP_MSG, { intent: p.intent, retried });
    if (!ok(r)) {
      const why = r?.body?.response?.reason || r?.body?.error || `HTTP ${r?.status}`;
      return R('명령이 실패했어요', { intent: p.intent, status: r?.status, retried, why: String(why).slice(0, 120) });
    }
    const done = p.intent === 'climate_on' && p.temp ? `공조 ${p.temp}도로 켰어요` : plan.done;
    return R(done + tail, { intent: p.intent, command: plan.command, woke: awake.woke, retried });
}

// "앞에 열어 주고 뒤에 열어 줘" -> 조각별 의도. 동사를 생략한 앞 조각은 뒤 조각의 마지막 말을 빌려옵니다.
export function splitIntents(q) {
  const parts = String(q || '').split(/\s*(?:그리고|,|및|이랑|랑|하고\s|해\s?주고\s?|주고\s?|고\s)\s*/).map((x) => x.trim()).filter(Boolean);
  const out = [];
  parts.forEach((part, i) => {
    let p = parseIntent(part);
    if (p.intent === 'unknown') {
      const next = parts.slice(i + 1).find(Boolean);
      const verb = next ? next.split(/\s+/).slice(-2).join(' ') : '';
      if (verb) p = parseIntent(part + ' ' + verb);
    }
    if (p.intent !== 'unknown') out.push(p);
  });
  return out;
}

async function handleSay(req, res) {
  const q = (req.body && (req.body.q ?? (typeof req.body === 'string' ? req.body : ''))) || req.query.q || '';
  const dry = req.query.dry === '1';
  const reply = (text, extra = {}) => {
    logSiri({ q, dry, siri: !!req.siri, reply: text, ...extra });
    res.type('text/plain; charset=utf-8').send(text);
  };
  let list = splitIntents(q);
  if (list.length <= 1) list = [{ ...parseIntent(q), raw: q }];
  try {
    if (!dry && list.some((p) => p.intent !== 'unknown' && p.intent !== 'status') && rateLimited())
      return reply('명령이 너무 잦아요. 잠시 뒤에 다시 해 주세요', { intent: list.map((p) => p.intent).join('+'), limited: true });
    const texts = [];
    const extras = [];
    for (let i = 0; i < list.length; i++) {
      if (i > 0 && !dry) await sleepMs(1500);
      const { text, extra } = await runIntent(list[i], dry);
      texts.push(text);
      extras.push(extra);
      if (text === ASLEEP_MSG) break;
    }
    if (list.length === 1) return reply(texts[0], extras[0]);
    return reply(texts.join(', '), { intent: list.map((p) => p.intent).join('+'), steps: extras });
  } catch (e) {
    return reply('문제가 생겼어요. 잠시 뒤에 다시 해 주세요', { error: e.message.slice(0, 120) });
  }
}

botRouter.post('/xp/say', express.text({ type: ['text/*'] }), handleSay);
botRouter.get('/xp/say', handleSay);

// 주소에는 '열'·'잠금' 같은 말이 섞이므로 /say 의 parseIntent 로 보내지 않습니다.
// 같은 목적지가 이미 떠 있어도 생략하지 않고 항상 navigation_request 를 보냅니다.
export function normalizeNavText(raw) {
  return String(raw ?? '').trim().replace(/\s+/g, ' ').slice(0, 200);
}

export function buildNavPayload(address, now = Date.now()) {
  return {
    type: 'share_ext_content_raw',
    locale: 'ko-KR',
    timestamp_ms: String(now),
    value: { 'android.intent.extra.TEXT': address },
  };
}

export function navReplyText(address) {
  return `Xp 내비에 “${address.slice(0, 30)}” 보냈어요`;
}

function navFailText(r) {
  const why = String(r?.body?.response?.reason || r?.body?.error || '');
  if (!r || r.timedOut || r.status === 0 || r.status === 408 || r.status === 504 || /asleep|offline|timeout|timed out|unavailable|wake/i.test(why)) {
    return '차가 깨어나지 않았어요';
  }
  return '내비 전송에 실패했어요';
}

function readNavRaw(req) {
  const fromBody = req.body && (req.body.q ?? (typeof req.body === 'string' ? req.body : ''));
  return fromBody || req.query.q || '';
}

// siri-log 에는 해석된 이름·주소·id·실패 이유와 숫자 좌표만 남긴다.
// HTML, 쿠키, 응답 헤더, 정적지도 URL, 키는 넣지 않는다.
function kakaoLogFields(resolved) {
  if (!resolved?.kakao) return {};
  const out = {};
  if (resolved.id && /^\d{1,20}$/.test(String(resolved.id))) out.kakaoId = String(resolved.id);
  if (resolved.resolved) {
    if (resolved.name) out.kakaoName = String(resolved.name).replace(/\s+/g, ' ').trim().slice(0, 120);
    if (resolved.address) out.kakaoAddress = String(resolved.address).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (Number.isFinite(resolved.lon) && Number.isFinite(resolved.lat)) {
      out.kakaoLon = resolved.lon;
      out.kakaoLat = resolved.lat;
    }
  }
  if (!resolved.resolved && resolved.reason && /^[a-z0-9_]{1,40}$/.test(resolved.reason)) {
    out.kakaoReason = resolved.reason;
  }
  return out;
}

// 카카오 공유 문구·장소 이름·주소 해석은 차 깨우기 예산(SAY_BUDGET_MS)과 따로, 약 5초 안에서 끝낸다.
// 실패해도 예외로 요청을 끊지 않는다. 주소 해석이 안 되면 전화번호만 뺀 원문을 보낸다.
async function prepareNavText(raw) {
  try {
    const share = await resolveKakaoShare(raw);
    if (share.kakao) {
      return { address: normalizeNavText(share.text), kakao: kakaoLogFields(share) };
    }
    const place = await resolvePlaceKeyword(raw);
    if (place.keyword) {
      return { address: normalizeNavText(place.text), kakao: kakaoLogFields(place) };
    }
    const addr = await resolveAddressQuery(raw);
    if (addr.addressQuery) {
      return { address: normalizeNavText(addr.text), kakao: kakaoLogFields(addr) };
    }
    return { address: normalizeNavText(share.text), kakao: {} };
  } catch {
    let text = String(raw ?? '');
    let kakao = {};
    try {
      if (findKakaoTarget(text)) {
        text = fallbackKakaoText(text);
        kakao = { kakaoReason: 'error' };
      } else if (isPlaceKeyword(text)) {
        kakao = { kakaoReason: 'error' };
      } else if (isAddressQuery(text)) {
        text = stripPhones(text);
        kakao = { kakaoReason: 'error' };
      }
    } catch {
      kakao = { kakaoReason: 'error' };
    }
    return { address: normalizeNavText(text), kakao };
  }
}

async function handleNav(req, res) {
  const raw = readNavRaw(req);
  const dry = req.query.dry === '1';
  const prepared = await prepareNavText(raw);
  const address = prepared.address;
  const kakao = prepared.kakao;
  const reply = (text, extra = {}) => {
    logSiri({
      q: maskPhones(String(raw ?? '')),
      address: maskPhones(address),
      dry,
      siri: !!req.siri,
      reply: maskPhones(text),
      ...kakao,
      ...extra,
      intent: 'nav',
    });
    res.type('text/plain; charset=utf-8').send(text);
  };
  try {
    if (!address) return reply('복사된 주소가 없어요');
    if (!dry && rateLimited()) return reply('명령이 너무 잦아요. 잠시 뒤에 다시 해 주세요', { limited: true });
    if (dry) {
      return reply(`[dry] navigation_request ${JSON.stringify(buildNavPayload(address))}`, { command: 'navigation_request' });
    }
    const deadline = Date.now() + SAY_BUDGET_MS;
    const awake = await ensureAwake(deadline);
    if (!awake) return reply('차가 깨어나지 않았어요', { asleep: true });
    const payload = buildNavPayload(address);
    const { r, retried, asleep } = await sendWithRetry(awake.vin, 'navigation_request', payload, deadline);
    if (asleep || (r?.timedOut && !ok(r))) return reply('차가 깨어나지 않았어요', { retried, asleep: true });
    if (!ok(r)) {
      const why = r?.body?.response?.reason || r?.body?.error || `HTTP ${r?.status}`;
      return reply(navFailText(r), { status: r?.status, retried, why: String(why).slice(0, 120) });
    }
    return reply(navReplyText(address), { command: 'navigation_request', woke: awake.woke, retried });
  } catch (e) {
    const msg = e?.message === 'Xp 를 찾을 수 없어요' ? e.message : '문제가 생겼어요. 잠시 뒤에 다시 해 주세요';
    return reply(msg, { error: String(e?.message || e).slice(0, 120) });
  }
}

botRouter.post('/xp/nav', express.text({ type: ['text/*'] }), handleNav);
botRouter.get('/xp/nav', handleNav);
