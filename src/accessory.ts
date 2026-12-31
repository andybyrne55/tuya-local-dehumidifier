/** HomeKit services <-> DehumidifierController. */

import type { Characteristic, CharacteristicValue, PlatformAccessory, Service, WithUUID } from 'homebridge';

import type { DeviceConfig } from './config.js';
import { Connection } from './connection.js';
import { DehumidifierController } from './controller.js';
import { DeviceLogger, type LogSink } from './logger.js';
import type { Model, ModeDefinition, SwitchDefinition } from './model.js';
import { NameKeeper } from './names.js';
import { readPackage } from './package.js';
import type { DehumidifierPlatform } from './platform.js';
import { clampTarget, isDrying, normalMode, percentToSpeed, speedToPercent, type Change, type DehumidifierState } from './state.js';

type CharacteristicType = WithUUID<new () => Characteristic>;
type ServiceType = WithUUID<typeof Service>;

const BASE_VERSION = readPackage(import.meta.url).version;
const TUYA_PORT = 6668;
const MAIN = 'main';
/** Homebridge warns about a plugin that needs more than 3 seconds. */
const ANSWER_MS = 2_800;

export interface AccessoryContext {
  /** Names that the user gave to services in the Home app, by service. */
  chosenNames?: Record<string, string>;
}

/** For characteristics that are 0 or 1. Undefined stays undefined: not known. */
const flag = (value: boolean | undefined) => (value === undefined ? undefined : Number(value));

export class DehumidifierAccessory {
  private readonly controller: DehumidifierController;
  /** Pushes the current state to every characteristic. */
  private readonly updaters: (() => void)[] = [];
  /** Services in use; anything else left in the cache is removed. */
  private readonly services = new Set<Service>();
  private readonly names: NameKeeper;

  constructor(
    private readonly platform: DehumidifierPlatform,
    private readonly accessory: PlatformAccessory<AccessoryContext>,
    config: DeviceConfig,
    sink: LogSink,
  ) {
    const { Service: S, Characteristic: C } = platform;
    const log = new DeviceLogger(sink, config.name, config.debug);
    const { ip: host, deviceId, localKey, model } = config;
    log.debug(`${platform.plugin.name} ${platform.plugin.version}, base ${BASE_VERSION}, model ${model.name}`);
    const connection = new Connection({ host, port: TUYA_PORT, deviceId, localKey, protocol: model.protocol }, log);
    this.controller = new DehumidifierController(model, connection, log);

    this.names = new NameKeeper(accessory.context.chosenNames ??= {}, MAIN, (restored) => {
      if (restored) {
        log.info('The Home app replaced the names of the controls with generic ones; put them back');
      }
      platform.api.updatePlatformAccessories([accessory]);
    });

    const information = accessory.getService(S.AccessoryInformation)!
      .setCharacteristic(C.Name, config.name)
      .setCharacteristic(C.Manufacturer, model.manufacturer)
      .setCharacteristic(C.Model, model.name)
      .setCharacteristic(C.SerialNumber, deviceId)
      .setCharacteristic(C.FirmwareRevision, platform.plugin.version);
    this.services.add(information);
    // Makes the Home app more likely to accept the names of the services when the accessory is added.
    this.configuredName(information).updateValue(config.name);

    this.configureMain(model, config.name);

    // Short names: Siri would otherwise ask which one is meant when it hears the name of the dehumidifier.
    const isShown = (definition: SwitchDefinition | undefined) => definition !== undefined && config.shownSwitches.has(definition.setting);
    for (const mode of model.mode.modes.filter((m) => isShown(m.switch))) {
      this.configureModeSwitch(model, mode, mode.switch!.setting);
    }
    for (const { dp, name, switch: definition } of (model.options ?? []).filter((o) => isShown(o.switch))) {
      this.bind(this.service(S.Switch, definition.setting, name), C.On, (s) => s.options[dp], (v) => ({ options: { [dp]: v === true } }));
    }
    if (config.humiditySensor) {
      this.bind(this.service(S.HumiditySensor, 'humidity', 'Humidity'), C.CurrentRelativeHumidity, (s) => s.humidity);
    }
    if (config.temperatureSensor && model.temperature) {
      this.bind(this.service(S.TemperatureSensor, 'temperature', 'Temperature'), C.CurrentTemperature, (s) => s.temperature);
    }
    if (model.fault && config.tankAlert === 'leak') {
      this.bind(this.service(S.LeakSensor, 'tank', 'Tank Full'), C.LeakDetected, (s) => flag(s.tankFull));
    }
    if (model.fault && config.tankAlert === 'contact') {
      this.bind(this.service(S.ContactSensor, 'tank', 'Tank Full'), C.ContactSensorState, (s) => flag(s.tankFull));
    }
    if (model.fault?.cleanFilter) {
      this.bind(this.service(S.FilterMaintenance, 'filter', 'Filter'), C.FilterChangeIndication, (s) => flag(s.cleanFilter));
    }

    for (const service of accessory.services.filter((s) => !this.services.has(s))) {
      accessory.removeService(service);
    }

    this.controller.on('state', () => {
      for (const update of this.updaters) {
        update();
      }
    });
  }

