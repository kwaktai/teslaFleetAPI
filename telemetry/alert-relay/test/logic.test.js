import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COOLDOWN_MS,
  DEFAULT_VIN,
  doorText,
  emptyState,
  evaluateSilence,
  formatSentryAlert,
  isLate,
  normalizeGear,
  normalizeSentry,
  parseAllowlist,
  parseNames,
  parseTopic,
  reduceTelemetry,
} from '../src/logic.js';

const VIN = DEFAULT_VIN;
const OTHER = '5YJSA1E26HF000001';
const T0 = Date.parse('2026-12-11T07:42:00.000Z');
const CLOSED = {
  DriverFront: false,
  PassengerFront: false,
  DriverRear: false,
  PassengerRear: false,
  TrunkFront: false,
  TrunkRear: false,
};

function options(extra = {}) {
  return {
    topicBase: 'telemetry',
    allowlist: parseAllowlist(''),
    names: parseNames(''),
    ...extra,
  };
}

function feed(state, field, value, now, createdAt) {
  const payload = createdAt == null
    ? JSON.stringify(value)
    : JSON.stringify({ value, created_at: createdAt });
  return reduceTelemetry(
    state,
    { topic: `telemetry/${VIN}/v/${field}`, payload, now },
    options(),
  );
}

function withContext(now = T0) {
  let state = emptyState();
  state = feed(state, 'Locked', true, now).state;
  state = feed(state, 'Gear', 'ShiftStateP', now).state;
  state = feed(state, 'DoorState', CLOSED, now).state;
  return state;
}

test('허용 VIN 기본값은 Xp 이고 빈 목록도 그 차만 남긴다', () => {
  assert.deepEqual([...parseAllowlist(undefined)], [VIN]);
  assert.deepEqual([...parseAllowlist('')], [VIN]);
  assert.deepEqual([...parseAllowlist(' 7saxcbe66tf488989 , kana ')], [VIN, 'KANA']);
  assert.equal(parseNames('')[VIN], 'Xp');
  assert.equal(parseNames('5YJSA1E26HF000001=Kana')['5YJSA1E26HF000001'], 'Kana');
});

test('토픽은 v0.10.2 MQTT 형식이다', () => {
  assert.deepEqual(parseTopic(`telemetry/${VIN}/v/SentryMode`), {
    kind: 'metric',
    vin: VIN,
    field: 'SentryMode',
  });
  assert.deepEqual(parseTopic(`telemetry/${VIN.toLowerCase()}/alerts/Customer/current`), {
    kind: 'alert',
    vin: VIN,
    name: 'Customer',
    scope: 'current',
  });
  assert.equal(parseTopic('other/vin/v/SentryMode'), null);
});

test('센트리 enum 접두사와 숫자를 Panic/Aware 로 정규화한다', () => {
  for (const raw of ['Panic', 'SentryModeStatePanic', 'SentryModePanic', 'panic']) {
    assert.equal(normalizeSentry(raw), 'Panic');
  }
  assert.equal(normalizeSentry('SentryModeStateAware'), 'Aware');
  assert.equal(normalizeSentry(5), 'Panic');
  assert.equal(normalizeSentry(4), 'Aware');
  assert.equal(normalizeGear('ShiftStateP'), 'P');
  assert.equal(normalizeGear('D'), 'D');
});

test('메시지 형식은 한 줄 한국어다', () => {
  const at = new Date('2026-12-11T07:42:00.000Z');
  const base = { name: 'Xp', at, locked: true, gear: 'P', doors: CLOSED, late: false };
  assert.equal(
    formatSentryAlert({ ...base, level: 'Panic' }),
    '🚨 Xp 센트리 경보(Panic) 16:42 KST · 잠김 · P · 문 닫힘',
  );
  assert.equal(
    formatSentryAlert({ ...base, level: 'Aware' }),
    '👀 Xp 센트리 감지(Aware) 16:42 KST · 잠김 · P · 문 닫힘',
  );
  assert.equal(
    formatSentryAlert({ ...base, level: 'Panic', late: true }),
    '늦은 알림 🚨 Xp 센트리 경보(Panic) 16:42 KST · 잠김 · P · 문 닫힘',
  );
  assert.equal(
    formatSentryAlert({ name: 'Xp', at, level: 'Panic', locked: null, gear: null, doors: null, late: false }),
    '🚨 Xp 센트리 경보(Panic) 16:42 KST',
  );
  assert.equal(
    formatSentryAlert({ name: 'Xp', at, level: 'Aware', late: false }),
    '👀 Xp 센트리 감지(Aware) 16:42 KST',
  );
  assert.equal(
    formatSentryAlert({ name: 'Xp', at, level: 'Panic', locked: true, late: false }),
    '🚨 Xp 센트리 경보(Panic) 16:42 KST · 잠김',
  );
  assert.equal(doorText({ ...CLOSED, DriverFront: true }), '문 열림');
  assert.equal(doorText(null), null);
});

