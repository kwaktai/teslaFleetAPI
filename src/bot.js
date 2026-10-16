import express from 'express';
import { config } from './config.js';
import fs from 'node:fs';
import path from 'node:path';
import { fleetFetch } from './tesla.js';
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
