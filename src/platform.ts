/** Dynamic platform: config validation and restoring, adding and removing accessories. */

import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';

import { DehumidifierAccessory, type AccessoryContext } from './accessory.js';
import { validateDevice, type DeviceConfig } from './config.js';
import type { Models } from './model.js';

/** What sets one plugin apart from another. */
export interface Plugin {
  /** The name of the npm package. It is part of every accessory's identity: HomeKit sees new accessories if it changes. */
  name: string;
  version: string;
  /** The platform name used in the Homebridge config.json. */
  platformName: string;
  models: Models;
}

export class DehumidifierPlatform implements DynamicPlatformPlugin {
  readonly Service: typeof Service;
  readonly Characteristic: typeof Characteristic;

  private readonly cached = new Map<string, PlatformAccessory<AccessoryContext>>();
  private readonly devices: DehumidifierAccessory[] = [];

  constructor(
    readonly plugin: Plugin,
    readonly log: Logging,
    readonly config: PlatformConfig,
    readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    api.on('didFinishLaunching', () => {
      try {
        this.setup();
      } catch (err) {
        this.log.error(`Could not start: ${String(err)}`);
      }
    });
    api.on('shutdown', () => {
      for (const device of this.devices) {
        device.stop();
      }
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory as PlatformAccessory<AccessoryContext>);
  }

  private setup(): void {
    const entries = Array.isArray(this.config?.devices) ? (this.config.devices as unknown[]) : [];
    const configs = new Map<string, DeviceConfig>();
    let rejected = 0;
    if (this.config?.devices !== undefined && !Array.isArray(this.config.devices)) {
      rejected++;
      this.log.error('"devices" in the config must be a list');
    } else if (!entries.length) {
      this.log.warn('No dehumidifiers configured. Add one in the plugin settings.');
    }
    entries.forEach((raw, index) => {
      const { config, errors, warnings } = validateDevice(raw, this.plugin.models);
      const name = (raw as { name?: unknown } | null)?.name;
      const label = typeof name === 'string' && name ? `"${name}"` : `#${index + 1}`;
      for (const warning of warnings) {
        this.log.warn(`Dehumidifier ${label}: ${warning}. Using the default instead.`);
      }
      if (!config) {
        rejected++;
        this.log.error(`Dehumidifier ${label} skipped: ${errors.join('; ')}`);
      } else if (configs.has(config.deviceId)) {
        rejected++;
        this.log.error(`Dehumidifier ${label} skipped: this device ID is already configured`);
      } else {
        configs.set(config.deviceId, config);
      }
    });

    const keep = new Set<string>();
    for (const config of configs.values()) {
      // Based on the device ID, so the accessory keeps its room and automations if the IP address or key changes.
      const uuid = this.api.hap.uuid.generate(`${this.plugin.name}:${config.deviceId}`);
      keep.add(uuid);
      const existing = this.cached.get(uuid);
      const accessory = existing ?? new this.api.platformAccessory<AccessoryContext>(config.name, uuid, this.api.hap.Categories.AIR_DEHUMIDIFIER);
      let device: DehumidifierAccessory;
      try {
        if (existing && existing.displayName !== config.name) {
          existing.updateDisplayName?.(config.name); // not in Homebridge 1.x
        }
        device = new DehumidifierAccessory(this, accessory, config, this.log);
      } catch (err) {
        this.log.error(`Dehumidifier "${config.name}" could not be set up: ${String(err)}`);
        this.disable(accessory);
        continue;
      }
      this.devices.push(device);
      if (existing) {
        this.api.updatePlatformAccessories([accessory]);
      } else {
        this.log.info(`Adding "${config.name}"`);
        this.api.registerPlatformAccessories(this.plugin.name, this.plugin.platformName, [accessory]);
      }
      device.start();
    }

    const stale = [...this.cached.values()].filter((accessory) => !keep.has(accessory.UUID));
    if (stale.length && rejected) {
      this.log.warn('Keeping accessories that are no longer configured, because an entry has errors. They do not respond until it is fixed.');
      for (const accessory of stale) {
        this.disable(accessory);
      }
    } else if (stale.length) {
      this.log.info(`Removing ${stale.map((accessory) => `"${accessory.displayName}"`).join(', ')} (no longer configured)`);
      this.api.unregisterPlatformAccessories(this.plugin.name, this.plugin.platformName, stale);
    }
  }

  /** Shows an accessory as not responding. Without handlers HomeKit would accept commands that go nowhere. */
  private disable(accessory: PlatformAccessory<AccessoryContext>): void {
    const { HapStatusError, HAPStatus } = this.api.hap;
    const fail = () => {
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    };
    for (const service of accessory.services.filter((s) => s.UUID !== this.Service.AccessoryInformation.UUID)) {
      for (const characteristic of service.characteristics) {
        if (characteristic.UUID !== this.Characteristic.Name.UUID && characteristic.UUID !== this.Characteristic.ConfiguredName.UUID) {
          characteristic.onGet(fail).onSet(fail);
        }
      }
    }
  }
}
