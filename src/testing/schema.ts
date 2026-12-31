/** Checks that a plugin's settings page offers what its models support, and nothing else. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { switchesOf, type Model, type Models } from '../model.js';

/** A complete entry for a unit that does not exist. */
export const SAMPLE_CONFIG = { name: 'Bedroom', ip: '127.0.0.1', deviceId: '0123456789abcdefghij', localKey: '0123456789abcdef' };

interface Property {
  default?: unknown;
  oneOf?: { enum: string[] }[];
  condition?: { functionBody: string };
}

const REQUIRED = ['name', 'ip', 'deviceId', 'localKey'];

/** The settings that make sense for a model, with their defaults. */
function settingsOf(model: Model): Record<string, unknown> {
  return {
    ...Object.fromEntries(switchesOf(model).map((s) => [s.setting, s.shownByDefault])),
    humiditySensor: true,
    ...(model.temperature && { temperatureSensor: true }),
    ...(model.fault && { tankAlert: 'leak' }),
    debug: false,
  };
}

/** Throws if the schema and the models do not fit together. */
export function checkSchema(schemaFile: URL, platformName: string, models: Models): void {
  const schema = JSON.parse(readFileSync(schemaFile, 'utf8')) as {
    pluginAlias: string;
    pluginType: string;
    schema: { properties: { devices: { items: { required: string[]; properties: Record<string, Property> } } } };
    layout: unknown;
  };
  assert.equal(schema.pluginAlias, platformName);
  assert.equal(schema.pluginType, 'platform');
  const { required, properties } = schema.schema.properties.devices.items;
  const ids = Object.keys(models);
  const several = ids.length > 1;
  // A choice that is not required gets an extra blank entry in the settings page, which looks like "none" but means the default.
  const choices = Object.keys(properties).filter((key) => properties[key].oneOf);
  assert.deepEqual([...required].sort(), [...REQUIRED, ...choices].sort(), 'the required settings');
  assert.deepEqual(properties.model?.oneOf?.flatMap((o) => o.enum), several ? ids : undefined, 'the models to choose from');

  if (several) {
    // Entries from the time when there was only one model name none, and the settings page fills in the default.
    assert.equal(properties.model.default, ids[0], 'the default model');
  }
  const layout = JSON.stringify(schema.layout);
  assert.deepEqual(Object.keys(properties).filter((key) => !layout.includes(`"devices[].${key}"`)), [], 'settings missing from "layout"');

  for (const [id, model] of Object.entries(models)) {
    const [normal, ...others] = model.mode.modes;
    assert.ok(!normal.switch && !normal.neverResume, `${id}: the first mode is the normal one, without "switch" or "neverResume"`);
    assert.ok(others.every((mode) => !mode.switch || !mode.neverResume), `${id}: a mode with "neverResume" cannot have a switch`);
    const settings = switchesOf(model).map((s) => s.setting);
    assert.equal(new Set(settings).size, settings.length, `${id}: every switch needs a "setting" of its own`);
    const offered = Object.entries(properties).filter(([key, { condition }]) => {
      if (REQUIRED.includes(key) || key === 'model') {
        return false;
      }
      // The same expression that the settings page evaluates to show or hide the setting, here for the second of two units.
      const entries = [{ model: ids.find((other) => other !== id) }, { model: id }];
      return !condition || Boolean(new Function('model', 'arrayIndices', condition.functionBody)({ devices: entries }, [1]));
    });
    const defaults = Object.fromEntries(offered.map(([key, property]) => [key, property.default]));
    assert.deepEqual(defaults, settingsOf(model), `the settings offered for ${id}`);
  }
}
