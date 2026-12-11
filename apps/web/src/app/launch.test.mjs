// node --test apps/web/src/app/launch.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { customGameId, parseLaunch } from './launch.js';

test('custom game ids match the host agent', () => {
  // Same value as TestCustomGameID in host-agent/internal/steam/custom_test.go.
  assert.equal(customGameId('undertale'), '14092234924580929536');
  assert.equal(BigInt(customGameId('fnaf-sotm')) & 0xffffffffn, 0x03000000n);
});

test('parses launch requests and refuses anything else', () => {
  assert.deepEqual(parseLaunch({ launch: 'game:undertale', name: 'Undertale' }), { kind: 'custom', id: 'undertale', appId: '14092234924580929536', name: 'Undertale' });
  assert.deepEqual(parseLaunch({ launch: 'steam:620' }), { kind: 'steam', appId: '620', name: 'Steam app 620' });
  assert.equal(parseLaunch({ launch: 'desktop' }).kind, 'desktop');
  for (const bad of ['game:', 'game:-x', 'game:a b', 'game:../x', 'game:x_y', 'steam:abc', 'calc.exe', 'game:' + 'a'.repeat(33)]) {
    assert.equal(parseLaunch({ launch: bad }), null, bad);
  }
});
