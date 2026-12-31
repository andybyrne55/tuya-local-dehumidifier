/** Starts a plugin against Homebridge's real API and HAP-NodeJS, without the bridge itself. */

import type { EventEmitter } from 'node:events';

import type { API, Logging, PlatformAccessory, PlatformConfig, PluginInitializer, PlatformPluginConstructor, DynamicPlatformPlugin } from 'homebridge';

export interface Launched {
  accessories: PlatformAccessory[];
  /** Log lines, each starting with its level. */
  lines: string[];
  api: API;
  /** The names shown in the Home app, main service first. */
  names(accessory?: PlatformAccessory): string[];
  /** Stops the plugin the way Homebridge does. Call it at the end of every test. */
  stop(): void;
}

/** @param cached accessories of an earlier launch, as Homebridge restores them after a restart */
export async function launch(plugin: PluginInitializer, devices: unknown, cached: PlatformAccessory[] = []): Promise<Launched> {
  // Homebridge does not export this class, so it is taken from next to its entry point.
  const { HomebridgeAPI } = await import(new URL('./api.js', import.meta.resolve('homebridge')).href) as { HomebridgeAPI: new () => API & EventEmitter };
  const api = new HomebridgeAPI();
  const accessories = new Set(cached);
  const lines: string[] = [];
  let platformName = '';
  let Platform: PlatformPluginConstructor | undefined;
  api.on('registerPlatform', (name: string, constructor: PlatformPluginConstructor) => {
    platformName = name;
    Platform = constructor;
  });
  api.on('registerPlatformAccessories', (added: PlatformAccessory[]) => added.forEach((a) => accessories.add(a)));
  api.on('unregisterPlatformAccessories', (removed: PlatformAccessory[]) => removed.forEach((a) => accessories.delete(a)));
  await plugin(api);
  if (!Platform) {
    throw new Error('The plugin did not register a platform');
  }

  const log = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((level) => [level, (message: string) => lines.push(`${level} ${message}`)]));
  const platform = new Platform(log as unknown as Logging, { platform: platformName, devices } as PlatformConfig, api) as DynamicPlatformPlugin;
  cached.forEach((accessory) => platform.configureAccessory(accessory));
  api.emit('didFinishLaunching');

  const { Service, Characteristic } = api.hap;
  return {
    accessories: [...accessories],
    lines,
    api,
    names: (accessory = [...accessories][0]) => accessory.services
      .filter((service) => service.UUID !== Service.AccessoryInformation.UUID)
      .map((service) => String(service.getCharacteristic(Characteristic.ConfiguredName).value)),
    stop: () => void api.emit('shutdown'),
  };
}