  start(): void {
    this.controller.start();
  }

  stop(): void {
    this.names.stop();
    this.controller.stop();
  }

  private configureMain(model: Model, name: string): void {
    const { Service: S, Characteristic: C } = this.platform;
    const main = this.service(S.HumidifierDehumidifier, undefined, name);
    main.setPrimaryService(true);

    this.bind(main, C.Active, (s) => (s.power ? 1 : 0), (v) => ({ power: v === 1 }));
    // Without "humidifying": some apps list all values when a condition of an automation is chosen.
    const { INACTIVE, IDLE, DEHUMIDIFYING } = C.CurrentHumidifierDehumidifierState;
    main.getCharacteristic(C.CurrentHumidifierDehumidifierState).setProps({ validValues: [INACTIVE, IDLE, DEHUMIDIFYING] });
    this.bind(main, C.CurrentHumidifierDehumidifierState, (s) => {
      return !s.power ? INACTIVE : isDrying(s) ? DEHUMIDIFYING : IDLE;
    });
    // Value first, then the restriction: HAP warns if the default is not among the valid values.
    const targetState = main.getCharacteristic(C.TargetHumidifierDehumidifierState);
    targetState.updateValue(C.TargetHumidifierDehumidifierState.DEHUMIDIFIER);
    targetState.setProps({ validValues: [C.TargetHumidifierDehumidifierState.DEHUMIDIFIER] });
    this.bind(main, C.CurrentRelativeHumidity, (s) => s.humidity);

    // The Home app rescales any narrower range and then shows wrong percentages; other values snap to what the unit accepts.
    const percent = { minValue: 0, maxValue: 100, minStep: model.target.step };
    const setTarget = (v: CharacteristicValue) => ({ target: clampTarget(model, Number(v)) });
    main.getCharacteristic(C.RelativeHumidityDehumidifierThreshold).setProps(percent);
    this.bind(main, C.RelativeHumidityDehumidifierThreshold, (s) => s.target, setTarget);
    // Not part of this service in the HomeKit specification. Offered as well because Siri may look for it to set the humidity.
    if (!main.testCharacteristic(C.TargetRelativeHumidity)) {
      main.addOptionalCharacteristic(C.TargetRelativeHumidity);
    }
    main.getCharacteristic(C.TargetRelativeHumidity).setProps(percent);
    this.bind(main, C.TargetRelativeHumidity, (s) => s.target, setTarget);

    // Left over from another model setting.
    const unsupported = [!model.fan && C.RotationSpeed, !model.lock && C.LockPhysicalControls, !model.swing && C.SwingMode];
    for (const leftover of main.characteristics.filter(({ UUID }) => unsupported.some((type) => type && type.UUID === UUID))) {
      main.removeCharacteristic(leftover);
    }
    if (model.fan) {
      const speeds = model.fan.speeds.length;
      main.getCharacteristic(C.RotationSpeed).setProps({ minValue: 0, maxValue: 100, minStep: 100 % speeds === 0 ? 100 / speeds : 1 });
      this.bind(main, C.RotationSpeed, (s) => (s.fan === undefined ? undefined : speedToPercent(speeds, s.fan)), (v) => (
        Number(v) === 0 ? { power: false } : { fan: percentToSpeed(speeds, Number(v)) }
      ));
    }
    if (model.lock) {
      this.bind(main, C.LockPhysicalControls, (s) => flag(s.locked), (v) => ({ locked: v === 1 }));
    }
    if (model.swing) {
      this.bind(main, C.SwingMode, (s) => flag(s.swing), (v) => ({ swing: v === 1 }));
    }
  }

