import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { Connection, type ConnectionTimings } from '../src/connection.js';
import { DehumidifierController } from '../src/controller.js';
import { DeviceLogger } from '../src/logger.js';
import type { Model } from '../src/model.js';
import { FakeDevice } from '../src/testing/fake-device.js';
import { ELECTRIQ, ELECTRIQ_DPS, OMNIDRY, OMNIDRY_DPS } from './models.js';

const FAST: Partial<ConnectionTimings> = { setupTimeoutMs: 300, heartbeatMs: 40, silenceMs: 150, pollMs: 5_000, reconnectMinMs: 20, reconnectMaxMs: 80 };

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) {
    await fn();
  }
  cleanup = [];
});

const modeOf = (model: Model, name: string) => model.mode.modes.find((m) => m.name === name)!;
const NIGHT = modeOf(OMNIDRY, 'Night');

async function setup(options: { key?: string; model?: Model; collectMs?: number; confirmMs?: number } = {}) {
  const model = options.model ?? OMNIDRY;
  const device = new FakeDevice(model, model === OMNIDRY ? OMNIDRY_DPS : ELECTRIQ_DPS);
  const port = await device.listen();
  cleanup.push(() => device.close());
  const lines: string[] = [];
  const sink = {
    info: (m: string) => lines.push(m),
    warn: (m: string) => lines.push(`WARN ${m}`),
    error: (m: string) => lines.push(`ERROR ${m}`),
    debug: () => undefined,
  };
  const log = new DeviceLogger(sink, 'D', false);
  const connection = new Connection(
    { host: '127.0.0.1', port, deviceId: 'x', localKey: options.key ?? device.localKey, protocol: model.protocol }, log, FAST,
  );
  const controller = new DehumidifierController(model, connection, log, {
    collectMs: options.collectMs ?? 30, confirmMs: options.confirmMs ?? 80, waitForConnectionMs: 400, offlineGraceMs: 200,
    modeSettleMs: 80, powerSettleMs: 60, toggleBackMs: 100, powerPauseMs: 25,
  });
  cleanup.push(() => controller.stop());
  controller.start();
  return { device, port, controller, connection, lines };
}

async function eventually(condition: () => boolean, what: string, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await sleep(5);
  }
}

test('connects, reads the state and follows changes made on the unit', async () => {
  const { device, controller, lines } = await setup();
  assert.equal(controller.available, false);
  await eventually(() => controller.available, 'available');
  assert.equal(controller.state.humidity, 61);
  device.change({ '1': true, '2': 45 });
  await eventually(() => controller.state.power, 'power');
  assert.equal(controller.state.target, 45);
  device.change({ '6': 58 });
  await eventually(() => controller.state.humidity === 58, 'humidity');
  assert.deepEqual(lines, ['D: Connected: off, 61 % humidity, 16 °C', 'D: Changed by the unit, its buttons or its app: on, target 45 %']);
});

test('changes made together go out as one message and show at once', async () => {
  const { device, controller, lines } = await setup();
  await eventually(() => controller.available, 'available');
  controller.request({ power: true });
  controller.request({ target: 60 });
  controller.request({ target: 45 });
  assert.equal(controller.state.power, true);
  await eventually(() => device.dps['2'] === 45, 'applied');
  await eventually(() => lines.length === 2, 'logged');
  assert.deepEqual(device.controls, [{ '1': true, '2': 45 }]);
  assert.equal(lines[1], 'D: Set: on, target 45 %');
});

test('a lost command is sent again', async () => {
  const { device, controller, lines } = await setup();
  await eventually(() => controller.available, 'available');
  device.ignore = 2;
  controller.request({ power: true });
  await eventually(() => device.dps['1'] === true, 'applied');
  assert.equal(device.controls.length, 3);
  await eventually(() => lines.includes('D: Set: on'), 'logged');
});

test('a change that is not announced is found by asking', async () => {
  const { device, controller, lines } = await setup();
  await eventually(() => controller.available, 'available');
  device.silentControls = true;
  controller.request({ fan: 1 });
  await eventually(() => lines.includes('D: Set: fan high'), 'logged');
  assert.equal(device.controls.length, 1);
});

test('a refused change goes back to the real value, and the rest still applies', async () => {
  const { device, controller, lines } = await setup();
  await eventually(() => controller.available, 'available');
  device.refuse.add('4');
  controller.request({ mode: NIGHT, fan: 1 });
  assert.equal(controller.state.fan, 1);
  await eventually(() => lines.some((l) => l.startsWith('WARN')), 'warning');
  assert.equal(controller.state.fan, 0);
  assert.equal(controller.state.mode, NIGHT);
  assert.ok(lines.includes('WARN D: Could not set: fan high (the unit did not accept it)'));
  assert.ok(lines.includes('D: Set: night mode'));
});

