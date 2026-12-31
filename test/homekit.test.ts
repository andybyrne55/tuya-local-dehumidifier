/** The platform and its accessories against Homebridge's real API and HAP-NodeJS. */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import type { PlatformAccessory } from 'homebridge';

import { createPlugin } from '../src/index.js';
import { FakeDevice } from '../src/testing/fake-device.js';
import { launch as start, type Launched } from '../src/testing/launch.js';
import { SAMPLE_CONFIG as UNIT } from '../src/testing/schema.js';
import { ELECTRIQ, OMNIDRY, OMNIDRY_DPS } from './models.js';

const plugin = createPlugin({ module: import.meta.url, platformName: 'Test', models: { omnidry: OMNIDRY, electriq: ELECTRIQ } });
const { api } = await start(plugin, undefined);
const { Service: S, Characteristic: C } = api.hap;
const ELECTRIQ_UNIT = { ...UNIT, model: 'electriq' };

let running: Launched[] = [];
afterEach(() => {
  running.forEach((launched) => launched.stop());
  running = [];
});

async function launch(devices: unknown, cached?: PlatformAccessory[]): Promise<Launched> {
  const launched = await start(plugin, devices, cached);
  running.push(launched);
  return launched;
}

const main = (accessory: PlatformAccessory) => accessory.getService(S.HumidifierDehumidifier)!;
const names = (accessory: PlatformAccessory) => running[0].names(accessory);
const has = (accessory: PlatformAccessory, type: { UUID: string }) => main(accessory).characteristics.some((c) => c.UUID === type.UUID);

async function fails(action: Promise<unknown>): Promise<void> {
  await assert.rejects(action.then(() => undefined), (status) => status === -70402);
}

test('no configuration: nothing happens', async () => {
  for (const devices of [undefined, [], 'nonsense']) {
    const { accessories, lines } = await launch(devices);
    assert.equal(accessories.length, 0);
    assert.equal(lines.length, 1);
  }
});

test('each model gets its own services and characteristics', async () => {
  const { accessories: [omnidry, electriq] } = await launch([UNIT, { ...ELECTRIQ_UNIT, deviceId: 'device-b', uvLightSwitch: true }]);
  assert.deepEqual(names(omnidry), ['Bedroom', 'Laundry', 'Night', 'Humidity', 'Temperature', 'Tank Full', 'Filter']);
  assert.ok(has(omnidry, C.LockPhysicalControls) && !has(omnidry, C.SwingMode));
  assert.deepEqual(names(electriq), ['Bedroom', 'Auto', 'Fan Only', 'UV Light', 'Humidity', 'Temperature']);
  assert.ok(!has(electriq, C.LockPhysicalControls) && has(electriq, C.SwingMode));
  assert.deepEqual(main(omnidry).getCharacteristic(C.CurrentHumidifierDehumidifierState).props.validValues, [0, 1, 3]);
});

test('changing settings and model leaves nothing behind', async () => {
  const first = await launch([UNIT]);
  const sparse = await launch([{ ...UNIT, laundrySwitch: false, nightSwitch: false, humiditySensor: false, tankAlert: 'none' }], first.accessories);
  assert.deepEqual(names(sparse.accessories[0]), ['Bedroom', 'Temperature', 'Filter']);
  const corrected = await launch([ELECTRIQ_UNIT], sparse.accessories);
  assert.deepEqual(names(corrected.accessories[0]), ['Bedroom', 'Temperature', 'Auto', 'Fan Only', 'Humidity']);
  assert.ok(!has(corrected.accessories[0], C.LockPhysicalControls));
});

test('renaming in the settings is followed, but names chosen in the Home app are kept', async () => {
  const first = await launch([UNIT]);
  await first.accessories[0].getServiceById(S.Switch, 'nightSwitch')!.getCharacteristic(C.ConfiguredName).handleSetRequest('Quiet');
  first.stop();
  const { accessories: [accessory] } = await launch([{ ...UNIT, name: 'Attic' }], first.accessories);
  assert.deepEqual(names(accessory).slice(0, 3), ['Attic', 'Laundry', 'Quiet']);
  assert.equal(accessory.displayName, 'Attic');
  assert.equal(accessory.getService(S.AccessoryInformation)!.getCharacteristic(C.Name).value, 'Attic');
});

test('generic names written by the Home app are replaced, also when that happened before a restart', async () => {
  const { accessories, lines } = await launch([UNIT]);
  const wanted = names(accessories[0]);
  const generic = ['Humidifier-Dehumidifier', 'Switch', 'Switch 2', 'Humidity Sensor', 'Temperature Sensor', 'Leak Sensor', 'Filter'];
  const write = () => Promise.all(accessories[0].services.filter((s) => s.UUID !== S.AccessoryInformation.UUID)
    .map((s, i) => s.getCharacteristic(C.ConfiguredName).handleSetRequest(generic[i])));
  await write();
  assert.deepEqual(names(accessories[0]), generic);
  await sleep(3_100);
  assert.deepEqual(names(accessories[0]), wanted);
  assert.ok(lines.some((l) => l.includes('generic')));
  await write();
  const restarted = await launch([UNIT], accessories);
  assert.deepEqual(names(restarted.accessories[0]), wanted);
});

test('a unit that does not answer is shown as not responding', async () => {
  const { accessories: [accessory] } = await launch([UNIT]);
  await fails(main(accessory).getCharacteristic(C.Active).handleGetRequest());
  await fails(main(accessory).getCharacteristic(C.Active).handleSetRequest(1));
});

