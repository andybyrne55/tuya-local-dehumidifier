/** Local HomeKit control for Tuya dehumidifiers: everything a Homebridge plugin needs except the description of its models. */

import type { API, PluginInitializer } from 'homebridge';

import type { Models } from './model.js';
import { readPackage } from './package.js';
import { DehumidifierPlatform, type Plugin } from './platform.js';

export type { Model, ModeBehaviour, ModeDefinition, Models, LockedSetting, OptionDefinition, SwitchDefinition } from './model.js';
export type { Dps, DpValue, ProtocolVersion } from './protocol/types.js';

export interface PluginDefinition {
  /** `import.meta.url` of the plugin. Its name and version are read from the package.json above it. */
  module: string;
  /** The platform name used in the Homebridge config.json; the same as `pluginAlias` in config.schema.json. */
  platformName: string;
  models: Models;
}

/** Creates the default export of a plugin. */
export function createPlugin({ module, platformName, models }: PluginDefinition): PluginInitializer {
  const { name, version } = readPackage(module);
  const plugin: Plugin = { name, version, platformName, models };
  return (api: API) => {
    api.registerPlatform(platformName, class extends DehumidifierPlatform {
      constructor(...args: [ConstructorParameters<typeof DehumidifierPlatform>[1], ConstructorParameters<typeof DehumidifierPlatform>[2], API]) {
        super(plugin, ...args);
      }
    });
  };
}
