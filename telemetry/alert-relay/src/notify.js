// NOTIFY_URL 로 {"text"} 를 보냅니다. 토큰은 로그에 남기지 않습니다.
// 실패하면 1s, 2s, 4s 간격으로 3번 더 시도합니다 (최초 1회 + 재시도 3회).

export function backoffMs(retryIndex) {
  return 1000 * 2 ** retryIndex;
}

export function isDryRun(value) {
  return ['1', 'true', 'yes'].includes(String(value ?? '').trim().toLowerCase());
}

function logLine(log, entry) {
  const line = JSON.stringify(entry);
  if (log) log(line);
  else console.log(line);
}

export async function deliverNotification({
  url,
  token,
  text,
  dryRun = false,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log,
  maxRetries = 3,
  timeoutMs = 10_000,
}) {
  if (dryRun) {
    logLine(log, { event: 'notify_dry_run', text });
    return { ok: true, dryRun: true, attempts: 0 };
  }
  if (!token) {
    logLine(log, { event: 'notify_failed', reason: 'missing_token', attempts: 0 });
    return { ok: false, attempts: 0, status: 0 };
  }

  const attempts = maxRetries + 1;
  let status = 0;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      if (res.ok) return { ok: true, status, attempts: i + 1 };
    } catch (err) {
      status = 0;
      // err.message 에 요청 헤더가 섞여 들어와도 토큰이 로그로 나가지 않게 이름만 남깁니다.
      logLine(log, { event: 'notify_attempt_error', attempt: i + 1, name: err?.name || 'Error' });
    }
    if (i < attempts - 1) await sleep(backoffMs(i));
  }

  logLine(log, { event: 'notify_failed', attempts, status });
  return { ok: false, status, attempts };
}
