import assert from 'node:assert/strict';
import test from 'node:test';
import { backoffMs, deliverNotification, isDryRun } from '../src/notify.js';

const TOKEN = 'super-secret-token';

test('백오프는 1초, 2초, 4초다', () => {
  assert.deepEqual([0, 1, 2].map(backoffMs), [1000, 2000, 4000]);
  assert.equal(isDryRun('true'), true);
  assert.equal(isDryRun('0'), false);
});

test('성공하면 한 번만 보내고 본문은 text 다', async () => {
  let calls = 0;
  let seen = null;
  const result = await deliverNotification({
    url: 'http://notify.test/infinite/api/bot/notify',
    token: TOKEN,
    text: '🚨 Xp 센트리 경보(Panic) 16:42 KST',
    fetchImpl: async (url, init) => {
      calls += 1;
      seen = { url, init };
      return { ok: true, status: 204 };
    },
    log: () => {
      throw new Error('success should not log');
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 1);
  assert.equal(calls, 1);
  assert.equal(seen.url, 'http://notify.test/infinite/api/bot/notify');
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(seen.init.body), { text: '🚨 Xp 센트리 경보(Panic) 16:42 KST' });
});

test('실패하면 3번 재시도하고 토큰은 로그에 없다', async () => {
  const sleeps = [];
  const logs = [];
  let calls = 0;
  const result = await deliverNotification({
    url: 'http://notify.test/hook',
    token: TOKEN,
    text: 'hello',
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) {
        const err = new Error(`${TOKEN} must not be logged`);
        err.name = 'NotifyBoom';
        throw err;
      }
      return { ok: false, status: 503 };
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (line) => logs.push(line),
  });
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 4);
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [1000, 2000, 4000]);
  const joined = logs.join('\n');
  assert.equal(joined.includes(TOKEN), false);
  assert.match(joined, /notify_failed/);
  assert.match(joined, /NotifyBoom/);
});

test('DRY_RUN 은 HTTP 를 호출하지 않는다', async () => {
  const logs = [];
  const result = await deliverNotification({
    url: 'http://notify.test/hook',
    token: TOKEN,
    text: '👀 Xp 센트리 감지(Aware)',
    dryRun: true,
    fetchImpl: async () => {
      throw new Error('fetch should not run');
    },
    log: (line) => logs.push(line),
  });
  assert.equal(result.dryRun, true);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].includes(TOKEN), false);
  assert.match(logs[0], /센트리 감지/);
});