test('a newer change replaces one still being retried', async () => {
  const { device, controller, lines } = await setup();
  await eventually(() => controller.available, 'available');
  device.ignore = 1;
  controller.request({ power: true, target: 40 });
  await eventually(() => device.controls.length === 1, 'first sent');
  controller.request({ target: 70 });
  await eventually(() => device.dps['2'] === 70 && device.dps['1'] === true, 'both applied');
  await eventually(() => lines.length === 2, 'logged');
  assert.ok(!lines.some((l) => l.includes('Could not')), lines.join('\n'));
});

test('short drops are bridged: a change made meanwhile still arrives', async () => {
  const { device, controller, lines } = await setup();
  await eventually(() => controller.available, 'available');
  device.dropClients();
  controller.request({ power: true });
  await eventually(() => device.dps['1'] === true, 'applied');
  assert.equal(controller.available, true);
  assert.ok(!lines.some((l) => l.includes('Not reachable')));
});

test('a long outage is reported once, and so is the recovery', async () => {
  const { device, port, controller, lines } = await setup();
  await eventually(() => controller.available, 'available');
  await device.close();
  await eventually(() => !controller.available, 'offline');
  controller.request({ power: true });
  await eventually(() => lines.some((l) => l.includes('Could not set: on (not reachable)')), 'given up');
  assert.equal(controller.state.power, false);
  await device.listen(port);
  await eventually(() => controller.available, 'back');
  assert.equal(lines.filter((l) => l.includes('Not reachable')).length, 1);
  assert.equal(lines.filter((l) => l.includes('Back online')).length, 1);
});

test('heartbeats alone keep a quiet connection open', async () => {
  const { device, controller } = await setup();
  await eventually(() => controller.available, 'available');
  await sleep(500);
  assert.equal(device.connections, 1);
});

test('a frozen unit is noticed and reconnected', async () => {
  const { device, controller } = await setup();
  await eventually(() => controller.available, 'available');
  device.frozen = true;
  await eventually(() => device.connections > 1, 'reconnect');
  device.frozen = false;
  device.change({ '6': 40 });
  await eventually(() => controller.state.humidity === 40, 'recovered');
});

test('a wrong key is reported once and never shown as a working unit', async () => {
  const { controller, device, lines } = await setup({ key: 'ffffffffffffffff' });
  await eventually(() => device.connections >= 6, 'retried', 3_000);
  assert.equal(controller.available, false);
  assert.equal(lines.filter((l) => l.startsWith('ERROR') && l.includes('the local key is wrong')).length, 1);
});

test('tank full and filter are logged when they change, not repeatedly', async () => {
  const { device, controller, lines } = await setup();
  await eventually(() => controller.available, 'available');
  device.change({ '19': 1 });
  await eventually(() => controller.state.tankFull === true, 'full');
  device.change({ '6': 62 });
  device.change({ '19': 0 });
  await eventually(() => !controller.state.tankFull, 'empty');
  assert.deepEqual(lines.slice(1), ['WARN D: The water tank is full or missing', 'D: The water tank is back in place']);
});

test('in laundry mode a new target is turned down at once, unless the mode changes too', async () => {
  const { device, controller, lines } = await setup();
  await eventually(() => controller.available, 'available');
  device.change({ '5': 'Continuities' });
  await eventually(() => controller.state.mode.name === 'Laundry', 'laundry');
  controller.request({ target: 40 });
  await eventually(() => lines.some((l) => l.includes('cannot be changed in laundry mode')), 'explained');
  assert.equal(controller.state.target, 50);
  assert.equal(device.controls.length, 0);
  controller.request({ target: 40, mode: modeOf(OMNIDRY, 'Auto') });
  await eventually(() => device.dps['2'] === 40 && device.dps['5'] === 'Auto', 'applied');
});

test('protocol 3.3: reads, controls and follows an ElectriQ', async () => {
  const { device, controller, lines } = await setup({ model: ELECTRIQ });
  await eventually(() => controller.available, 'available');
  assert.equal(lines[0], 'D: Connected: off, 47 % humidity, 15 °C');
  assert.equal(controller.state.fan, 1);
  controller.request({ power: true, target: 45, fan: 2, swing: false, options: { '15': false } });
  assert.equal(controller.state.target, 45);
  await eventually(() => lines.length === 3, 'logged');
  assert.deepEqual(device.controls, [{ '1': true, '5': 'Dehumidity' }, { '2': 45, '4': 'High', '10': false, '15': false }]);
  assert.deepEqual(lines.slice(1), ['D: Set: on, dehumidify mode', 'D: Set: target 45 %, fan high, swing off, uv light off']);
  device.change({ '6': 50 });
  await eventually(() => controller.state.humidity === 50, 'humidity');
  await sleep(200);
  assert.equal(device.connections, 1);
});

