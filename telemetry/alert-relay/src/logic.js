// Fleet Telemetry v0.10.2 MQTT 페이로드를 센트리 알림으로 바꿉니다.
// 토픽 (datastore/mqtt/README.md, v0.10.2 mqtt_payload.go):
//   <topic_base>/<vin>/v/<field>
//   <topic_base>/<vin>/alerts/<name>/current|history
// V 레코드 값은 JSON 으로 인코딩된 필드 값 자체입니다 (created_at 없음).
// { value, created_at } 봉투가 있으면 그 시각으로 늦은 알림을 판단합니다.

export const DEFAULT_VIN = '7SAXCBE66TF488989';
export const DEFAULT_NAME = 'Xp';

export const SENTRY_STATES = ['Unknown', 'Off', 'Idle', 'Armed', 'Aware', 'Panic', 'Quiet'];
export const COOLDOWN_MS = {
  Aware: 5 * 60 * 1000,
  Panic: 60 * 1000,
};
export const LATE_MS = 10 * 60 * 1000;

const SENTRY_BY_NUMBER = {
  0: 'Unknown',
  1: 'Off',
  2: 'Idle',
  3: 'Armed',
  4: 'Aware',
  5: 'Panic',
  6: 'Quiet',
};

const DOOR_KEYS = [
  'DriverFront',
  'PassengerFront',
  'DriverRear',
  'PassengerRear',
  'TrunkFront',
  'TrunkRear',
];

const GEAR_MAP = {
  P: 'P',
  R: 'R',
  N: 'N',
  D: 'D',
  Park: 'P',
  Reverse: 'R',
  Neutral: 'N',
  Drive: 'D',
  Invalid: '?',
  Unknown: '?',
  SNA: '?',
};

export function emptyState() {
  return { lastTelemetryAt: null, silenceWarned: false, vins: {} };
}

export function parseAllowlist(raw, fallback = [DEFAULT_VIN]) {
  const list = String(raw ?? '')
    .split(',')
    .map((part) => part.trim().toUpperCase())
    .filter(Boolean);
  return new Set(list.length ? list : fallback);
}

export function parseNames(raw, defaults = { [DEFAULT_VIN]: DEFAULT_NAME }) {
  const map = { ...defaults };
  for (const entry of String(raw ?? '').split(',')) {
    const eq = entry.indexOf('=');
    if (eq === -1) continue;
    const vin = entry.slice(0, eq).trim().toUpperCase();
    const name = entry.slice(eq + 1).trim();
    if (vin && name) map[vin] = name;
  }
  return map;
}

export function vehicleName(names, vin) {
  return names[vin] || vin;
}

export function parseTopic(topic, topicBase = 'telemetry') {
  const base = String(topicBase || 'telemetry').replace(/\/+$/, '');
  const prefix = `${base}/`;
  if (!topic.startsWith(prefix)) return null;
  const rest = topic.slice(prefix.length).split('/');
  const vin = (rest[0] || '').trim().toUpperCase();
  if (!vin) return null;
  if (rest[1] === 'v' && rest[2]) {
    return { kind: 'metric', vin, field: rest[2] };
  }
  if (rest[1] === 'alerts' && rest[2]) {
    return { kind: 'alert', vin, name: rest[2], scope: rest[3] || '' };
  }
  return null;
}

export function decodePayload(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function parseTime(raw) {
  if (raw == null || raw === '') return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const date = new Date(String(raw));
  return Number.isNaN(date.getTime()) ? null : date;
}

// 공식 MQTT 는 필드 값만 보냅니다. 테스트·향후 봉투는 value + created_at 입니다.
export function unwrapRecord(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { value: parsed, createdAt: null };
  }
  const hasValue = Object.prototype.hasOwnProperty.call(parsed, 'value')
    || Object.prototype.hasOwnProperty.call(parsed, 'Value');
  const createdRaw = parsed.created_at ?? parsed.CreatedAt ?? parsed.createdAt ?? null;
  if (!hasValue || createdRaw == null) {
    return { value: parsed, createdAt: null };
  }
  const value = parsed.value !== undefined ? parsed.value : parsed.Value;
  return { value, createdAt: parseTime(createdRaw) };
}

export function normalizeSentry(value) {
  if (typeof value === 'number' && SENTRY_BY_NUMBER[value]) return SENTRY_BY_NUMBER[value];
  if (typeof value !== 'string') return null;
  let text = value.trim();
  if (text.startsWith('SentryModeState')) text = text.slice('SentryModeState'.length);
  else if (text.startsWith('SentryMode') && text.length > 'SentryMode'.length) {
    text = text.slice('SentryMode'.length);
  }
  const hit = SENTRY_STATES.find((state) => state.toLowerCase() === text.toLowerCase());
  return hit || null;
}

export function normalizeLocked(value) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === 'true') return true;
  if (value === 0 || value === 'false') return false;
  return null;
}

export function normalizeGear(value) {
  if (value == null) return null;
  let text = String(value).trim();
  if (text.startsWith('ShiftState')) text = text.slice('ShiftState'.length);
  if (GEAR_MAP[text]) return GEAR_MAP[text];
  if (/^[PRND]$/i.test(text)) return text.toUpperCase();
  return null;
}

