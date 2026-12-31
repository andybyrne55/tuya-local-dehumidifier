import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Characteristic } from 'homebridge';

import { NameKeeper } from '../src/names.js';

/** Three services, and a way to write names like the Home app does. */
function setup(chosen: Record<string, string> = {}) {
  const values: Record<string, string> = {};
  const setters: Record<string, (value: string) => void> = {};
  const events: boolean[] = [];
  const keeper = new NameKeeper(chosen, 'main', (restored) => events.push(restored), 10);
  for (const [key, given] of Object.entries({ main: 'Bedroom Dehumidifier', laundry: 'Laundry', night: 'Night' })) {
    keeper.add(key, given, key === 'main' ? 'Humidifier-Dehumidifier' : 'Switch', {
      updateValue: (value: string) => values[key] = value,
      onSet: (setter: (value: string) => void) => setters[key] = setter,
    } as unknown as Characteristic);
  }
  const write = async (names: Record<string, string>) => {
    for (const [key, name] of Object.entries(names)) {
      values[key] = name;
      setters[key](name);
    }
    await sleep(25);
  };
  return { chosen, values, events, write };
}

test('a single rename is the user\'s choice, and going back to the given name undoes it', async () => {
  const { chosen, values, events, write } = setup();
  await write({ night: 'Quiet' });
  assert.deepEqual(chosen, { night: 'Quiet' });
  assert.equal(values.night, 'Quiet');
  await write({ night: 'Night' });
  assert.deepEqual(chosen, {});
  assert.deepEqual(events, [false, false]);
});

test('many names at once are replaced, except the ones chosen before', async () => {
  const { chosen, values, events, write } = setup({ night: 'Quiet' });
  await write({ main: 'Luftentfeuchter', laundry: 'Schalter', night: 'Schalter 2' });
  assert.deepEqual(values, { main: 'Bedroom Dehumidifier', laundry: 'Laundry', night: 'Quiet' });
  assert.deepEqual(chosen, { night: 'Quiet' });
  assert.deepEqual(events, [true]);
});

test('renaming the accessory, with the services following, keeps the new name', async () => {
  const { chosen, values, write } = setup();
  await write({ main: 'Attic', laundry: 'Attic Laundry', night: 'Attic Night' });
  assert.deepEqual(chosen, { main: 'Attic' });
  assert.deepEqual(values, { main: 'Attic', laundry: 'Laundry', night: 'Night' });
});

test('gives in if the Home app insists', async () => {
  const { events, write } = setup();
  for (let i = 0; i < 8; i++) {
    await write({ main: 'A', laundry: 'B', night: 'C' });
  }
  assert.deepEqual(events, [true, true, true, true, true, false, false, false]);
});

test('a generic name is replaced even if it comes alone', async () => {
  const { chosen, values, write } = setup();
  await write({ main: 'Humidifier-Dehumidifier' });
  await write({ laundry: 'Switch 12' });
  await write({ night: '' });
  assert.deepEqual(chosen, {});
  assert.deepEqual(values, { main: 'Bedroom Dehumidifier', laundry: 'Laundry', night: 'Night' });
  await write({ laundry: 'Switch it on' });
  assert.deepEqual(chosen, { laundry: 'Switch it on' });
});

test('names sent again unchanged do not count', async () => {
  const { chosen, values, write } = setup();
  await write({ main: 'Attic', laundry: 'Laundry', night: 'Night' });
  assert.deepEqual(chosen, { main: 'Attic' });
  assert.equal(values.main, 'Attic');
});