test('허용되지 않은 VIN 은 무시한다', () => {
  const result = reduceTelemetry(
    emptyState(),
    { topic: `telemetry/${OTHER}/v/SentryMode`, payload: JSON.stringify('Panic'), now: T0 },
    options(),
  );
  assert.equal(result.notify, null);
  assert.equal(result.logs.length, 0);
  assert.equal(result.state.lastTelemetryAt, null);
});

test('Off 에서 Aware/Panic 으로 들어갈 때만 알리고 같은 상태는 다시 알리지 않는다', () => {
  let state = withContext();
  let result = feed(state, 'SentryMode', 'SentryModeStateOff', T0);
  assert.equal(result.notify, null);
  assert.equal(result.logs[0].event, 'sentry_transition');
  assert.equal(result.logs[0].to, 'Off');

  result = feed(result.state, 'SentryMode', 'SentryModeStateAware', T0 + 1000);
  assert.equal(result.notify, '👀 Xp 센트리 감지(Aware) 16:42 KST · 잠김 · P · 문 닫힘');

  result = feed(result.state, 'SentryMode', 'Aware', T0 + 2000);
  assert.equal(result.notify, null);
  assert.equal(result.logs.length, 0);

  result = feed(result.state, 'SentryMode', 'Panic', T0 + 3000);
  assert.equal(result.notify, '🚨 Xp 센트리 경보(Panic) 16:42 KST · 잠김 · P · 문 닫힘');
  assert.equal(result.logs[0].from, 'Aware');
  assert.equal(result.logs[0].alert, true);
});

test('Aware 는 5분, Panic 은 1분 쿨다운이고 서로 막지 않는다', () => {
  let state = withContext();
  state = feed(state, 'SentryMode', 'Off', T0).state;

  let result = feed(state, 'SentryMode', 'Aware', T0 + 1000);
  assert.ok(result.notify);
  state = feed(result.state, 'SentryMode', 'Armed', T0 + 2000).state;
  result = feed(state, 'SentryMode', 'Aware', T0 + 3000);
  assert.equal(result.notify, null);
  assert.equal(result.logs[0].suppressed, 'cooldown');

  result = feed(result.state, 'SentryMode', 'Armed', T0 + COOLDOWN_MS.Aware + 5000);
  result = feed(result.state, 'SentryMode', 'Aware', T0 + COOLDOWN_MS.Aware + 6000);
  assert.match(result.notify, /^👀 /);

  state = feed(result.state, 'SentryMode', 'Armed', T0 + COOLDOWN_MS.Aware + 7000).state;
  result = feed(state, 'SentryMode', 'Panic', T0 + COOLDOWN_MS.Aware + 8000);
  assert.match(result.notify, /^🚨 /);
  const panicAt = T0 + COOLDOWN_MS.Aware + 8000;
  state = feed(result.state, 'SentryMode', 'Armed', panicAt + 1000).state;
  result = feed(state, 'SentryMode', 'Panic', panicAt + 30_000);
  assert.equal(result.notify, null);
  assert.equal(result.logs[0].suppressed, 'cooldown');
  state = feed(result.state, 'SentryMode', 'Armed', panicAt + 40_000).state;
  result = feed(state, 'SentryMode', 'Panic', panicAt + COOLDOWN_MS.Panic + 1000);
  assert.match(result.notify, /^🚨 /);
});

