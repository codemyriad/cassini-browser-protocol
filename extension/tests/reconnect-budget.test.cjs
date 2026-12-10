// D-1401: a control host that keeps going away is not relaunched in a tight loop.
// Pure VM fixture on a virtual clock: no browser, host process, socket or wall-clock wait.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { event } = require('./support/app-control-harness.cjs');
const root = path.resolve(__dirname, '../..');
const contract = fs.existsSync(path.join(root, 'conformance/control/reconnect-budget-vectors.json')) ? root : path.join(root, 'browser-protocol');
const vectors = JSON.parse(fs.readFileSync(path.join(contract, 'conformance/control/reconnect-budget-vectors.json')));
const context = vm.createContext({ console });
vm.runInContext(fs.readFileSync(path.join(__dirname, '../app-control.js'), 'utf8').replace('export class AppControl', 'class AppControl') + '\nglobalThis.Control=AppControl;', context);
const Control = context.Control;
const plain = value => JSON.parse(JSON.stringify(value));

test('reconnect budget: constants match the shared vectors', () => {
  const { CHURN_WINDOW, CHURN_LIMIT, HEALTHY_AFTER, HOLD_BASE, HOLD_MAX } = Control;
  assert.deepEqual({ CHURN_WINDOW, CHURN_LIMIT, HEALTHY_AFTER, HOLD_BASE, HOLD_MAX }, vectors.constants);
});

for (const vector of vectors.cases) test('reconnect budget: ' + vector.name, () => {
  let state = Control.budgetFresh(), persisted;
  for (const [index, step] of vector.steps.entries()) {
    let hold;
    if ('ended' in step) [state, hold] = Control.budgetEnded(state, step.atMs, step.ended);
    else [state, hold] = Control.budgetCheck(Control.budgetLoad('stored' in step ? plain(step.stored) : persisted), step.atMs);
    persisted = plain(state);
    assert.equal(hold, step.expect, `step ${index}`);
  }
});

// A virtual clock and timer queue shared by the control link and the simulated host.
function world({ store = {}, host = 'flapping' } = {}) {
  let now = 1_000_000, id = 0;
  const timers = new Map(), connects = [], warnings = [], alarms = event();
  const later = (fn, ms) => { timers.set(++id, { fn, at: now + ms }); return id; };
  const cancel = key => timers.delete(key);
  function advance(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      timers.delete(next[0]); now = Math.max(now, next[1].at); next[1].fn();
    }
    now = end;
  }
  const runtime = { connectNative() {
    connects.push(now);
    if (host === 'missing') throw Error('Specified native messaging host not found.');
    const port = { onMessage: event(), onDisconnect: event(), postMessage() {}, disconnect() {} };
    if (host === 'flapping') {
      // Each replacement service answers once (a ping resets the ordinary 1 s retry)
      // and is asked to close 400 ms later: the 2026-12-10 loop, ~2.5 starts a second.
      later(() => port.onMessage.emit({ type: 'ping', seq: 0 }), 100);
      later(() => port.onDisconnect.emit(), 400);
    }
    return port;
  } };
  const budgetStore = { load: async () => store.value, save: async value => { store.value = plain(value); } };
  const make = () => new Control({ runtime, alarms: { onAlarm: alarms, async create() {}, async clear() {} },
    snapshot: async () => [], command: async () => ({}), capabilities: ['multi-stream-v1', 'heartbeat-v1'],
    later, cancel, now: () => now, budgetStore, warn: message => warnings.push(message) });
  return { make, advance, connects, warnings, store, alarm: () => alarms.emit({ name: 'cassini-app-control' }), get now() { return now; } };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('reconnect budget: a host that keeps going away is launched at most CHURN_LIMIT+1 times in 30 s', async () => {
  const w = world(), control = w.make(), start = w.now;
  try {
    control.start(); await settle();
    for (let t = 0; t < 30000; t += 100) { w.advance(100); w.alarm(); await settle(); }
    const within = w.connects.filter(at => at - start < 30000);
    // Without the budget each ping resets the retry to 1 s: ~21 launches in 30 s.
    assert.ok(within.length <= Control.CHURN_LIMIT + 1, `launches in 30 s: ${within.length}`);
    for (let t = 0; t < 570000; t += 1000) { w.advance(1000); w.alarm(); await settle(); }
    // Holds 30, 60, 120, 240 s: about seven launches in ten minutes instead of ~430.
    assert.ok(w.connects.length <= 8, `launches in 10 min: ${w.connects.length}`);
    const gaps = w.connects.slice(Control.CHURN_LIMIT).map((at, i) => at - w.connects[Control.CHURN_LIMIT - 1 + i]);
    assert.ok(gaps.every((gap, i) => gap >= Control.HOLD_BASE * 2 ** i), `gaps ${gaps}`);
    assert.equal(w.warnings.length, 1, 'one warning per episode, not per reconnect');
    assert.ok(!/[/\\]|https?:/.test(w.warnings[0]), 'the warning names no path or URL');
  } finally { control.close(); }
});

test('reconnect budget: a host that cannot even launch backs off the same way', async () => {
  const w = world({ host: 'missing' }), control = w.make(), start = w.now;
  try {
    control.start(); await settle();
    for (let t = 0; t < 120000; t += 500) { w.advance(500); w.alarm(); await settle(); }
    const within = w.connects.filter(at => at - start < 30000);
    assert.ok(within.length <= Control.CHURN_LIMIT + 1, `launch attempts in 30 s: ${within.length}`);
    assert.ok(w.connects.length <= 6, `launch attempts in 2 min: ${w.connects.length}`);
  } finally { control.close(); }
});

test('reconnect budget: the hold survives a worker restart and gates the minute alarm', async () => {
  const w = world();
  const first = w.make();
  first.start(); await settle();
  w.advance(3500); await settle();
  assert.equal(w.connects.length, Control.CHURN_LIMIT);
  assert.equal(w.store.value.strikes, 1, 'the tripped budget is persisted');
  first.close();
  // An evicted worker loses its timers; the next one reads the persisted hold.
  const second = w.make();
  try {
    second.start(); await settle();
    assert.equal(w.connects.length, Control.CHURN_LIMIT, 'a restarted worker does not connect inside the hold');
    w.alarm(); await settle();
    assert.equal(w.connects.length, Control.CHURN_LIMIT, 'neither does the minute alarm');
    w.advance(Control.HOLD_BASE); await settle();
    assert.equal(w.connects.length, Control.CHURN_LIMIT + 1, 'it connects once the hold is over');
  } finally { second.close(); }
});

test('reconnect budget: a connection that stays up clears the budget', async () => {
  const w = world({ host: 'steady' }), control = w.make();
  try {
    w.store.value = { ends: [w.now - 3000, w.now - 2000, w.now - 1000], strikes: 3, notBefore: w.now - 1 };
    control.start(); await settle();
    assert.equal(w.connects.length, 1, 'the hold is over: connect at once');
    w.advance(Control.HEALTHY_AFTER);
    control.port.onDisconnect.emit(); await settle();
    assert.deepEqual(w.store.value, { ends: [], strikes: 0, notBefore: 0 });
    w.advance(1000); await settle();
    assert.equal(w.connects.length, 2, 'an app restart after a healthy link reconnects on the ordinary 1 s retry');
    assert.equal(w.warnings.length, 0);
  } finally { control.close(); }
});
