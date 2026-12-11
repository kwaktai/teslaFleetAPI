// server.json 템플릿에 MQTT 비밀번호를 넣어 런타임 설정을 만듭니다.
// 비밀번호는 파일에서만 읽고, 표준 출력에는 결과 경로만 찍습니다.
import fs from 'node:fs';
import path from 'node:path';

const [template, passwordFile, outFile] = process.argv.slice(2);
if (!template || !passwordFile || !outFile) {
  console.error('usage: render-server-config.mjs <template.json> <password-file> <out.json>');
  process.exit(2);
}

let password;
try {
  password = fs.readFileSync(passwordFile, 'utf8');
} catch (err) {
  console.error(`비밀번호 파일을 읽을 수 없습니다 (${passwordFile}): ${err.code || 'error'}`);
  process.exit(1);
}

password = password.replace(/\r?\n$/, '');
if (!password || /[\r\n]/.test(password)) {
  console.error('비밀번호 파일은 비어 있지 않은 한 줄이어야 합니다.');
  process.exit(1);
}

const cfg = JSON.parse(fs.readFileSync(template, 'utf8'));
if (!cfg.mqtt || typeof cfg.mqtt !== 'object') {
  console.error('템플릿에 mqtt 객체가 없습니다.');
  process.exit(1);
}
cfg.mqtt.password = password;

const dest = path.resolve(outFile);
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
console.log(`server_config=${dest}`);