test('ElectriQ: settings changed while it is off are kept and sent when it comes on', async () => {
  const { device, controller, lines } = await setup({ model: ELECTRIQ });
  await eventually(() => controller.available, 'available');
  controller.request({ target: 45 });
  await eventually(() => lines.includes('D: Saved until the unit is switched on: target 45 %'), 'saved');
  assert.equal(controller.state.target, 45);
  assert.equal(device.controls.length, 0);
  device.change({ '1': true });
  await eventually(() => device.dps['2'] === 45, 'sent');
  await eventually(() => lines.includes('D: Set: target 45 %'), 'confirmed');
  controller.request({ power: false });
  await eventually(() => device.dps['1'] === false, 'off');
  controller.request({ fan: 0 });
  await eventually(() => lines.some((l) => l.includes('fan low')), 'saved again');
  controller.request({ power: true });
  await eventually(() => device.dps['4'] === 'Low', 'sent after power on');
  assert.ok(!lines.some((l) => l.startsWith('WARN')), lines.join('\n'));
});

test('ElectriQ: switching on never resumes the heater', async () => {
  const { device, controller } = await setup({ model: ELECTRIQ });
  device.dps['5'] = 'Heater';
  await eventually(() => controller.available && controller.state.mode.name === 'Heater', 'heater mode seen');
  controller.request({ power: true });
  await eventually(() => device.dps['1'] === true, 'on');
  assert.deepEqual(device.controls, [{ '1': true, '5': 'Dehumidity' }]);
  assert.equal(device.dps['5'], 'Dehumidity');
});

test('protocol 3.3: a wrong key is reported', async () => {
  const { controller, lines } = await setup({ model: ELECTRIQ, key: 'ffffffffffffffff' });
  await eventually(() => lines.some((l) => l.startsWith('ERROR')), 'reported', 3_000);
  assert.equal(controller.available, false);
});

test('a setting that was confirmed is not sent again after someone changes it on the unit', async () => {
  const { device, controller } = await setup();
  await eventually(() => controller.available, 'available');
  device.refuse.add('4');
  controller.request({ power: true, fan: 1 });
  await eventually(() => device.dps['1'] === true, 'on');
  device.change({ '1': false });
  await eventually(() => device.controls.length === 3, 'fan retried');
  await sleep(200);
  assert.equal(device.dps['1'], false);
  assert.deepEqual(device.controls.slice(1), [{ '4': 'high' }, { '4': 'high' }]);
  assert.equal(controller.state.power, false);
});

test('off goes out at once, even while something else is being retried', async () => {
  const { device, controller } = await setup();
  await eventually(() => controller.available, 'available');
  device.change({ '1': true });
  device.refuse.add('4');
  controller.request({ fan: 1 });
  await eventually(() => device.controls.length === 1, 'fan sent');
  const start = Date.now();
  controller.request({ power: false });
  await eventually(() => device.dps['1'] === false, 'off');
  assert.ok(Date.now() - start < 75, 'before the first retry was due');
  assert.deepEqual(device.controls[1], { '1': false });
});

test('mode and target together: the target survives the reset that comes with the mode', async () => {
  const { device, controller, lines } = await setup();
  await eventually(() => controller.available, 'available');
  device.modeResets = { Sleep: { '2': 60, '4': 'low' } };
  controller.request({ power: true, mode: NIGHT, target: 45 });
  await eventually(() => lines.includes('D: Set: target 45 %'), 'set');
  await sleep(100);
  assert.equal(device.dps['2'], 45);
  assert.equal(controller.state.target, 45);
  assert.deepEqual(device.controls, [{ '1': true, '5': 'Sleep' }, { '2': 45 }]);
});

test('mode and a target that this mode refuses: turned down without retries', async () => {
  const { device, controller, lines } = await setup();
  await eventually(() => controller.available, 'available');
  controller.request({ mode: modeOf(OMNIDRY, 'Laundry'), target: 45 });
  await eventually(() => lines.includes('D: Set: laundry mode'), 'mode set');
  await sleep(150);
  assert.deepEqual(device.controls, [{ '5': 'Continuities' }]);
});

test('ElectriQ: a saved mode goes along with "on", before the target', async () => {
  const { device, controller } = await setup({ model: ELECTRIQ });
  device.dps['5'] = 'Auto';
  await eventually(() => controller.available, 'available');
  controller.request({ mode: modeOf(ELECTRIQ, 'Dehumidify') });
  await sleep(60);
  controller.request({ power: true, target: 45 });
  await eventually(() => device.dps['2'] === 45, 'target set');
  assert.deepEqual(device.controls, [{ '1': true, '5': 'Dehumidity' }, { '2': 45 }]);
});

test('ElectriQ: "off" together with a setting switches off and saves the setting', async () => {
  const { device, controller, lines } = await setup({ model: ELECTRIQ });
  await eventually(() => controller.available, 'available');
  device.change({ '1': true });
  controller.request({ power: false, target: 45 });
  await eventually(() => device.dps['1'] === false, 'off');
  await sleep(150);
  assert.deepEqual(device.controls, [{ '1': false }]);
  assert.equal(controller.state.target, 45);
  assert.ok(!lines.some((l) => l.startsWith('WARN')), lines.join('\n'));
});

