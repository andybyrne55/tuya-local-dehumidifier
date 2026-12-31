/** Two very different units to test with. The real descriptions are in the plugins. */

import type { Model } from '../src/model.js';
import type { Dps } from '../src/protocol/types.js';

export const OMNIDRY: Model = {
  manufacturer: 'Pro Breeze',
  name: 'OmniDry 20L (PB-D-24-WF)',
  protocol: '3.5',
  power: '1',
  target: { dp: '2', min: 30, max: 80, step: 5 },
  humidity: '6',
  temperature: '7',
  fan: { dp: '4', speeds: ['low', 'high'] },
  mode: {
    dp: '5',
    modes: [
      { value: 'Auto', name: 'Auto', behaviour: 'to-target' },
      { value: 'Continuities', name: 'Laundry', behaviour: 'always', switch: { setting: 'laundrySwitch', shownByDefault: true }, locked: ['target'] },
      { value: 'Sleep', name: 'Night', behaviour: 'to-target', switch: { setting: 'nightSwitch', shownByDefault: true } },
    ],
  },
  lock: '16',
  fault: {
    dp: '19',
    tankFull: 1,
    cleanFilter: 2,
    others: {
      4: 'temperature sensor error (E1)',
      8: 'room too cold (CL)',
      16: 'room too hot (CH)',
      32: 'humidity too low (LO)',
      64: 'coil defrosting',
      128: 'motor fault',
    },
  },
};

export const ELECTRIQ: Model = {
  manufacturer: 'ElectriQ',
  name: 'Desiccant dehumidifier with heater',
  protocol: '3.3',
  power: '1',
  ignoresSettingsWhenOff: true,
  repeatedPowerToggles: true,
  target: { dp: '2', min: 35, max: 80, step: 5 },
  humidity: '6',
  temperature: '7',
  fan: { dp: '4', speeds: ['Low', 'Medium', 'High'] },
  mode: {
    dp: '5',
    modes: [
      { value: 'Dehumidity', name: 'Dehumidify', behaviour: 'to-target' },
      { value: 'Auto', name: 'Auto', behaviour: 'to-target', switch: { setting: 'autoSwitch', shownByDefault: true }, locked: ['target', 'fan'] },
      { value: 'Fan', name: 'Fan Only', behaviour: 'never', switch: { setting: 'fanOnlySwitch', shownByDefault: true }, locked: ['target'] },
      // No switch, and never resumed, on purpose: nothing in HomeKit should be able to start a heater.
      { value: 'Heater', name: 'Heater', behaviour: 'never', neverResume: true },
    ],
  },
  swing: '10',
  options: [
    { dp: '12', name: 'Ioniser', switch: { setting: 'ioniserSwitch', shownByDefault: false } },
    { dp: '15', name: 'UV Light', switch: { setting: 'uvLightSwitch', shownByDefault: false } },
  ],
};

/** Reported by real units. */
export const OMNIDRY_DPS: Dps = { '1': false, '2': 50, '4': 'low', '5': 'Auto', '6': 61, '7': 16, '16': false, '17': 'cancel', '19': 0 };
export const ELECTRIQ_DPS: Dps = {
  '1': false, '2': 60, '4': 'Medium', '5': 'Dehumidity', '6': 47, '7': 15, '10': true, '12': true, '15': true, '101': 20,
};
