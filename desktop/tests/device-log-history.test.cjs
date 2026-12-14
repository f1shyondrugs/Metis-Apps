const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDeviceLogHistory } = require('../src/main/device-log-history.cjs');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

test('only the main frame receives the fixed, parameterless native history action', async () => {
  const script = readFileSync(require.resolve('../src/main/web-app-preload.cjs'), 'utf8');
  let bridge;
  const calls = [];
  const mocks = {
    contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'metisApp'); bridge = value; } },
    ipcRenderer: { async invoke(...args) { calls.push(args); return []; } },
  };
  runInNewContext(script, { require: () => mocks, process: { isMainFrame: false } });
  assert.equal(bridge, undefined);
  runInNewContext(script, { require: () => mocks, process: { isMainFrame: true } });
  await bridge.deviceLogs('https://unrelated.example.invalid', '/unexpected/path');
  assert.deepEqual(calls, [['desktop:device-logs']]);
});

test('local device history keeps fixed, deduplicated recent events isolated per server pairing', () => {
  const first = createDeviceLogHistory();
  const second = createDeviceLogHistory();
  first.record('connecting', 100);
  first.record('connecting', 101);
  first.record('online', 102);
  first.record('private raw message', 103);
  second.record('error', 104);
  assert.deepEqual(first.snapshot(104), [
    { ts: 102, event: 'online', level: 'info' },
    { ts: 100, event: 'connecting', level: 'info' },
  ]);
  assert.deepEqual(second.snapshot(105), [{ ts: 104, event: 'error', level: 'error' }]);
  for (let i = 0; i < 80; i++) first.record(i % 2 ? 'offline' : 'online', 110 + i);
  assert.equal(first.snapshot(200).length, 50);
  assert.deepEqual(first.snapshot(800000000), []);
});