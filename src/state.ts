/** Translates between a unit's data points and what they mean. Pure functions. */

import type { LockedSetting, Model, ModeDefinition } from './model.js';
import type { Dps } from './protocol/types.js';

export interface DehumidifierState {
  power: boolean;
  target: number;
  humidity: number;
  temperature: number;
  /** Index into the model's speeds. */
  fan: number;
  mode: ModeDefinition;
  locked: boolean;
  swing: boolean;
  /** Extra functions that are on, by data point. */
  options: Record<string, boolean>;
  tankFull: boolean;
  cleanFilter: boolean;
  /** Anything else the unit reports, in words. */
  faults: string[];
}

export interface Change {
  power?: boolean;
  target?: number;
  /** Index into the model's speeds. */
  fan?: number;
  mode?: ModeDefinition;
  locked?: boolean;
  swing?: boolean;
  options?: Record<string, boolean>;
}

function int(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** A reading within the limits of HomeKit, which rejects anything else. */
function reading(value: unknown, fallback: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, int(value, fallback)));
}

export function normalMode(model: Model): ModeDefinition {
  return model.mode.modes[0];
}

export function decodeState(model: Model, dps: Dps): DehumidifierState {
  const { fault, fan, mode } = model;
  const read = (dp: string | undefined) => (dp === undefined ? undefined : dps[dp]);
  const faultBits = int(read(fault?.dp), 0);
  // Some units choose the speed themselves ("auto"): show the middle one.
  const speed = fan ? fan.speeds.indexOf(String(dps[fan.dp])) : 0;
  return {
    power: dps[model.power] === true,
    target: reading(dps[model.target.dp], model.target.min, 0, 100),
    humidity: reading(dps[model.humidity], 0, 0, 100),
    temperature: reading(read(model.temperature), 0, -50, 100),
    fan: fan && speed < 0 ? Math.floor(fan.speeds.length / 2) : speed,
    mode: mode.modes.find(({ value }) => value === dps[mode.dp]) ?? normalMode(model),
    locked: read(model.lock) === true,
    swing: read(model.swing) === true,
    options: Object.fromEntries((model.options ?? []).map(({ dp }) => [dp, dps[dp] === true])),
    tankFull: (faultBits & (fault?.tankFull ?? 0)) !== 0,
    cleanFilter: (faultBits & (fault?.cleanFilter ?? 0)) !== 0,
    faults: Object.entries(fault?.others ?? {}).filter(([bit]) => (faultBits & Number(bit)) !== 0).map(([, text]) => text),
  };
}

/** Whether the unit is drying. Units do not report their compressor, so this is worked out from what they do report. */
export function isDrying({ power, tankFull, mode, humidity, target }: DehumidifierState): boolean {
  return power && !tankFull && (mode.behaviour === 'always' || mode.behaviour === 'to-target' && humidity > target);
}

/** The nearest target the unit accepts. */
export function clampTarget({ target: { min, max, step } }: Model, percent: number): number {
  return Math.min(max, Math.max(min, Math.round(percent / step) * step));
}

/** Fan speeds as HomeKit percentages: evenly spread, with 100 % the highest. 0 % is off. */
export function speedToPercent(speeds: number, index: number): number {
  return Math.round((index + 1) * 100 / speeds);
}

export function percentToSpeed(speeds: number, percent: number): number {
  return Math.min(speeds, Math.max(1, Math.round(percent * speeds / 100))) - 1;
}

export function encodeChange(model: Model, change: Change): Dps {
  const dps: Dps = {};
  if (change.power !== undefined) {
    dps[model.power] = change.power;
  }
  if (change.target !== undefined) {
    dps[model.target.dp] = clampTarget(model, change.target);
  }
  if (change.fan !== undefined && model.fan) {
    dps[model.fan.dp] = model.fan.speeds[change.fan];
  }
  if (change.mode !== undefined) {
    dps[model.mode.dp] = change.mode.value;
  }
  if (change.locked !== undefined && model.lock) {
    dps[model.lock] = change.locked;
  }
  if (change.swing !== undefined && model.swing) {
    dps[model.swing] = change.swing;
  }
  return { ...dps, ...change.options };
}

/** The data point behind a setting that a mode can lock. */
export function lockedDp(model: Model, setting: LockedSetting): string | undefined {
  return setting === 'target' ? model.target.dp : model.fan?.dp;
}

/** Data points a person can change, as opposed to readings. */
export function settingDps(model: Model): Set<string> {
  const dps = [model.power, model.target.dp, model.fan?.dp, model.mode.dp, model.lock, model.swing, ...(model.options ?? []).map(({ dp }) => dp)];
  return new Set(dps.filter((dp) => dp !== undefined));
}

/** Describes settings in words, for the log. */
export function describe(model: Model, dps: Dps): string {
  const state = decodeState(model, dps);
  const onOff = (on: boolean) => (on ? 'on' : 'off');
  const parts: [string | undefined, string][] = [
    [model.power, onOff(state.power)],
    [model.mode.dp, `${state.mode.name.toLowerCase()} mode`],
    [model.target.dp, `target ${state.target} %`],
    [model.fan?.dp, `fan ${String(dps[model.fan?.dp ?? '']).toLowerCase()}`],
    [model.lock, `child lock ${onOff(state.locked)}`],
    [model.swing, `swing ${onOff(state.swing)}`],
    ...(model.options ?? []).map(({ dp, name }): [string, string] => [dp, `${name.toLowerCase()} ${onOff(state.options[dp])}`]),
  ];
  return parts.filter(([dp]) => dp !== undefined && dp in dps).map(([, text]) => text).join(', ');
}
