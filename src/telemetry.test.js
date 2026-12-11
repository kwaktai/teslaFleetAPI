import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildTelemetryBody,
  describeCa,
  isDryQuery,
  readCaPem,
  redactTelemetryBody,
  TELEMETRY_FIELDS,
} from './telemetry.js';

const MARKER = 'Tm90QVNlY3JldE1hcmtlckJsb2Nr';
const PEM = `-----BEGIN CERTIFICATE-----\n${MARKER}\n-----END CERTIFICATE-----\n`;

test('등록 본문은 호스트 8443 과 SentryMode 1초만 담는다', () => {
  const body = buildTelemetryBody({
    vin: '7SAXCBE66TF488989',
    ca: PEM,
    hostname: 't.kwakhome.com',
    port: 8443,
  });
  assert.deepEqual(body.vins, ['7SAXCBE66TF488989']);
  assert.equal(body.config.hostname, 't.kwakhome.com');
  assert.equal(body.config.port, 8443);
  assert.equal(body.config.ca, PEM);
  assert.deepEqual(body.config.fields, { SentryMode: { interval_seconds: 1 } });
  assert.deepEqual(body.config.fields, TELEMETRY_FIELDS);
  assert.equal(Object.hasOwn(body.config, 'alert_types'), false);
  assert.equal(body.config.exp, undefined);
});

test('TTL 을 주면 exp 만 추가된다', () => {
  const exp = 1_800_000_000;
  const body = buildTelemetryBody({
    vin: '7SAXCBE66TF488989',
    ca: PEM,
    hostname: 't.kwakhome.com',
    port: 8443,
    exp,
  });
  assert.equal(body.config.exp, exp);
});

test('dry 응답의 ca 는 길이와 지문뿐이고 본문이 없다', () => {
  const body = buildTelemetryBody({
    vin: '7SAXCBE66TF488989',
    ca: PEM,
    hostname: 't.kwakhome.com',
    port: 8443,
  });
  const redacted = redactTelemetryBody(body);
  const packed = JSON.stringify(redacted);
  assert.equal(packed.includes('BEGIN CERTIFICATE'), false);
  assert.equal(packed.includes(MARKER), false);
  assert.equal(redacted.config.ca.length, PEM.length);
  assert.match(redacted.config.ca.fingerprint, /^sha256:[0-9a-f]{2}(:[0-9a-f]{2})+$/);
  assert.equal(describeCa(PEM).fingerprint, redacted.config.ca.fingerprint);
  assert.equal(body.config.ca, PEM);
});

test('dry 쿼리와 CA 파일 읽기', () => {
  assert.equal(isDryQuery('1'), true);
  assert.equal(isDryQuery('true'), true);
  assert.equal(isDryQuery(''), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-ca-'));
  const file = path.join(dir, 'ca.crt');
  assert.throws(() => readCaPem(file), /CA 인증서를 찾을 수 없습니다/);
  fs.writeFileSync(file, PEM);
  const read = readCaPem(file);
  assert.equal(read.includes('BEGIN CERTIFICATE'), true);
  assert.equal(read.includes(MARKER), true);
  fs.writeFileSync(file, 'not a cert\n');
  assert.throws(() => readCaPem(file), /인증서가 없습니다/);
});
