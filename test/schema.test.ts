import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import type { Model } from '../src/model.js';
import { checkSchema } from '../src/testing/schema.js';
import { ELECTRIQ, OMNIDRY } from './models.js';

const only = (id: string) => ({ functionBody: `return model.devices[arrayIndices[0]].model === '${id}';` });
const text = { type: 'string' };
const bool = (value: boolean, condition?: { functionBody: string }) => ({ type: 'boolean', default: value, ...(condition && { condition }) });

/** A correct schema for two models. */
function schema() {
  const properties: Record<string, Record<string, unknown>> = {
    name: text, ip: text, deviceId: text, localKey: text,
    model: { type: 'string', default: 'omnidry', oneOf: [{ title: 'A', enum: ['omnidry'] }, { title: 'B', enum: ['electriq'] }] },
    laundrySwitch: bool(true, only('omnidry')),
    nightSwitch: bool(true, only('omnidry')),
    autoSwitch: bool(true, only('electriq')),
    fanOnlySwitch: bool(true, only('electriq')),
    ioniserSwitch: bool(false, only('electriq')),
    uvLightSwitch: bool(false, only('electriq')),
    humiditySensor: bool(true),
    temperatureSensor: bool(true),
    tankAlert: { type: 'string', default: 'leak', oneOf: [{ title: 'Leak', enum: ['leak'] }], condition: only('omnidry') },
    debug: bool(false),
  };
  const required = ['name', 'ip', 'deviceId', 'localKey', 'model', 'tankAlert'];
  const layout = [{ key: 'devices', items: Object.keys(properties).map((key) => `devices[].${key}`) }];
  return { pluginAlias: 'Test', pluginType: 'platform', schema: { properties: { devices: { items: { required, properties } } } }, layout };
}

function check(
  change: (s: ReturnType<typeof schema>, properties: Record<string, Record<string, unknown>>) => void, electriq: Model = ELECTRIQ,
): void {
  const s = schema();
  change(s, s.schema.properties.devices.items.properties);
  const file = join(mkdtempSync(join(tmpdir(), 'schema-')), 'config.schema.json');
  writeFileSync(file, JSON.stringify(s));
  checkSchema(pathToFileURL(file), 'Test', { omnidry: OMNIDRY, electriq });
}

test('checkSchema accepts a correct settings page and finds the usual mistakes', () => {
  check(() => undefined);
  assert.throws(() => check((s) => s.layout[0].items.pop()), /layout/);
  assert.throws(() => check((_, p) => delete p.model.default), /default model/);
  assert.throws(() => check((_, p) => p.model.default = 'electriq'), /default model/);
  assert.throws(() => check((_, p) => delete p.uvLightSwitch), /offered for electriq/);
  assert.throws(() => check((_, p) => delete p.nightSwitch.condition), /offered for electriq/);
  assert.throws(() => check((_, p) => p.nightSwitch.condition = { functionBody: 'return model.devices[0].model === "omnidry";' }), /offered for/);
  assert.throws(() => check((_, p) => p.nightSwitch.default = false), /offered for omnidry/);
  assert.throws(() => check((s) => s.schema.properties.devices.items.required.pop()), /required/);
});

test('checkSchema finds models that would be unsafe or ambiguous', () => {
  const [normal, auto, fan, heater] = ELECTRIQ.mode.modes;
  const modes = (...list: typeof ELECTRIQ.mode.modes) => ({ ...ELECTRIQ, mode: { ...ELECTRIQ.mode, modes: list } });
  assert.throws(() => check(() => undefined, modes(heater, auto, fan, normal)), /first mode/);
  assert.throws(() => check(() => undefined, modes(normal, auto, { ...heater, switch: fan.switch })), /cannot have a switch/);
  assert.throws(() => check(() => undefined, modes(normal, auto, { ...fan, switch: auto.switch }, heater)), /setting" of its own/);
});
