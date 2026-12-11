import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import mqtt from 'mqtt';
import {
  emptyState,
  evaluateSilence,
  parseAllowlist,
  parseNames,
  reduceTelemetry,
} from './logic.js';
import { deliverNotification, isDryRun } from './notify.js';

function readSecret(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`${label} 파일을 읽을 수 없습니다 (${file}): ${err.code || 'error'}`);
  }
  const trimmed = text.trim();
  if (!trimmed) throw new Error(`${label} 파일이 비어 있습니다 (${file})`);
  return trimmed;
}

function statePath(dir) {
  return path.join(dir, 'relay-state.json');
}

function logPath(dir) {
  return path.join(dir, 'sentry-events.jsonl');
}

export function loadState(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(dir), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.vins) return emptyState();
    return parsed;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.log(JSON.stringify({ event: 'state_reset', code: err.code || 'invalid' }));
    }
    return emptyState();
  }
}

export function saveState(dir, state) {
  fs.mkdirSync(dir, { recursive: true });
  const dest = statePath(dir);
  const tmp = `${dest}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, dest);
}

function appendLogs(dir, logs) {
  if (!logs.length) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(logPath(dir), `${logs.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
}

export function createRelay(env = process.env) {
  const dataDir = env.DATA_DIR || '/data';
  const allowlist = parseAllowlist(env.VIN_ALLOWLIST);
  const names = parseNames(env.VEHICLE_NAMES);
  const topicBase = env.TOPIC_BASE || 'telemetry';
  const dryRun = isDryRun(env.DRY_RUN);
  const warnMs = Number(env.SILENCE_WARN_HOURS || 0) * 3600 * 1000;
  const notifyUrl = env.NOTIFY_URL || 'http://host.docker.internal:4182/infinite/api/bot/notify';
  const tokenFile = env.NOTIFY_TOKEN_FILE || '';
  let state = loadState(dataDir);
  // MQTT 메시지가 겹쳐도 상태·JSONL·알림 순서가 섞이지 않게 한 줄로 처리합니다.
  let tail = Promise.resolve();
  function enqueue(fn) {
    const run = tail.then(fn, fn);
    tail = run.then(() => {}, () => {});
    return run;
  }

  async function send(text) {
    let token = '';
    if (!dryRun) {
      try {
        token = readSecret(tokenFile, '알림 토큰');
      } catch (err) {
        console.log(JSON.stringify({ event: 'notify_failed', reason: 'token_file', code: err.message.includes('비어') ? 'empty' : 'unreadable' }));
        return;
      }
    }
    await deliverNotification({
      url: notifyUrl,
      token,
      text,
      dryRun,
    });
  }

  function handle(topic, payload, now = Date.now()) {
    return enqueue(async () => {
      const result = reduceTelemetry(state, { topic, payload, now }, { topicBase, allowlist, names });
      state = result.state;
      appendLogs(dataDir, result.logs);
      if (result.notify) await send(result.notify);
      saveState(dataDir, state);
      return result;
    });
  }

  function checkSilence(now = Date.now()) {
    return enqueue(async () => {
      const result = evaluateSilence(state, now, warnMs);
      state = result.state;
      if (!result.notify) return null;
      appendLogs(dataDir, [{ t: new Date(now).toISOString(), event: 'silence', text: result.notify }]);
      saveState(dataDir, state);
      await send(result.notify);
      return result.notify;
    });
  }

  return {
    dataDir,
    allowlist,
    dryRun,
    warnMs,
    handle,
    checkSilence,
    topics() {
      return [
        `${topicBase}/+/v/SentryMode`,
        `${topicBase}/+/v/Locked`,
        `${topicBase}/+/v/DoorState`,
        `${topicBase}/+/v/Gear`,
        `${topicBase}/+/alerts/#`,
      ];
    },
  };
}

export async function main() {
  const relay = createRelay();
  const password = readSecret(process.env.MQTT_PASSWORD_FILE, 'MQTT 비밀번호');
  const url = process.env.MQTT_URL || 'mqtt://mosquitto:1883';
  const username = process.env.MQTT_USERNAME || 'fleet';

  console.log(JSON.stringify({
    event: 'relay_start',
    dry_run: relay.dryRun,
    vins: [...relay.allowlist],
    silence_warn_hours: relay.warnMs / 3600000,
  }));

  const client = mqtt.connect(url, {
    username,
    password,
    clientId: 'alert-relay',
    reconnectPeriod: 5000,
    protocolVersion: 4,
  });

  client.on('connect', () => {
    client.subscribe(relay.topics(), { qos: 1 }, (err) => {
      if (err) console.log(JSON.stringify({ event: 'subscribe_error', name: err.name || 'Error' }));
      else console.log(JSON.stringify({ event: 'subscribed', topics: relay.topics() }));
    });
  });

  client.on('message', (topic, payload) => {
    relay.handle(topic, payload).catch((err) => {
      console.log(JSON.stringify({ event: 'handle_error', name: err?.name || 'Error' }));
    });
  });

  client.on('error', (err) => {
    console.log(JSON.stringify({ event: 'mqtt_error', name: err?.name || 'Error' }));
  });

  if (relay.warnMs > 0) {
    setInterval(() => {
      Promise.resolve(relay.checkSilence()).catch((err) => {
        console.log(JSON.stringify({ event: 'silence_error', name: err?.name || 'Error' }));
      });
    }, 60_000).unref?.();
  }
}

const isDirect = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirect) {
  main().catch((err) => {
    const message = String(err?.message || '');
    const detail = message.includes('파일을') ? message : (err?.name || 'Error');
    console.log(JSON.stringify({ event: 'fatal', detail }));
    process.exit(1);
  });
}