test('a push before the first full report does not make the unit available', async () => {
  const { device, controller, lines } = await setup();
  device.push({ '6': 58 });
  await eventually(() => controller.available, 'available');
  assert.equal(lines[0], 'D: Connected: off, 61 % humidity, 16 °C');
});

test('odd values from the unit are ignored', async () => {
  const { device, controller } = await setup();
  await eventually(() => controller.available, 'available');
  device.push({ '4': { toString: 1 }, '6': 300, '7': 'warm', '19': null } as never);
  await eventually(() => controller.state.humidity === 100, 'clamped');
  assert.equal(controller.state.temperature, undefined);
  assert.equal(device.connections, 1);
});

test('a unit that hangs up right after each session is retried ever more slowly', async () => {
  const { device } = await setup();
  await eventually(() => device.connections === 1, 'connected');
  device.hangUp = true;
  device.dropClients();
  await sleep(600);
  assert.ok(device.connections < 12, `${device.connections} connections`);
});

test('ElectriQ: the heater does not start either when its mode was selected during a connection drop', async () => {
  for (const seenOn of [false, true]) {
    const { device, port, controller } = await setup({ model: ELECTRIQ });
    device.dps['1'] = seenOn;
    await eventually(() => controller.available, 'available');
    await device.close();
    Object.assign(device.dps, { '1': false, '5': 'Heater' });
    controller.request({ power: true });
    await device.listen(port);
    await eventually(() => device.dps['1'] === true, 'on');
    assert.equal(device.dps['5'], 'Dehumidity', `last seen ${seenOn ? 'on' : 'off'}`);
  }
});

test('a target set shortly after a mode change is not lost, whoever changed the mode', async () => {
  const RESETS = { Sleep: { '2': 60, '4': 'low' } };
  const scenarios: ((t: Awaited<ReturnType<typeof setup>>) => Promise<void>)[] = [
    async ({ controller, device }) => {
      controller.request({ mode: NIGHT });
      await eventually(() => device.dps['5'] === 'Sleep', 'night');
      controller.request({ target: 45 });
    },
    async ({ controller, device }) => {
      controller.request({ mode: NIGHT, target: 45 });
      await eventually(() => device.dps['5'] === 'Sleep', 'night');
      controller.request({ locked: true });
    },
    async ({ controller, device }) => {
      device.change({ '5': 'Sleep' });
      setTimeout(() => device.change(RESETS.Sleep), 60);
      await eventually(() => controller.state.mode === NIGHT, 'seen');
      controller.request({ target: 45 });
    },
  ];
  for (const [index, scenario] of scenarios.entries()) {
    const t = await setup();
    t.device.modeResets = RESETS;
    t.device.modeResetDelayMs = 60;
    await eventually(() => t.controller.available, 'available');
    await scenario(t);
    await eventually(() => t.lines.some((l) => l.includes('target 45 %') && l.includes('Set')), 'set');
    await sleep(120);
    assert.equal(t.device.dps['2'], 45, `scenario ${index + 1}`);
  }
});

test('a confirmation that arrives while a new request comes in still counts', async () => {
  const { device, controller } = await setup({ collectMs: 200 });
  await eventually(() => controller.available, 'available');
  device.silentControls = true;
  controller.request({ power: true });
  await eventually(() => device.controls.length === 1, 'on sent');
  controller.request({ fan: 1 });
  device.push({ '1': true });
  await eventually(() => controller.state.power, 'confirmed');
  device.silentControls = false;
  device.change({ '1': false });
  await eventually(() => device.dps['4'] === 'high', 'fan set');
  await sleep(100);
  assert.equal(device.dps['1'], false);
  assert.ok(device.controls.slice(1).every((c) => !('1' in c)), JSON.stringify(device.controls));
});

test('off is not held back by a stream of other requests', async () => {
  const { device, controller } = await setup();
  await eventually(() => controller.available, 'available');
  device.change({ '1': true });
  await eventually(() => controller.state.power, 'on');
  let target = 30;
  const stream = setInterval(() => controller.request({ target: target = target === 80 ? 30 : target + 5 }), 15);
  cleanup.push(() => clearInterval(stream));
  await sleep(50);
  const start = Date.now();
  controller.request({ power: false });
  await eventually(() => device.dps['1'] === false, 'off');
  assert.ok(Date.now() - start < 60);
});

test('a unit that hangs up on every command: given up, with the right reason', async () => {
  const { device, controller, lines } = await setup();
  await eventually(() => controller.available, 'available');
  device.hangUpOnControl = true;
  controller.request({ power: true });
  await eventually(() => lines.some((l) => l.includes('Could not set: on (connection lost)')), 'given up', 3_000);
  assert.equal(controller.state.power, false);
});