test('created_at 이 10분보다 오래되면 늦은 알림을 붙이고, 없으면 붙이지 않는다', () => {
  assert.equal(isLate(new Date(T0), T0 + 10 * 60 * 1000), false);
  assert.equal(isLate(new Date(T0), T0 + 10 * 60 * 1000 + 1), true);
  assert.equal(isLate(null, T0 + 60 * 60 * 1000), false);

  let state = withContext();
  state = feed(state, 'SentryMode', 'Off', T0).state;
  const created = new Date(T0).toISOString();
  const late = feed(state, 'SentryMode', 'Panic', T0 + 11 * 60 * 1000, created);
  assert.equal(
    late.notify,
    '늦은 알림 🚨 Xp 센트리 경보(Panic) 16:42 KST · 잠김 · P · 문 닫힘',
  );
  assert.equal(late.logs[0].late, true);

  state = feed(late.state, 'SentryMode', 'Off', T0 + 12 * 60 * 1000).state;
  const fresh = feed(state, 'SentryMode', 'SentryModeStateAware', T0 + 12 * 60 * 1000 + 1000);
  assert.equal(fresh.notify.startsWith('늦은 알림'), false);
  assert.equal(fresh.logs[0].late, false);
  assert.equal(fresh.logs[0].created_at, null);
});

test('알림 레코드는 JSONL 로 남기고 푸시하지 않는다', () => {
  const payload = JSON.stringify({
    StartedAt: '2026-12-11T07:42:00Z',
    Audiences: ['Customer'],
  });
  const result = reduceTelemetry(
    emptyState(),
    { topic: `telemetry/${VIN}/alerts/SentryAware/current`, payload, now: T0 },
    options(),
  );
  assert.equal(result.notify, null);
  assert.equal(result.logs.length, 1);
  assert.equal(result.logs[0].event, 'alert_record');
  assert.equal(result.logs[0].name, 'SentryAware');
  assert.equal(result.logs[0].payload.Audiences[0], 'Customer');

  const ignored = reduceTelemetry(
    emptyState(),
    { topic: `telemetry/${OTHER}/alerts/X/current`, payload, now: T0 },
    options(),
  );
  assert.equal(ignored.logs.length, 0);
});

test('잠금·기어·문을 받은 적이 없으면 문장에 넣지 않는다', () => {
  let state = emptyState();
  state = feed(state, 'SentryMode', 'Off', T0).state;
  const aware = feed(state, 'SentryMode', 'Aware', T0 + 1000);
  assert.equal(aware.notify, '👀 Xp 센트리 감지(Aware) 16:42 KST');
  state = feed(aware.state, 'SentryMode', 'Armed', T0 + 2000).state;
  const panic = feed(state, 'SentryMode', 'Panic', T0 + 3000);
  assert.equal(panic.notify, '🚨 Xp 센트리 경보(Panic) 16:42 KST');
});

test('문 열림·잠금 해제는 알고 있을 때만 문장에 붙는다', () => {
  let state = emptyState();
  state = feed(state, 'Locked', false, T0).state;
  state = feed(state, 'Gear', 'ShiftStateD', T0).state;
  state = feed(state, 'DoorState', { ...CLOSED, PassengerFront: true }, T0).state;
  state = feed(state, 'SentryMode', 'Idle', T0).state;
  const result = feed(state, 'SentryMode', 'Aware', T0 + 1000);
  assert.equal(
    result.notify,
    '👀 Xp 센트리 감지(Aware) 16:42 KST · 잠금 해제 · D · 문 열림',
  );
});

test('침묵 경고는 기본으로 꺼져 있고, 켜면 한 번만 낸다', () => {
  const state = { ...emptyState(), lastTelemetryAt: T0, silenceWarned: false };
  assert.equal(evaluateSilence(state, T0 + 48 * 3600 * 1000, 0).notify, null);
  const first = evaluateSilence(state, T0 + 24 * 3600 * 1000, 24 * 3600 * 1000);
  assert.equal(first.notify, '⚠️ 센트리 텔레메트리 24시간 동안 수신 없음');
  const second = evaluateSilence(first.state, T0 + 48 * 3600 * 1000, 24 * 3600 * 1000);
  assert.equal(second.notify, null);

  const resumed = feed(first.state, 'SentryMode', 'Off', T0 + 25 * 3600 * 1000);
  assert.equal(resumed.state.silenceWarned, false);
});
