// Unit test: unsigned nav commands route via REST; gps order defaults to 1.
import assert from 'node:assert/strict';
import { REST_COMMANDS } from '../src/catalog.js';

const UNSIGNED_NAV = [
  'navigation_request',
  'navigation_gps_request',
  'navigation_sc_request',
  'navigation_waypoints_request',
];

for (const name of UNSIGNED_NAV) {
  assert.equal(REST_COMMANDS.has(name), true, `${name} must be REST (bypass proxy)`);
}

// Mimic sendCommand body prep for gps order default (same logic as commands.js).
function prepGpsBody(payload) {
  const body = payload && Object.keys(payload).length ? { ...payload } : {};
  if (body.order == null) body.order = 1;
  return body;
}

assert.deepEqual(prepGpsBody({ lat: 1, lon: 2 }), { lat: 1, lon: 2, order: 1 });
assert.deepEqual(prepGpsBody({ lat: 1, lon: 2, order: 0 }), { lat: 1, lon: 2, order: 0 });
assert.deepEqual(prepGpsBody({ lat: 1, lon: 2, order: 2 }), { lat: 1, lon: 2, order: 2 });
assert.deepEqual(prepGpsBody({}), { order: 1 });

console.log('OK nav-routing');