test('a unit that never reports everything needed is reported as not reachable', async () => {
  const { device, controller, lines } = await setup();
  device.dps = { '1': true };
  await eventually(() => lines.some((l) => l.includes('Not reachable')), 'reported');
  assert.equal(controller.available, false);
});

test('ElectriQ: off and on again before the unit reports back does not resume the heater', async () => {
  for (const gap of [20, 60, 100, 160]) {
    const { device, controller } = await setup({ model: ELECTRIQ, confirmMs: 300 });
    Object.assign(device.dps, { '1': true, '5': 'Heater' });
    await eventually(() => controller.available, 'available');
    device.delayMs = 120;
    controller.request({ power: false });
    await sleep(gap);
    controller.request({ power: true });
    await sleep(900);
    assert.deepEqual([device.dps['1'], device.dps['5']], [true, 'Dehumidity'], `gap ${gap}`);
  }
});

test('ElectriQ: a retry of "on" does not resume a heater that was switched off by hand in between', async () => {
  const { device, controller } = await setup({ model: ELECTRIQ });
  Object.assign(device.dps, { '1': true, '5': 'Heater' });
  await eventually(() => controller.available, 'available');
  device.ignore = 1;
  controller.request({ power: true });
  await eventually(() => device.controls.length === 1, 'first sent');
  device.change({ '1': false });
  await sleep(700);
  assert.ok(device.dps['1'] === false || device.dps['5'] === 'Dehumidity', JSON.stringify(device.dps));
});

test('ElectriQ: switched off again if it stays in heater mode against the request', async () => {
  const { device, controller, lines } = await setup({ model: ELECTRIQ });
  device.dps['5'] = 'Heater';
  device.refuse.add('5');
  await eventually(() => controller.available, 'available');
  controller.request({ power: true });
  await eventually(() => device.dps['1'] === true, 'on');
  await eventually(() => device.dps['1'] === false, 'off again', 3_000);
  assert.ok(lines.some((l) => l.includes('Switching off again')));
  await sleep(200);
  assert.equal(device.dps['1'], false);
});

test('a heater that someone started by hand is left alone', async () => {
  const { device, controller } = await setup({ model: ELECTRIQ });
  await eventually(() => controller.available, 'available');
  device.change({ '1': true, '5': 'Heater' });
  await eventually(() => controller.state.mode.name === 'Heater', 'seen');
  controller.request({ swing: false });
  await eventually(() => device.dps['10'] === false, 'swing');
  await sleep(300);
  assert.deepEqual([device.dps['1'], device.dps['5']], [true, 'Heater']);
});

test('the echo of an earlier request does not confirm a newer one', async () => {
  const { device, controller } = await setup({ confirmMs: 300 });
  await eventually(() => controller.available, 'available');
  device.change({ '1': true });
  device.modeResets = { Sleep: { '2': 60, '4': 'low' } };
  device.modeResetDelayMs = 20;
  await sleep(50);
  device.delayMs = 100;
  controller.request({ target: 45 });
  await eventually(() => device.controls.length === 1, 'first sent');
  await sleep(20);
  controller.request({ mode: NIGHT, target: 45 });
  await sleep(1_000);
  assert.deepEqual([device.dps['5'], device.dps['2']], ['Sleep', 45]);
});

test('a retry is turned down once the unit is in a mode that refuses it', async () => {
  const { device, controller, lines } = await setup();
  await eventually(() => controller.available, 'available');
  device.ignore = 1;
  controller.request({ target: 45 });
  await eventually(() => device.controls.length === 1, 'sent');
  device.change({ '5': 'Continuities' });
  await eventually(() => lines.some((l) => l.includes('cannot be changed in laundry mode')), 'turned down');
  assert.equal(device.controls.length, 1);
});

test('ElectriQ: a lost connection does not trigger the switch-off meant for a refused mode', async () => {
  const { device, port, controller, lines } = await setup({ model: ELECTRIQ });
  await eventually(() => controller.available, 'available');
  controller.request({ power: true });
  await eventually(() => lines.some((l) => l.includes('Set: on')), 'on');
  device.change({ '5': 'Heater' });
  await eventually(() => controller.state.mode.name === 'Heater', 'heater started by hand');
  await device.close();
  controller.request({ mode: modeOf(ELECTRIQ, 'Auto') });
  await eventually(() => lines.some((l) => l.includes('not reachable)')), 'given up');
  await device.listen(port);
  await eventually(() => controller.available && device.connections > 1, 'back');
  await sleep(200);
  assert.ok(!lines.some((l) => l.includes('Switching off again')));
  assert.equal(controller.state.power, true);
  assert.deepEqual([device.dps['1'], device.dps['5']], [true, 'Heater']);
});

