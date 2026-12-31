/** Config parsing and validation. Invalid entries are reported and skipped; this never throws. */

import { isIP } from 'node:net';

import { switchesOf, type Model, type Models } from './model.js';

export const TANK_ALERTS = ['leak', 'contact', 'none'] as const;
export type TankAlert = typeof TANK_ALERTS[number];

export interface DeviceConfig {
  name: string;
  model: Model;
  ip: string;
  deviceId: string;
  localKey: string;
  /** Settings of the switches to show. */
  shownSwitches: ReadonlySet<string>;
  humiditySensor: boolean;
  temperatureSensor: boolean;
  tankAlert: TankAlert;
  debug: boolean;
}

export interface ValidationResult {
  /** Present unless a required setting is unusable. */
  config?: DeviceConfig;
  errors: string[];
  /** Optional settings that were invalid and replaced by their defaults. */
  warnings: string[];
}

function isMissing(value: unknown): value is undefined | null | '' {
  return value === undefined || value === null || value === '';
}

export function validateDevice(raw: unknown, models: Models): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { errors: ['entry is not an object'], warnings };
  }
  const entry = raw as Record<string, unknown>;
  const text = (key: string): string => {
    const value = entry[key];
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!trimmed) {
      errors.push(`"${key}" is required`);
    }
    return trimmed;
  };
  const bool = (key: string, fallback: boolean): boolean => {
    const value = entry[key];
    if (typeof value === 'boolean') {
      return value;
    }
    if (!isMissing(value)) {
      warnings.push(`"${key}" must be true or false`);
    }
    return fallback;
  };

  const name = text('name');
  const ip = text('ip');
  if (ip && !isIP(ip)) {
    errors.push(`"ip" is not a valid IP address: ${ip}`);
  }
  const deviceId = text('deviceId');
  const localKey = text('localKey');
  if (localKey && !/^[\x21-\x7e]{16}$/.test(localKey)) {
    errors.push('"localKey" must be exactly 16 characters');
  }
  // A plugin starts with one model and no setting for it. Entries from that time keep working when more models are added.
  const modelId = isMissing(entry.model) ? Object.keys(models)[0] : entry.model;
  const model = typeof modelId === 'string' && Object.hasOwn(models, modelId) ? models[modelId] : undefined;
  if (!model) {
    errors.push(`"model" must be one of ${Object.keys(models).join(', ')}`);
  }
  if (errors.length || !model) {
    return { errors, warnings };
  }

  let tankAlert: TankAlert = 'leak';
  const alert = TANK_ALERTS.find((value) => value === entry.tankAlert);
  if (alert) {
    tankAlert = alert;
  } else if (!isMissing(entry.tankAlert)) {
    warnings.push(`"tankAlert" must be one of ${TANK_ALERTS.join(', ')}`);
  }
  const config: DeviceConfig = {
    name,
    model,
    ip,
    deviceId,
    localKey,
    shownSwitches: new Set(switchesOf(model).filter((s) => bool(s.setting, s.shownByDefault)).map((s) => s.setting)),
    humiditySensor: bool('humiditySensor', true),
    temperatureSensor: bool('temperatureSensor', true),
    tankAlert,
    debug: bool('debug', false),
  };
  return { config, errors, warnings };
}
