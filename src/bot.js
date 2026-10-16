import express from 'express';
import { config } from './config.js';
import fs from 'node:fs';
import path from 'node:path';
import { fleetFetch } from './tesla.js';
import { DEFAULT_ENDPOINTS } from './ownerApi.js';

// 봇 전용 라우터. Fleet API(유료)로 조회하되 캐시로 호출을 최소화합니다.
// 상태는 차량 목록(1회로 전 차량, 60초 캐시)으로 보고, vehicle_data 는 online 일 때만 부릅니다.
// 차를 깨우지 않으며, force_wake=1 일 때만 Fleet wake_up 을 호출합니다.
const DEFAULT_ALIASES = { kana: '1492931239318942', xp: '3462872885153061' };
const TTL_ACTIVE_MS = 30_000;
const TTL_ONLINE_MS = 120_000;
const PRODUCTS_TTL_MS = 60_000;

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

let productsCache = { at: 0, list: null, pending: null };
async function products() {
  const { status, body } = await fleetFetch('/api/1/vehicles');
  if (status !== 200 || !Array.isArray(body?.response)) throw new Error(`Fleet 차량 목록 실패 (HTTP ${status})`);
  return body.response;
}
async function getProducts(token, fresh) {
  if (!fresh && productsCache.list && Date.now() - productsCache.at < PRODUCTS_TTL_MS) {
    return productsCache.list;
  }
  if (!productsCache.pending) {
    productsCache.pending = products(token)
      .then((list) => {
        productsCache = { at: Date.now(), list, pending: null };
        return list;
      })
      .catch((e) => {
        productsCache.pending = null;
        throw e;
      });
  }
  return productsCache.pending;
}

function findVehicle(list, ref) {
  const r = String(ref).toUpperCase();
  return list.find((v) => String(v.id_s || v.id) === String(ref) || String(v.vehicle_id) === String(ref) || v.vin?.toUpperCase() === r);
}

const cacheFile = path.join(config.dataDir, 'bot-cache.json');
const cache = new Map(); // alias -> { at, summary }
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

function withAge(entry, extra = {}) {
  return { ...entry.summary, ...extra, cached_ago_s: Math.round((Date.now() - entry.at) / 1000) };
}

async function summarize(alias, { fresh = false, wake = false } = {}) {
  const ref = aliases.get(alias);
  if (!ref) throw Object.assign(new Error(`알 수 없는 별칭: ${alias}`), { status: 404 });
  const token = null;

  const cached = cache.get(alias);
  // 캐시가 TTL 안이면 Tesla 호출 없이 바로 반환
  if (cached && !fresh && !wake) {
    const ttl = isActive(cached.summary) ? TTL_ACTIVE_MS : TTL_ONLINE_MS;
    if (cached.summary.state === 'online' && Date.now() - cached.at < ttl) return withAge(cached);
  }

  const list = await getProducts(token, fresh || wake);
  const v = findVehicle(list, ref);
  if (!v) throw Object.assign(new Error(`차량을 찾을 수 없습니다: ${alias}`), { status: 404 });
  const id = v.vin || String(v.id_s || v.id);
  const name = v.display_name || alias;
  let state = v.state;

  if (state !== 'online' && wake) {
    await fleetFetch(`/api/1/vehicles/${encodeURIComponent(id)}/wake_up`, { method: 'POST' });
    for (let i = 0; i < 10 && state !== 'online'; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      state = findVehicle(await getProducts(token, true), ref)?.state || state;
    }
  }

  // 잠든/오프라인 차는 vehicle_data 를 부르지 않고 마지막 캐시 + 현재 state 반환
  if (state !== 'online') {
    if (cached) return withAge(cached, { state });
    return { ...flatten(name, state, {}), cached_ago_s: null };
  }

  const { status, body } = await fleetFetch(
    `/api/1/vehicles/${encodeURIComponent(id)}/vehicle_data?endpoints=${encodeURIComponent(DEFAULT_ENDPOINTS)}`
  );
  if (status !== 200 || !body?.response) {
    if (cached) return withAge(cached, { state: status === 408 ? 'asleep' : state });
    return { ...flatten(name, status === 408 ? 'asleep' : state, {}), cached_ago_s: null, error: `HTTP ${status}` };
  }
  const entry = { at: Date.now(), summary: flatten(name, 'online', body.response) };
  cache.set(alias, entry);
  persist();
  return withAge(entry);
}

const STATE_KO = { online: '온라인', asleep: '절전', offline: '오프라인' };
const yn = (b, t, f) => (b == null ? '?' : b ? t : f);
function toText(s) {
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
  if (s.cached_ago_s) parts.push(s.cached_ago_s >= 3600 ? `${Math.round(s.cached_ago_s / 3600)}시간 전` : s.cached_ago_s >= 60 ? `${Math.round(s.cached_ago_s / 60)}분 전` : `${s.cached_ago_s}초 전`);
  return parts.join(', ');
}

export const botRouter = express.Router();

function opts(req) {
  return { fresh: req.query.fresh === '1', wake: req.query.force_wake === '1' };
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
  const results = await Promise.all(
    names.map((a) => summarize(a, opts(req)).catch((e) => ({ name: a, state: 'error', error: e.message })))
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