test('ElectriQ: a setting saved after failed attempts gets all its attempts again', async () => {
  const { device, controller, lines } = await setup({ model: ELECTRIQ });
  device.dps['1'] = true;
  await eventually(() => controller.available, 'available');
  device.ignore = 4;
  controller.request({ fan: 2 });
  await eventually(() => device.controls.length === 2, 'tried twice');
  device.change({ '1': false });
  await eventually(() => lines.some((l) => l.includes('Saved until')), 'saved');
  device.change({ '1': true });
  await eventually(() => device.dps['4'] === 'High', 'set');
});

test('"on" to a unit that is on, and "off" to one that is off, send nothing', async () => {
  for (const model of [ELECTRIQ, OMNIDRY]) {
    const { device, controller, lines } = await setup({ model });
    await eventually(() => controller.available, 'available');
    for (const power of [false, true]) {
      device.change({ '1': power });
      await eventually(() => controller.state.power === power, 'seen');
      for (let i = 0; i < 3; i++) {
        controller.request({ power });
        await sleep(100);
      }
      assert.deepEqual([device.dps['1'], controller.state.power], [power, power]);
    }
    assert.deepEqual(device.controls, []);
    assert.ok(!lines.some((l) => l.includes('WARN') || l.includes('Set:')), lines.join('\n'));
  }
});

test('ElectriQ: "on" with settings to a unit that is on sends only the settings', async () => {
  const { device, controller } = await setup({ model: ELECTRIQ });
  device.dps['1'] = true;
  await eventually(() => controller.available, 'available');
  controller.request({ power: true, target: 45, mode: modeOf(ELECTRIQ, 'Dehumidify') });
  await eventually(() => device.dps['2'] === 45, 'target');
  await sleep(150);
  assert.equal(device.dps['1'], true);
  assert.ok(device.controls.every((c) => !('1' in c)), JSON.stringify(device.controls));
});

test('ElectriQ: "on" while the heater runs selects drying, without switching off', async () => {
  const { device, controller } = await setup({ model: ELECTRIQ });
  Object.assign(device.dps, { '1': true, '5': 'Heater' });
  await eventually(() => controller.available, 'available');
  controller.request({ power: true });
  await eventually(() => device.dps['5'] === 'Dehumidity', 'drying');
  await sleep(150);
  assert.equal(device.dps['1'], true);
  assert.deepEqual(device.controls, [{ '5': 'Dehumidity' }]);
});

test('ElectriQ: on and off in quick succession, with a slow unit, ends as asked', async () => {
  for (const [first, delayMs] of [[true, 0], [true, 60], [true, 150], [false, 60], [false, 150]] as const) {
    for (const gap of [5, 40, 90, 200]) {
      const { device, controller } = await setup({ model: ELECTRIQ, confirmMs: 250 });
      device.dps['1'] = !first;
      await eventually(() => controller.available, 'available');
      device.delayMs = delayMs;
      controller.request({ power: first });
      await sleep(gap);
      controller.request({ power: !first });
      await sleep(1_100);
      assert.equal(device.dps['1'], !first, `first ${first}, delay ${delayMs}, gap ${gap}: ${JSON.stringify(device.controls)}`);
    }
  }
});

test('ElectriQ: a confirmation that never arrives does not cause a second "on" or "off"', async () => {
  const { device, controller } = await setup({ model: ELECTRIQ });
  await eventually(() => controller.available, 'available');
  device.silentControls = true;
  for (const power of [true, false, true]) {
    controller.request({ power });
    await sleep(400);
    assert.equal(device.dps['1'], power);
  }
  assert.equal(device.controls.filter((c) => '1' in c).length, 3);
});

test('ElectriQ: "off" that crosses with the power button does not leave it running, and a later "on" by hand is respected', async () => {
  const { device, controller } = await setup({ model: ELECTRIQ });
  Object.assign(device.dps, { '1': true, '5': 'Heater' });
  await eventually(() => controller.available, 'available');
  device.dps['1'] = false; // Pressed, but the plugin has not heard of it yet.
  controller.request({ power: false });
  await eventually(() => device.controls.length === 2, 'switched off again');
  await sleep(200);
  assert.equal(device.dps['1'], false);
  device.change({ '1': true });
  await sleep(200);
  assert.equal(device.dps['1'], true);
});

test('ElectriQ: no way of saying "off" starts the heater', async () => {
  const cases: Record<string, (c: DehumidifierController, d: FakeDevice) => Promise<void> | void> = {
    'on and off within the collect time': (c) => {
      c.request({ power: true });
      c.request({ power: false });
    },
    'off twice before the answer': async (c, d) => {
      d.change({ '1': true });
      await sleep(30);
      d.delayMs = 60;
      c.request({ power: false });
      await sleep(45);
      c.request({ power: false });
    },
    'an answer slower than all waits': async (c, d) => {
      d.change({ '1': true });
      await sleep(30);
      d.delayMs = 110;
      c.request({ power: false });
    },
  };
  for (const [name, run] of Object.entries(cases)) {
    const { device, controller } = await setup({ model: ELECTRIQ, confirmMs: 40 });
    device.dps['5'] = 'Heater';
    await eventually(() => controller.available, 'available');
    await run(controller, device);
    await sleep(900);
    assert.equal(device.dps['1'], false, `${name}: ${JSON.stringify(device.controls)}`);
    assert.ok(device.controls.filter((c) => '1' in c).length <= 1, `${name}: ${JSON.stringify(device.controls)}`);
  }
});