export function doorText(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const known = DOOR_KEYS.filter((key) => typeof value[key] === 'boolean');
  if (!known.length) return null;
  return known.some((key) => value[key]) ? '문 열림' : '문 닫힘';
}

export function lockText(locked) {
  if (locked === true) return '잠김';
  if (locked === false) return '잠금 해제';
  return null;
}

export function gearText(gear) {
  if (!gear || gear === '?') return null;
  return gear;
}

export function formatKst(date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Seoul',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const hour = parts.find((part) => part.type === 'hour')?.value ?? '00';
  const minute = parts.find((part) => part.type === 'minute')?.value ?? '00';
  return `${hour}:${minute} KST`;
}

export function formatSentryAlert({ name, level, at, locked, gear, doors, late }) {
  const icon = level === 'Panic' ? '🚨' : '👀';
  const label = level === 'Panic' ? '센트리 경보(Panic)' : '센트리 감지(Aware)';
  const extra = [lockText(locked), gearText(gear), doorText(doors)].filter(Boolean);
  let body = `${icon} ${name} ${label} ${formatKst(at)}`;
  if (extra.length) body += ` · ${extra.join(' · ')}`;
  return late ? `늦은 알림 ${body}` : body;
}

export function isLate(createdAt, now) {
  if (!createdAt) return false;
  return now - createdAt.getTime() > LATE_MS;
}

function blankVin() {
  return {
    sentry: null,
    locked: null,
    gear: null,
    doors: null,
    cooldown: { Aware: 0, Panic: 0 },
  };
}

function touch(state, now) {
  state.lastTelemetryAt = now;
  state.silenceWarned = false;
}

export function reduceTelemetry(state, message, options) {
  const next = structuredClone(state);
  const now = message.now;
  const topicBase = options.topicBase || 'telemetry';
  const parsedTopic = parseTopic(message.topic, topicBase);
  if (!parsedTopic || !options.allowlist.has(parsedTopic.vin)) {
    return { state: next, logs: [], notify: null };
  }

  const parsed = decodePayload(message.payload);
  const stamp = new Date(now).toISOString();
  touch(next, now);

  if (parsedTopic.kind === 'alert') {
    return {
      state: next,
      notify: null,
      logs: [{
        t: stamp,
        event: 'alert_record',
        vin: parsedTopic.vin,
        name: parsedTopic.name,
        scope: parsedTopic.scope,
        payload: parsed,
      }],
    };
  }

  const { value, createdAt } = unwrapRecord(parsed);
  const vinState = next.vins[parsedTopic.vin] || blankVin();
  next.vins[parsedTopic.vin] = vinState;
  const logs = [];

  if (parsedTopic.field === 'Locked') {
    const locked = normalizeLocked(value);
    if (locked !== null) vinState.locked = locked;
    return { state: next, logs, notify: null };
  }
  if (parsedTopic.field === 'Gear') {
    const gear = normalizeGear(value);
    if (gear) vinState.gear = gear;
    return { state: next, logs, notify: null };
  }
  if (parsedTopic.field === 'DoorState') {
    if (value && typeof value === 'object') vinState.doors = value;
    return { state: next, logs, notify: null };
  }
  if (parsedTopic.field !== 'SentryMode') {
    return { state: next, logs, notify: null };
  }

  const sentry = normalizeSentry(value);
  if (!sentry) {
    logs.push({ t: stamp, event: 'sentry_unparsed', vin: parsedTopic.vin, raw: value });
    return { state: next, logs, notify: null };
  }

  const previous = vinState.sentry;
  if (previous === sentry) {
    return { state: next, logs, notify: null };
  }
  vinState.sentry = sentry;

  const level = sentry === 'Aware' || sentry === 'Panic' ? sentry : null;
  const late = isLate(createdAt, now);
  let alert = false;
  let suppressed = null;
  if (level) {
    const last = vinState.cooldown[level] || 0;
    if (now - last >= COOLDOWN_MS[level]) {
      alert = true;
      vinState.cooldown[level] = now;
    } else {
      suppressed = 'cooldown';
    }
  }

  logs.push({
    t: stamp,
    event: 'sentry_transition',
    vin: parsedTopic.vin,
    from: previous,
    to: sentry,
    alert,
    late,
    suppressed,
    created_at: createdAt ? createdAt.toISOString() : null,
  });

  if (!alert) return { state: next, logs, notify: null };

  const at = createdAt || new Date(now);
  return {
    state: next,
    logs,
    notify: formatSentryAlert({
      name: vehicleName(options.names, parsedTopic.vin),
      level,
      at,
      locked: vinState.locked,
      gear: vinState.gear,
      doors: vinState.doors,
      late,
    }),
  };
}

export function evaluateSilence(state, now, warnMs) {
  if (!warnMs || warnMs <= 0) return { state, notify: null };
  if (!state.lastTelemetryAt || state.silenceWarned) return { state, notify: null };
  if (now - state.lastTelemetryAt < warnMs) return { state, notify: null };
  const hours = Math.round(warnMs / 3600000);
  return {
    state: { ...state, silenceWarned: true },
    notify: `⚠️ 센트리 텔레메트리 ${hours}시간 동안 수신 없음`,
  };
}
