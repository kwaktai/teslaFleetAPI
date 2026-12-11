import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { config, proxyCaPath } from './config.js';
import { resolveVehicle } from './vehicles.js';
import { record } from './usage.js';
import { getAccessToken } from './tesla.js';

// 차량에 넣을 스트림 필드. 센트리만 1초, 나머지는 상태 문맥용으로 듬성듬성 받습니다.
export const TELEMETRY_FIELDS = {
  SentryMode: { interval_seconds: 1 },
  Locked: { interval_seconds: 5 },
  DoorState: { interval_seconds: 5 },
  Gear: { interval_seconds: 10 },
};

export function isDryQuery(value) {
  return ['1', 'true', 'yes'].includes(String(value ?? '').trim().toLowerCase());
}

export function telemetryCaFile() {
  return process.env.TELEMETRY_CA_FILE || path.join(config.dataDir, 'telemetry-ca.pem');
}

export function telemetryTarget() {
  const hostname = process.env.TELEMETRY_HOSTNAME || config.domain;
  const port = Number(process.env.TELEMETRY_PORT || 8443);
  const ttlDays = Number(process.env.TELEMETRY_CONFIG_TTL_DAYS || 0);
  const exp = ttlDays > 0 ? Math.floor(Date.now() / 1000) + Math.round(ttlDays * 86400) : undefined;
  return { hostname, port, exp };
}

export function buildTelemetryBody({ vin, ca, hostname, port, exp }) {
  const fleetConfig = {
    hostname,
    port,
    ca,
    fields: structuredClone(TELEMETRY_FIELDS),
    alert_types: ['customer'],
  };
  if (exp) fleetConfig.exp = exp;
  return { vins: [vin], config: fleetConfig };
}

function pemToDer(pem) {
  const b64 = String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Buffer.from(b64, 'base64');
  if (!b64 || der.length === 0) return Buffer.from(String(pem), 'utf8');
  return der;
}

// dry=1 응답에는 CA 본문 대신 길이와 SHA-256 지문만 넣습니다.
export function describeCa(pem) {
  const der = pemToDer(pem);
  const hex = crypto.createHash('sha256').update(der).digest('hex');
  const fingerprint = hex.match(/.{2}/g).join(':');
  return { length: String(pem).length, fingerprint: `sha256:${fingerprint}` };
}

export function redactTelemetryBody(body) {
  const copy = structuredClone(body);
  if (typeof copy?.config?.ca === 'string') {
    copy.config.ca = describeCa(copy.config.ca);
  }
  return copy;
}

export function readCaPem(file = telemetryCaFile()) {
  let pem;
  try {
    pem = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      const missing = new Error(
        `CA 인증서를 찾을 수 없습니다 (${file}). ` +
          'make-certs.sh 가 찍은 ca.crt 를 이 경로에 복사하거나 TELEMETRY_CA_FILE 을 지정하세요.',
      );
      missing.code = 'ENOENT';
      throw missing;
    }
    throw err;
  }
  const trimmed = pem.trim();
  if (!trimmed.includes('BEGIN CERTIFICATE')) {
    const invalid = new Error(`CA 파일에 인증서가 없습니다: ${file}`);
    invalid.code = 'EINVAL';
    throw invalid;
  }
  return trimmed.endsWith('\n') ? trimmed : `${trimmed}\n`;
}

function proxyTesla(method, pathname, body) {
  if (!fs.existsSync(proxyCaPath)) {
    throw new Error(
      `프록시 인증서를 찾을 수 없습니다 (${proxyCaPath}). ` +
        'tesla-http-proxy 컨테이너가 실행 중인지 확인하세요.',
    );
  }

  return (async () => {
    const token = await getAccessToken();
    record('fleet', pathname);
    const ca = fs.readFileSync(proxyCaPath);
    const url = new URL(config.proxyUrl);
    const payload = body === undefined ? null : JSON.stringify(body);

    return new Promise((resolve, reject) => {
      const headers = { Authorization: `Bearer ${token}` };
      if (payload != null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      const req = https.request(
        {
          hostname: url.hostname,
          port: url.port || 443,
          path: pathname,
          method,
          ca,
          servername: url.hostname,
          headers,
          timeout: 30_000,
        },
        (res) => {
          let raw = '';
          res.on('data', (chunk) => {
            raw += chunk;
          });
          res.on('end', () => {
            let parsed = raw;
            try {
              parsed = raw ? JSON.parse(raw) : {};
            } catch {
              // 프록시가 평문을 돌려주면 그대로 전달합니다.
            }
            resolve({ status: res.statusCode, body: parsed });
          });
        },
      );
      req.on('timeout', () => {
        req.destroy(new Error('프록시 응답 시간 초과'));
      });
      req.on('error', reject);
      if (payload != null) req.write(payload);
      req.end();
    });
  })();
}

async function sendProxy(res, method, pathname, body) {
  const result = await proxyTesla(method, pathname, body);
  res.status(result.status).json(result.body);
}

export function registerTelemetryRoutes(app) {
  // 서명 프록시가 POST /api/1/vehicles/fleet_telemetry_config 를 JWS 로 바꿔 Tesla 에 전달합니다.
  app.post('/api/telemetry/config/:id', async (req, res) => {
    try {
      const vin = await resolveVehicle(req.params.id);
      const ca = readCaPem();
      const target = telemetryTarget();
      if (!target.hostname) {
        return res.status(500).json({ error: 'TESLA_DOMAIN 또는 TELEMETRY_HOSTNAME 이 필요합니다.' });
      }
      const body = buildTelemetryBody({ vin, ca, ...target });
      if (isDryQuery(req.query.dry)) {
        return res.json({ dry: true, sent: false, body: redactTelemetryBody(body) });
      }
      await sendProxy(res, 'POST', '/api/1/vehicles/fleet_telemetry_config', body);
    } catch (err) {
      const status = err.code === 'ENOENT' || err.code === 'EINVAL' ? 500 : 502;
      res.status(status).json({ error: err.message });
    }
  });

  app.get('/api/telemetry/config/:id/errors', async (req, res) => {
    try {
      const vin = await resolveVehicle(req.params.id);
      await sendProxy(res, 'GET', `/api/1/vehicles/${encodeURIComponent(vin)}/fleet_telemetry_errors`);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  app.get('/api/telemetry/config/:id', async (req, res) => {
    try {
      const vin = await resolveVehicle(req.params.id);
      await sendProxy(res, 'GET', `/api/1/vehicles/${encodeURIComponent(vin)}/fleet_telemetry_config`);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  app.delete('/api/telemetry/config/:id', async (req, res) => {
    try {
      const vin = await resolveVehicle(req.params.id);
      await sendProxy(res, 'DELETE', `/api/1/vehicles/${encodeURIComponent(vin)}/fleet_telemetry_config`);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });
}