test('ElectriQ: "on" twice before the answer does not switch it off', async () => {
  const { device, controller } = await setup({ model: ELECTRIQ });
  await eventually(() => controller.available, 'available');
  device.delayMs = 60;
  controller.request({ power: true });
  await sleep(45);
  controller.request({ power: true });
  await sleep(700);
  assert.equal(device.dps['1'], true);
  assert.equal(device.controls.filter((c) => '1' in c).length, 1);
});

test('ElectriQ: heater mode that is refused while the connection drops is still switched off', async () => {
  for (const outage of ['three drops', 'long outage']) {
    const { device, port, controller, lines } = await setup({ model: ELECTRIQ });
    device.dps['5'] = 'Heater';
    device.refuse.add('5');
    await eventually(() => controller.available, 'available');
    controller.request({ power: true });
    await eventually(() => device.dps['1'] === true && controller.state.power, 'on');
    if (outage === 'long outage') {
      await device.close();
      await sleep(600);
      await device.listen(port);
    } else {
      for (let i = 0; i < 3; i++) {
        device.dropClients();
        await sleep(60);
      }
    }
    await eventually(() => device.dps['1'] === false, `${outage}: off`, 3_000);
    await sleep(200);
    assert.equal(device.dps['1'], false, outage);
    assert.equal(lines.filter((l) => l.includes('Switching off again')).length, 1, lines.join('\n'));
  }
});

test('ElectriQ: the mode added to "on" is not kept when "off" replaces it', async () => {
  const { device, controller, lines } = await setup({ model: ELECTRIQ });
  await eventually(() => controller.available, 'available');
  device.delayMs = 60;
  controller.request({ power: true });
  await sleep(45);
  controller.request({ power: false });
  await sleep(500);
  assert.equal(device.dps['1'], false);
  assert.ok(!lines.some((l) => l.includes('Saved until')), lines.join('\n'));
  device.change({ '1': true, '5': 'Heater' });
  await sleep(300);
  assert.deepEqual([device.dps['1'], device.dps['5']], [true, 'Heater']);
});

test('ElectriQ: "off" requested twice while someone presses the button does not leave the heater on', async () => {
  const { device, controller } = await setup({ model: ELECTRIQ });
  Object.assign(device.dps, { '1': true, '5': 'Heater' });
  await eventually(() => controller.available, 'available');
  device.delayMs = 50;
  device.dps['1'] = false; // Pressed, but the plugin has not heard of it yet.
  controller.request({ power: false });
  await sleep(20);
  controller.request({ power: false });
  await sleep(900);
  assert.equal(device.dps['1'], false, JSON.stringify(device.controls));
});

test('ElectriQ: "on" requested twice, and heater mode that is refused: still switched off', async () => {
  const { device, controller } = await setup({ model: ELECTRIQ });
  device.dps['5'] = 'Heater';
  device.refuse.add('5');
  await eventually(() => controller.available, 'available');
  device.delayMs = 50;
  controller.request({ power: true });
  await eventually(() => device.controls.length === 1, 'sent');
  await sleep(15);
  controller.request({ power: true });
  await eventually(() => device.dps['1'] === false, 'off', 4_000);
  await sleep(300);
  assert.equal(device.dps['1'], false);
});

test('ElectriQ: requests that arrive during the check of the power are taken into account', async () => {
  for (let gap = 0; gap < 15; gap++) {
    const { device, controller } = await setup({ model: ELECTRIQ });
    device.dps['5'] = 'Heater';
    await eventually(() => controller.available, 'available');
    controller.request({ power: false });
    await sleep(3);
    controller.request({ power: true });
    for (let i = 0; i < gap; i++) {
      await null;
    }
    controller.request({ power: false });
    await sleep(150);
    assert.equal(device.dps['1'], false, `gap ${gap}`);
    assert.ok(device.controls.every((c, i) => c['1'] === (i % 2 === 0)), `gap ${gap}: ${JSON.stringify(device.controls)}`);
  }
});

test('ElectriQ: an old report after "off" does not start it', async () => {
  const { device, controller } = await setup({ model: ELECTRIQ });
  Object.assign(device.dps, { '1': true, '5': 'Heater' });
  await eventually(() => controller.available, 'available');
  controller.request({ power: false });
  await eventually(() => !controller.state.power && device.dps['1'] === false, 'off');
  await sleep(20);
  device.push({ ...device.dps, '1': true });
  await sleep(400);
  assert.equal(device.dps['1'], false);
  assert.equal(device.controls.length, 1);
});

