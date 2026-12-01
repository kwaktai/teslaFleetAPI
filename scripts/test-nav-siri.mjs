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

function request({ method = 'GET', path: reqPath, headers = {}, body = null }) {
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
    req.setTimeout(5000, () => req.destroy(new Error(`timeout ${method} ${reqPath}`)));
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
}

await new Promise((resolve) => server.close(resolve));
console.log('OK nav-siri');