  /** On = this mode; off = back to the normal mode. Switching a mode on also switches the unit on. */
  private configureModeSwitch(model: Model, mode: ModeDefinition, id: string): void {
    const { Service: S, Characteristic: C } = this.platform;
    const service = this.service(S.Switch, id, mode.name);
    this.bind(service, C.On, (s) => s.power && s.mode === mode, (v) => {
      const { power, mode: current } = this.controller.state;
      if (v === true) {
        return power ? { mode } : { power: true, mode };
      }
      // One scene can set several of these switches: switching this one off must not undo another.
      return current === mode ? { mode: normalMode(model) } : {};
    });
  }

  /** @param subtype identifies the service: HomeKit forgets its automations if it changes */
  private service(type: ServiceType, subtype: string | undefined, name: string): Service {
    const service = (subtype ? this.accessory.getServiceById(type, subtype) : this.accessory.getService(type))
      ?? this.accessory.addService(type, name, subtype as string);
    this.services.add(service);
    service.updateCharacteristic(this.platform.Characteristic.Name, name);
    this.names.add(subtype ?? MAIN, name, this.genericName(type), this.configuredName(service));
    return service;
  }

  /** What the Home app calls a service that has no name of its own. */
  private genericName({ UUID }: ServiceType): string {
    const { Service: S } = this.platform;
    const names: [ServiceType, string][] = [
      [S.HumidifierDehumidifier, 'Humidifier-Dehumidifier'], [S.Switch, 'Switch'], [S.HumiditySensor, 'Humidity Sensor'],
      [S.TemperatureSensor, 'Temperature Sensor'], [S.LeakSensor, 'Leak Sensor'], [S.ContactSensor, 'Contact Sensor'],
      [S.FilterMaintenance, 'Filter Maintenance'],
    ];
    return names.find(([type]) => type.UUID === UUID)![1];
  }

  /** Without ConfiguredName the Home app and Siri make up a name of their own. */
  private configuredName(service: Service): Characteristic {
    const { ConfiguredName } = this.platform.Characteristic;
    if (!service.testCharacteristic(ConfiguredName)) {
      service.addOptionalCharacteristic(ConfiguredName);
    }
    return service.getCharacteristic(ConfiguredName);
  }

  private bind(
    service: Service,
    type: CharacteristicType,
    read: (state: DehumidifierState) => CharacteristicValue | undefined,
    write?: (value: CharacteristicValue) => Change,
  ): void {
    const characteristic = service.getCharacteristic(type);
    characteristic.onGet(() => {
      const value = this.controller.available ? read(this.controller.state) : undefined;
      if (value === undefined) {
        throw this.notReachable();
      }
      return value;
    });
    if (write) {
      characteristic.onSet(async (value) => {
        if (!this.controller.available) {
          throw this.notReachable();
        }
        await this.request(write(value));
      });
    }
    this.updaters.push(() => {
      const value = this.controller.available ? read(this.controller.state) : undefined;
      characteristic.updateValue(value ?? this.notReachable());
    });
  }

  /**
   * Tells HomeKit whether the unit did it. If that takes longer than HomeKit wants to wait, the unit is connected but slow: then
   * the outcome follows as an update, which shows the unit's real state again if it failed.
   */
  private async request(change: Change): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const slow = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ANSWER_MS);
    });
    const outcome = await Promise.race([this.controller.request(change), slow]);
    clearTimeout(timer);
    if (outcome === 'refused') {
      const { HapStatusError, HAPStatus } = this.platform.api.hap;
      throw new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
    }
    if (outcome === 'failed') {
      throw this.notReachable();
    }
  }

  private notReachable(): Error {
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }
}
