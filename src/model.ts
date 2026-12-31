/** The description of a dehumidifier model. Everything that differs between units is described here as data. */

import type { ProtocolVersion } from './protocol/types.js';

/** What the unit does with the air in a mode. */
export type ModeBehaviour =
  /** Dries while the room is damper than the target. */
  | 'to-target'
  /** Dries without stopping. */
  | 'always'
  /** Does not dry. */
  | 'never';

/** Settings that some units do not accept in some modes. */
export type LockedSetting = 'target' | 'fan';

/** A switch in HomeKit that the user can show or hide with a setting of the plugin. */
export interface SwitchDefinition {
  /** The name of the setting in the plugin's config. */
  setting: string;
  /** Whether it is shown when the setting is missing. */
  shownByDefault: boolean;
}

export interface ModeDefinition {
  /** What the unit calls the mode. */
  value: string;
  /** For the log, and for the switch if there is one. */
  name: string;
  behaviour: ModeBehaviour;
  switch?: SwitchDefinition;
  locked?: LockedSetting[];
  /** Never resumed by switching the unit on from HomeKit: the normal mode is selected instead. */
  neverResume?: boolean;
}

/** An extra on/off function. */
export interface OptionDefinition {
  dp: string;
  name: string;
  switch: SwitchDefinition;
}

export interface Model {
  manufacturer: string;
  name: string;
  protocol: ProtocolVersion;
  /** The data points below are Tuya's numbers for the unit's settings and readings. */
  power: string;
  /** The unit ignores all other settings while it is off, and for a moment after it is switched on. */
  ignoresSettingsWhenOff?: boolean;
  /**
   * The unit takes a repeated "on" or "off" for a press of its power button: "on" while it is on switches it off, and "off" while
   * it is off starts it, a moment after it has confirmed what was asked.
   */
  repeatedPowerToggles?: boolean;
  target: { dp: string; min: number; max: number; step: number };
  humidity: string;
  /** In °C. */
  temperature?: string;
  /** Speeds from low to high, as the unit calls them. */
  fan?: { dp: string; speeds: string[] };
  /** The first mode is the normal one: it is active when no mode switch is on. */
  mode: { dp: string; modes: ModeDefinition[] };
  lock?: string;
  swing?: string;
  /** A bit field. `others` holds the remaining bits, in words for the log. */
  fault?: { dp: string; tankFull: number; cleanFilter?: number; others: Record<number, string> };
  options?: OptionDefinition[];
}

/** The models of a plugin by ID. The first one is used when the config names none. */
export type Models = Record<string, Model>;

export function switchesOf(model: Model): SwitchDefinition[] {
  return [...model.mode.modes.map((mode) => mode.switch), ...(model.options ?? []).map((option) => option.switch)].filter((s) => s !== undefined);
}