test('a first answer that is lost after reconnecting does not lose an "off"', async () => {
  const { device, controller } = await setup();
  device.dps['1'] = true;
  await eventually(() => controller.available, 'available');
  device.ignoreQueries = 1;
  device.dropClients();
  await sleep(10);
  controller.request({ power: false });
  await eventually(() => device.dps['1'] === false, 'off');
});

test('a request tells what came of it', async () => {
  const { device, controller } = await setup();
  await eventually(() => controller.available, 'available');
  assert.equal(await controller.request({ power: true }), 'done');
  assert.equal(await controller.request({ power: true }), 'done', 'already on');
  assert.equal(await controller.request({}), 'done', 'nothing to do');
  const replaced = controller.request({ target: 40 });
  assert.equal(await controller.request({ target: 50 }), 'done');
  assert.equal(await replaced, 'done', 'replaced by a newer one');
  device.refuse.add('4');
  assert.equal(await controller.request({ fan: 1, target: 55 }), 'failed', 'not confirmed');
  assert.equal(await controller.request({ mode: modeOf(OMNIDRY, 'Laundry') }), 'done');
  assert.equal(await controller.request({ target: 45 }), 'refused', 'not possible in this mode');
  await device.close();
  assert.equal(await controller.request({ power: false }), 'failed', 'not reachable');
  const open = controller.request({ power: false });
  controller.stop();
  assert.equal(await open, 'failed', 'stopped');
});

test('a command that could not be sent is not sent later', async () => {
  const { device, port, controller } = await setup();
  await eventually(() => controller.available, 'available');
  await device.close();
  assert.equal(await controller.request({ power: true }), 'failed');
  await device.listen(port);
  await eventually(() => controller.available && device.connections > 1, 'back');
  await sleep(200);
  assert.deepEqual(device.controls, []);
});

test('ElectriQ: a setting for a unit that is off counts as done once it is kept', async () => {
  const { controller } = await setup({ model: ELECTRIQ });
  await eventually(() => controller.available, 'available');
  assert.equal(await controller.request({ target: 45 }), 'done');
  assert.equal(await controller.request({ power: true }), 'done');
});

test('ElectriQ: "off" straight after "on" waits until the unit listens', async () => {
  const { device, controller } = await setup({ model: ELECTRIQ });
  await eventually(() => controller.available, 'available');
  device.powerDeafMs = 15;
  void controller.request({ power: true });
  await eventually(() => device.controls.length === 1, 'sent');
  assert.equal(await controller.request({ power: false }), 'done');
  assert.equal(device.dps['1'], false);
  assert.equal(device.controls.length, 2);
});

test('readings that the unit does not report are unknown, not zero', async () => {
  const { device, controller, lines } = await setup();
  for (const dp of [OMNIDRY.temperature!, OMNIDRY.fault!.dp]) {
    delete device.dps[dp];
  }
  await eventually(() => controller.available, 'available');
  const { temperature, tankFull, cleanFilter, humidity } = controller.state;
  assert.deepEqual([temperature, tankFull, cleanFilter], [undefined, undefined, undefined]);
  assert.equal(typeof humidity, 'number');
  assert.ok(!lines[0].includes('°C') && !lines[0].includes('undefined'), lines[0]);
});

test('the connection is reset when a command is given up without an answer, so that it cannot arrive later', async () => {
  for (const model of [ELECTRIQ, OMNIDRY]) {
    const { device, controller, connection } = await setup({ model, confirmMs: 40 });
    await eventually(() => controller.available, 'available');
    const [reason] = [new Promise<string>((resolve) => connection.once('closed', resolve))];
    device.silentControls = true;
    device.ignore = 9;
    device.ignoreQueries = 99;
    assert.equal(await controller.request({ power: true }), 'failed');
    assert.match(await reason, /does not answer|did not accept/);
    device.ignoreQueries = 0;
    device.silentControls = false;
    const sent = device.controls.length;
    await eventually(() => controller.available && device.connections > 1, 'back');
    await sleep(150);
    assert.equal(device.controls.length, sent);
    assert.equal(controller.state.power, false);
  }
});

test('a dropped connection is really reset', async () => {
  const { device, controller, connection } = await setup();
  await eventually(() => controller.available, 'available');
  const ended = device.nextDisconnect();
  connection.reset('test');
  assert.equal(await ended, 'ECONNRESET');
  await eventually(() => device.connections > 1 && controller.available, 'back');
});

test('a request does not wait for the next attempt to connect', async () => {
  const { device, port, controller, connection } = await setup();
  await eventually(() => controller.available, 'available');
  Object.assign((connection as unknown as { timings: ConnectionTimings }).timings, { reconnectMinMs: 5_000, reconnectMaxMs: 5_000 });
  device.dropClients();
  await eventually(() => !connection.isReady, 'dropped');
  assert.ok(port);
  assert.equal(await controller.request({ power: true }), 'done');
});