test('an entry with an error keeps its accessory, which then does not respond', async () => {
  const first = await launch([UNIT]);
  const { accessories, lines } = await launch([{ ...UNIT, localKey: 'short' }], first.accessories);
  assert.equal(accessories.length, 1);
  assert.ok(lines.some((l) => l.startsWith('error') && l.includes('localKey')));
  await fails(main(accessories[0]).getCharacteristic(C.Active).handleSetRequest(1));
  await fails(main(accessories[0]).getCharacteristic(C.CurrentRelativeHumidity).handleGetRequest());
});

test('a removed unit disappears, and a duplicate is skipped', async () => {
  const both = await launch([UNIT, { ...ELECTRIQ_UNIT, deviceId: 'device-b' }]);
  assert.equal(both.accessories.length, 2);
  assert.equal((await launch([UNIT], both.accessories)).accessories.length, 1);
  assert.equal((await launch([UNIT, UNIT])).accessories.length, 1);
  assert.equal((await launch([UNIT, UNIT], both.accessories)).accessories.length, 2, 'a duplicate is a mistake: nothing is removed');
  assert.equal((await launch({ name: 'x' }, both.accessories)).accessories.length, 2, 'not a list');
});

test('from HomeKit to the unit and back', async () => {
  const device = new FakeDevice(OMNIDRY, OMNIDRY_DPS, UNIT.localKey);
  await device.listen(6668);
  try {
    const { accessories: [accessory] } = await launch([UNIT]);
    await sleep(200);
    assert.equal(await main(accessory).getCharacteristic(C.CurrentRelativeHumidity).handleGetRequest(), 61);
    await main(accessory).getCharacteristic(C.Active).handleSetRequest(1);
    await main(accessory).getCharacteristic(C.RelativeHumidityDehumidifierThreshold).handleSetRequest(12);
    await main(accessory).getCharacteristic(C.RotationSpeed).handleSetRequest(100);
    await sleep(700);
    assert.equal(device.dps['1'], true);
    assert.equal(device.dps['2'], 30);
    assert.equal(device.dps['4'], 'high');
    assert.equal(main(accessory).getCharacteristic(C.RelativeHumidityDehumidifierThreshold).value, 30);
    device.change({ '6': 25, '19': 1 });
    await sleep(100);
    assert.equal(accessory.getServiceById(S.LeakSensor, 'tank')!.getCharacteristic(C.LeakDetected).value, 1);
    assert.equal(main(accessory).getCharacteristic(C.CurrentHumidifierDehumidifierState).value, C.CurrentHumidifierDehumidifierState.IDLE);
  } finally {
    await device.close();
  }
});

test('HomeKit hears when a command failed, and sees the real state again', async () => {
  const device = new FakeDevice(OMNIDRY, OMNIDRY_DPS, UNIT.localKey);
  await device.listen(6668);
  let listening = true;
  try {
    const { accessories: [accessory] } = await launch([UNIT]);
    await sleep(200);
    const active = main(accessory).getCharacteristic(C.Active);
    const target = main(accessory).getCharacteristic(C.RelativeHumidityDehumidifierThreshold);
    const start = Date.now();
    await active.handleSetRequest(1);
    assert.ok(Date.now() - start < 1_000);
    // One scene: both arrive together, and the unit does not take a target in laundry mode.
    const laundry = accessory.getServiceById(S.Switch, 'laundrySwitch')!.getCharacteristic(C.On);
    const before = target.value;
    const [mode, refused] = await Promise.allSettled([laundry.handleSetRequest(true), target.handleSetRequest(70)]);
    assert.equal(mode.status, 'fulfilled');
    assert.deepEqual(refused, { status: 'rejected', reason: -70412 });
    await sleep(50);
    assert.equal(target.value, before);

    await device.close();
    listening = false;
    const lost = Date.now();
    await fails(active.handleSetRequest(0));
    assert.ok(Date.now() - lost < 3_000, 'before Homebridge warns');
    await sleep(50);
    assert.equal(active.value, 1);
    assert.equal(device.dps['1'], true);
  } finally {
    if (listening) {
      await device.close();
    }
  }
});

test('a reading that the unit does not report is shown as not responding', async () => {
  const dps = { ...OMNIDRY_DPS };
  for (const dp of [OMNIDRY.temperature!, OMNIDRY.fault!.dp, OMNIDRY.fan!.dp, OMNIDRY.lock!]) {
    delete dps[dp];
  }
  const device = new FakeDevice(OMNIDRY, dps, UNIT.localKey);
  await device.listen(6668);
  try {
    const { accessories: [accessory] } = await launch([UNIT]);
    await sleep(200);
    assert.equal(await main(accessory).getCharacteristic(C.CurrentRelativeHumidity).handleGetRequest(), 61);
    await fails(main(accessory).getCharacteristic(C.RotationSpeed).handleGetRequest());
    await fails(main(accessory).getCharacteristic(C.LockPhysicalControls).handleGetRequest());
    await fails(accessory.getServiceById(S.TemperatureSensor, 'temperature')!.getCharacteristic(C.CurrentTemperature).handleGetRequest());
    await fails(accessory.getServiceById(S.LeakSensor, 'tank')!.getCharacteristic(C.LeakDetected).handleGetRequest());
  } finally {
    await device.close();
  }
});
