/**
 * Keeps the names of an accessory's services.
 *
 * Shortly after an accessory is added, the Home app writes generic names ("Switch", "Switch 2") over the ones the plugin gave,
 * and Siri then no longer finds the accessory by its name. Such names are put back; names chosen by a person are kept. They are
 * told apart in two ways: a person does not call a switch "Switch 2", and a person renames one thing at a time, while the Home
 * app writes many names at once. Only the second works in languages other than English, so there a generic name that comes alone
 * is taken for a person's choice.
 */

import type { Characteristic } from 'homebridge';

/** Names written within this time of each other belong together. */
const DEFAULT_BURST_MS = 3_000;
const BURST_SIZE = 3;
/** Give in when the Home app insists: no more than this many times in a row within an hour of each other. */
const MAX_RESTORES = 5;
const FORGET_RESTORES_MS = 3_600_000;

interface NamedService {
  given: string;
  /** What the Home app calls a service of this type. */
  generic: string;
  current: string;
  characteristic: Characteristic;
}

export class NameKeeper {
  private readonly services = new Map<string, NamedService>();
  private written = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private restores = 0;
  private lastRestore = 0;

  /**
   * @param chosen names chosen by the user, by service; stored with the accessory and changed here
   * @param mainKey the service that carries the name of the whole accessory
   * @param changed called when names changed; `restored` tells whether generic names were replaced
   */
  constructor(
    private readonly chosen: Record<string, string>,
    private readonly mainKey: string,
    private readonly changed: (restored: boolean) => void,
    private readonly burstMs = DEFAULT_BURST_MS,
  ) {}

  add(key: string, given: string, generic: string, characteristic: Characteristic): void {
    const current = this.chosen[key] ?? given;
    this.services.set(key, { given, generic, current, characteristic });
    characteristic.updateValue(current);
    characteristic.onSet((value) => {
      this.written.set(key, String(value).trim());
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.settle(), this.burstMs);
    });
  }

  /** Handles what was written last right away. */
  stop(): void {
    clearTimeout(this.timer);
    this.settle();
  }

  private settle(): void {
    // The Home app may send names that did not change along with one that did.
    const written = [...this.written].filter(([key, name]) => name !== this.services.get(key)!.current);
    this.written.clear();
    if (!written.length) {
      return;
    }
    const isGeneric = ([key, name]: [string, string]) => {
      const { generic } = this.services.get(key)!;
      return name === '' || name.startsWith(generic) && /^( \d+)?$/.test(name.slice(generic.length));
    };
    const burst = written.length >= BURST_SIZE;
    const automatic = written.filter((entry) => burst || isGeneric(entry));
    for (const [key, name] of written.filter((entry) => !automatic.includes(entry))) {
      this.choose(key, name);
    }
    // When the user renames the accessory, the Home app may rename the services that have its name in theirs along with it.
    const main = automatic.find(([key]) => key === this.mainKey)?.[1];
    if (main && automatic.some(([key, name]) => key !== this.mainKey && name.startsWith(main))) {
      this.choose(this.mainKey, main);
    }
    this.changed(automatic.length > 0 && this.restore());
  }

  private restore(): boolean {
    const now = performance.now();
    this.restores = now - this.lastRestore > FORGET_RESTORES_MS ? 1 : this.restores + 1;
    this.lastRestore = now;
    if (this.restores > MAX_RESTORES) {
      return false;
    }
    for (const service of this.services.values()) {
      service.characteristic.updateValue(service.current);
    }
    return true;
  }

  private choose(key: string, name: string): void {
    const service = this.services.get(key)!;
    if (name === service.given) {
      delete this.chosen[key];
    } else {
      this.chosen[key] = name;
    }
    service.current = name;
  }
}
