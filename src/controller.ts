/**
 * Device state and verified commands.
 *
 * A change counts as done only when the unit itself reports the new value after it was sent. Until then HomeKit is shown
 * the requested value; if the unit never confirms it, HomeKit goes back to what the unit really reports.
 *
 * Events: 'state' (anything shown in HomeKit may have changed).
 */

import { EventEmitter } from 'node:events';

import type { Connection } from './connection.js';
import type { DeviceLogger } from './logger.js';
import type { Model, ModeDefinition } from './model.js';
import type { Dps, DpValue } from './protocol/types.js';
import { decodeState, describe, encodeChange, lockedDp, normalMode, settingDps, type Change, type DehumidifierState } from './state.js';

export interface ControllerTimings {
  /** Changes made within this time are sent together (a slider being dragged, a scene). */
  collectMs: number;
  /** How long the unit gets to confirm before it is asked, and again before the change is resent. */
  confirmMs: number;
  /** How long a change waits for a lost connection to come back. */
  waitForConnectionMs: number;
  /** Shorter connection drops are not shown in HomeKit. */
  offlineGraceMs: number;
  /** After a mode change, before the unit has finished setting the mode's own target and fan speed. */
  modeSettleMs: number;
  /** After switching on, before a unit that ignores settings while off listens again. */
  powerSettleMs: number;
  /** After switching off, how long coming on again counts as the unit toggling instead of someone switching it on. */
  toggleBackMs: number;
  /** After switching on or off, how long the unit does not listen to the opposite. */
  powerPauseMs: number;
}

export const DEFAULT_CONTROLLER_TIMINGS: ControllerTimings = {
  collectMs: 300,
  confirmMs: 2_500,
  waitForConnectionMs: 2_400,
  offlineGraceMs: 30_000,
  modeSettleMs: 2_500,
  powerSettleMs: 2_000,
  toggleBackMs: 1_500,
  powerPauseMs: 200,
};

/** How often a change is sent before it is given up; also how many connections may be lost in a row while trying. */
const ATTEMPTS = 3;
/** Requests that keep coming in are not collected for longer than this many times `collectMs`. */
const MAX_COLLECT = 4;

/** What came of a request: the unit confirmed it, it cannot be done in the current mode, or the unit did not do it. */
export type Outcome = 'done' | 'refused' | 'failed';

interface ControllerEvents {
  state: [];
}

export class DehumidifierController extends EventEmitter<ControllerEvents> {
  private readonly timings: ControllerTimings;
  /** Data points a person can change; the rest are readings. */
  private readonly settings: ReadonlySet<string>;
  /** Last values reported by the unit. */
  private reported: Dps = {};
  /** Requested values the unit has not confirmed yet. */
  private readonly pending = new Map<string, DpValue>();
  /** How often each pending value has been sent without being confirmed. */
  private readonly attempts = new Map<string, number>();
  /** Who is waiting to hear what came of a request, and which data points are still open. */
  private readonly requests = new Set<{ open: Set<string>; resolve: (outcome: Outcome) => void }>();
  /** Settings changed while the unit was off, for units that ignore them then. Sent when it is switched on. */
  private readonly saved = new Map<string, DpValue>();
  /** What was sent last and is still unconfirmed. */
  private awaiting = new Map<string, DpValue>();
  /** What was confirmed since the last log line. */
  private confirmed: Dps = {};
  /** The unit has reported its full state at least once. */
  private known = false;
  /** ... and also since the connection was last set up, so `reported` can be relied on. */
  private fresh = false;
  private online = false;
  private stopped = false;
  private working = false;
  /** A change was requested that the work loop has not looked at yet. */
  private newRequest = false;
  /** The unit is on because of a request, and nobody has changed its power or mode by hand since. */
  private switchedOnByRequest = false;
  /** The last "on" or "off" that was sent, until it is known what came of it. */
  private powerSent?: boolean;
  /** The unit was asked for its state at a moment when the answer says what came of `powerSent`. */
  private asked = false;
  /** Since then an answer has come, but perhaps to an earlier question. */
  private answered = false;
  /** The last report may be older than the one before it: ask before switching on or off. */
  private doubtful = false;
  /** Until this time, coming on again means that the unit took "off" for a press of its button. */
  private togglesBackUntil = 0;
  /** Until this time the unit may not listen to the next "on" or "off". */
  private powerPausedUntil = 0;
  /** The pending mode was not requested, but added to keep the unit out of a mode that must not start from HomeKit. */
  private modeAdded = false;
  private unsafeLogged = false;
  private offlineTimer?: NodeJS.Timeout;
  /** Until these times the unit ignores settings (just switched on) or replaces target and fan speed (new mode). */
  private powerSettledAt = 0;
  private modeSettledAt = 0;
  private readonly wakeups = new Set<() => void>();

  constructor(
    private readonly model: Model,
    private readonly connection: Connection,
    private readonly log: DeviceLogger,
    timings: Partial<ControllerTimings> = {},
  ) {
    super();
    this.timings = { ...DEFAULT_CONTROLLER_TIMINGS, ...timings };
    this.settings = settingDps(model);
    connection.on('dps', (dps) => this.receive(dps));
    connection.on('ready', () => this.wake());
    connection.on('closed', (reason) => this.connectionLost(reason));
  }

  /** False until the unit has reported its state, and again once it has been away for longer than the grace time. */
  get available(): boolean {
    return this.online && this.known;
  }

  /** What HomeKit shows: the unit's own state with saved and unconfirmed changes on top. */
  get state(): DehumidifierState {
    return decodeState(this.model, { ...this.reported, ...Object.fromEntries(this.saved), ...Object.fromEntries(this.pending) });
  }

  private get isOn(): boolean {
    return this.reported[this.model.power] === true;
  }

  start(): void {
    this.startOfflineTimer('no answer');
    this.connection.start();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.offlineTimer);
    this.connection.stop();
    for (const { open } of [...this.requests]) {
      this.settle([...open], 'failed');
    }
    this.wake();
  }

  /**
   * Requests a change, which shows in `state` at once. Resolves when all of it is confirmed, kept for when the unit is on, or
   * replaced by a newer request, and as soon as a part of it fails. Never rejects.
   */
  request(change: Change): Promise<Outcome> {
    const dps = Object.keys(encodeChange(this.model, change));
    this.settle(dps, 'done');
    const outcome = dps.length
      ? new Promise<Outcome>((resolve) => this.requests.add({ open: new Set(dps), resolve }))
      : Promise.resolve<Outcome>('done');
    for (const [dp, value] of Object.entries(encodeChange(this.model, change))) {
      this.modeAdded &&= dp !== this.model.mode.dp;
      this.saved.delete(dp);
      this.pending.set(dp, value);
      this.attempts.delete(dp);
      // What was sent before does not count for the new request, even if the value is the same.
      this.awaiting.delete(dp);
    }
    this.emit('state');
    this.startWork();
    return outcome;
  }

  private settle(dps: string[], outcome: Outcome): void {
    for (const request of [...this.requests]) {
      const count = request.open.size;
      dps.forEach((dp) => request.open.delete(dp));
      if (request.open.size < count && (outcome !== 'done' || !request.open.size)) {
        this.requests.delete(request);
        request.resolve(outcome);
      }
    }
  }

  private startWork(): void {
    this.newRequest = true;
    this.connection.hurry();
    this.wake();
    if (!this.working && !this.stopped) {
      this.work().catch((err: unknown) => this.log.error(`Unexpected error while sending: ${String(err)}`));
    }
  }

  private receive(dps: Dps): void {
    const { power, humidity, mode, target } = this.model;
    const before = this.known ? this.state : undefined;
    const external: Dps = {};
    let toggledBack = false;
    if (power in dps && (dps[power] === this.powerSent || dps[power] === this.awaiting.get(power))) {
      // Also if the same was requested again in the meantime, so that it no longer counts as confirmed.
      this.switchedOnByRequest = dps[power] === true;
      this.togglesBackUntil = !this.switchedOnByRequest && this.model.repeatedPowerToggles ? performance.now() + this.timings.toggleBackMs : 0;
    }
    for (const [dp, value] of Object.entries(dps)) {
      if (this.awaiting.get(dp) === value) {
        // Confirmed. From here on a different value is a change made by someone else, not a reason to send it again.
        this.awaiting.delete(dp);
        this.confirmed[dp] = value;
        this.attempts.delete(dp);
        if (this.pending.get(dp) === value) {
          this.pending.delete(dp);
          this.settle([dp], 'done');
        }
      } else if (this.settings.has(dp) && this.reported[dp] !== value && !this.pending.has(dp)) {
        external[dp] = value;
        if (dp === power || dp === mode.dp) {
          this.switchedOnByRequest = false;
        }
        toggledBack ||= dp === power && value === true && performance.now() < this.togglesBackUntil;
      }
    }
    if (power in dps && this.reported[power] !== dps[power]) {
      this.powerPausedUntil = performance.now() + this.timings.powerPauseMs;
    }
    if (this.reported[power] === false && dps[power] === true && this.model.ignoresSettingsWhenOff) {
      this.powerSettledAt = performance.now() + this.timings.powerSettleMs;
    }
    if (mode.dp in this.reported && mode.dp in dps && this.reported[mode.dp] !== dps[mode.dp]) {
      this.modeSettledAt = performance.now() + this.timings.modeSettleMs;
    }
    this.reported = { ...this.reported, ...dps };
    // A push can arrive before the first full report; it says nothing about the rest.
    const full = [power, humidity, mode.dp, target.dp].every((dp) => dp in dps);
    const current = full && this.asked && this.connection.isUpToDate;
    if (dps[power] === this.powerSent || current || full && !this.fresh) {
      this.powerSent = undefined;
    }
    this.doubtful &&= !current && !(full && !this.fresh);
    this.answered ||= full;
    this.asked &&= !current;
    this.fresh ||= full;
    this.known ||= this.fresh;

    if (this.fresh) {
      clearTimeout(this.offlineTimer);
      this.offlineTimer = undefined;
      if (!this.online) {
        this.online = true;
        this.log.info(`${before ? 'Back online' : 'Connected'}: ${this.summary()}`);
      } else if (Object.keys(external).length) {
        this.log.info(`Changed by the unit, its buttons or its app: ${describe(this.model, external)}`);
      }
      this.logFaults(before, this.state);
      if (toggledBack) {
        // Someone used the button at the same moment. Off is the safe side. Ask first, in case this was an old report.
        this.togglesBackUntil = 0;
        this.doubtful = true;
        this.pending.set(power, false);
        this.startWork();
      }
      if (this.isOn && this.saved.size && this.pending.get(power) !== false) {
        this.restoreSaved();
        this.startWork();
      }
      this.unsafeLogged &&= this.isOn;
      if (!this.pending.has(mode.dp) && this.pending.get(power) !== false && this.switchOffIfUnsafe()) {
        this.startWork();
      }
      this.emit('state');
    }
    this.wake();
  }

  private summary(): string {
    const { power, humidity, temperature } = this.state;
    return [
      power ? 'on' : 'off',
      ...(humidity === undefined ? [] : [`${humidity} % humidity`]),
      ...(temperature === undefined ? [] : [`${temperature} °C`]),
    ].join(', ');
  }

  private logFaults(before: DehumidifierState | undefined, now: DehumidifierState): void {
    if (now.tankFull !== undefined && now.tankFull !== (before?.tankFull ?? false)) {
      this.log[now.tankFull ? 'warn' : 'info'](now.tankFull ? 'The water tank is full or missing' : 'The water tank is back in place');
    }
    if (now.cleanFilter && !before?.cleanFilter) {
      this.log.warn('The air filter needs cleaning');
    }
    for (const fault of now.faults.filter((f) => !before?.faults.includes(f))) {
      this.log.info(`The unit reports: ${fault}`);
    }
  }

  private connectionLost(reason: string): void {
    this.fresh = false;
    this.wake();
    if (this.online && !this.offlineTimer) {
      this.startOfflineTimer(reason);
    }
  }

  private startOfflineTimer(reason: string): void {
    this.offlineTimer = setTimeout(() => {
      this.offlineTimer = undefined;
      this.online = false;
      this.log.warn(`Not reachable (${reason}). Still trying.`);
      this.emit('state');
    }, this.timings.offlineGraceMs);
  }

  /**
   * Sends pending changes until each is confirmed or given up. Only one runs at a time. What to send is decided anew every
   * time, retries included: meanwhile someone may have used the unit.
   */
  private async work(): Promise<void> {
    this.working = true;
    let losses = 0;
    try {
      while (this.pending.size && !this.stopped) {
        await this.collect();
        // Decide only with an up-to-date report: someone may have used the unit while the connection was down.
        if (!await this.waitUntilKnown()) {
          this.giveUp([...this.pending.keys()], 'not reachable');
          break;
        }
        if (!await this.checkPower()) {
          continue;
        }
        this.newRequest = false;
        this.saveUntilOn();
        this.guardMode();
        this.refuseLocked();
        const batch = this.nextBatch();
        const { power } = this.model;
        if (power in batch && (this.powerSent !== undefined || this.reported[power] === batch[power])) {
          // Requested or reported since the check.
          continue;
        }
        if (Object.keys(batch).length) {
          const lost = await this.send(batch);
          losses = lost ? losses + 1 : 0;
          if (losses === ATTEMPTS) {
            this.giveUp([...this.pending.keys()], 'connection lost');
          }
        } else if (this.pending.size) {
          await this.until(() => this.newRequest || !this.canSend, this.nextHoldEnds());
        }
        this.logConfirmed();
        this.emit('state');
      }
    } finally {
      this.working = false;
      this.logConfirmed();
      this.emit('state');
    }
  }

  private async waitUntilKnown(): Promise<boolean> {
    const half = this.timings.waitForConnectionMs / 2;
    if (await this.until(() => this.canSend, half)) {
      return true;
    }
    // Perhaps connected, but the first answer was lost.
    this.connection.query();
    return this.until(() => this.canSend, half);
  }

  private get canSend(): boolean {
    return this.connection.isReady && this.fresh;
  }

  /** Waits until requests stop coming in, but not for long, and not at all to switch off. */
  private async collect(): Promise<void> {
    const end = performance.now() + MAX_COLLECT * this.timings.collectMs;
    const { power } = this.model;
    while (this.newRequest && !this.stopped && this.pending.get(power) !== false && performance.now() < end) {
      this.newRequest = false;
      await this.until(() => this.newRequest, this.timings.collectMs);
    }
    this.newRequest = false;
  }

  /**
   * "On" and "off" are sent only to a unit that is known to be in the other state, because some take a repeated one for a press
   * of the power button. So if one is still on its way, or nothing seems to have to change, the unit is asked first. Drops a
   * request that is already fulfilled. Returns false if it is not known yet what to send.
   */
  private async checkPower(): Promise<boolean> {
    const { power } = this.model;
    if (!this.pending.has(power)) {
      return true;
    }
    if (this.powerSent !== undefined) {
      await this.until(() => this.powerSent === undefined || !this.canSend, this.timings.confirmMs);
    }
    const pause = this.powerPausedUntil - performance.now();
    if (pause > 0 && this.reported[power] !== this.pending.get(power)) {
      await this.until(() => !this.canSend, pause);
    }
    const unsure = () => this.doubtful || this.powerSent !== undefined || this.reported[power] === this.pending.get(power);
    if (unsure()) {
      this.ask();
      await this.until(() => !this.asked || !unsure() || !this.canSend, this.timings.confirmMs);
    }
    if (this.stopped || !this.canSend) {
      return false;
    }
    if (this.asked && this.answered) {
      // Nothing more has come for a while, so that was the answer.
      this.connection.forgetQueries();
      this.asked = false;
      this.doubtful = false;
      this.powerSent = undefined;
    }
    if (this.asked && unsure()) {
      const attempts = (this.attempts.get(power) ?? 0) + 1;
      this.attempts.set(power, attempts);
      if (attempts >= ATTEMPTS) {
        this.giveUp([power], 'the unit does not answer');
      }
      return false;
    }
    if (this.reported[power] === this.pending.get(power)) {
      this.pending.delete(power);
      this.attempts.delete(power);
      this.settle([power], 'done');
      this.log.debug(`Already ${this.isOn ? 'on' : 'off'}: nothing sent`);
      if (this.isOn && this.lastMode?.neverResume) {
        this.addSafeMode();
      }
    }
    return true;
  }

  private ask(): void {
    this.asked = true;
    this.answered = false;
    this.connection.query();
  }

  /** Until when a setting must wait, because the unit would ignore or replace it. */
  private heldUntil(dp: string): number {
    const { power, target, fan } = this.model;
    if (dp === power) {
      return 0;
    }
    return dp === target.dp || dp === fan?.dp ? Math.max(this.powerSettledAt, this.modeSettledAt) : this.powerSettledAt;
  }

  private nextHoldEnds(): number {
    return Math.max(1, Math.min(...[...this.pending.keys()].map((dp) => this.heldUntil(dp))) - performance.now());
  }

  /**
   * What to send next; empty if everything has to wait. "Off" goes first and alone, so that nothing can delay it. A mode goes
   * before the other settings, because the unit replaces its target and fan speed when the mode changes.
   */
  private nextBatch(): Dps {
    const { power, mode } = this.model;
    const all = Object.fromEntries(this.pending);
    if (all[power] === false) {
      return { [power]: false };
    }
    if (all[power] === true && (mode.dp in all || this.model.ignoresSettingsWhenOff)) {
      return { [power]: true, ...(mode.dp in all && { [mode.dp]: all[mode.dp] }) };
    }
    const now = performance.now();
    if (mode.dp in all && this.heldUntil(mode.dp) <= now) {
      return { [mode.dp]: all[mode.dp] };
    }
    return mode.dp in all ? {} : Object.fromEntries(Object.entries(all).filter(([dp]) => this.heldUntil(dp) <= now));
  }

  /**
   * Sends a batch once and waits for the unit to report it. What is not confirmed stays pending, until it has been sent too
   * often. Stops waiting when something new is requested or the connection is lost. Returns whether the connection was lost.
   */
  private async send(batch: Dps): Promise<boolean> {
    const { power } = this.model;
    const interrupted = () => this.newRequest && !(batch[power] === false && this.pending.get(power) === false);
    const settled = () => !this.awaiting.size || interrupted() || !this.canSend;
    this.awaiting = new Map(Object.entries(batch));
    if (power in batch) {
      this.powerSent = batch[power] === true;
      this.asked = false;
    }
    this.connection.control(batch);
    if ([...this.awaiting].some(([dp, value]) => this.reported[dp] === value)) {
      // The unit does not announce values that stay the same.
      this.connection.query();
    }
    if (!await this.until(settled, this.timings.confirmMs)) {
      this.ask();
      await this.until(settled, this.timings.confirmMs);
    }
    if (this.stopped || !this.awaiting.size || interrupted()) {
      return false;
    }
    if (!this.canSend) {
      return true;
    }
    for (const dp of this.awaiting.keys()) {
      this.attempts.set(dp, (this.attempts.get(dp) ?? 0) + 1);
    }
    const refused = [...this.awaiting.keys()].filter((dp) => this.attempts.get(dp) === ATTEMPTS);
    this.giveUp(refused, 'the unit did not accept it');
    if (refused.includes(this.model.mode.dp)) {
      this.switchOffIfUnsafe();
    }
    return false;
  }

  private giveUp(dps: string[], reason: string): void {
    if (!dps.length || this.stopped) {
      return;
    }
    this.logConfirmed();
    const changes = Object.fromEntries([...this.pending].filter(([dp]) => dps.includes(dp)));
    for (const dp of dps) {
      this.pending.delete(dp);
      this.attempts.delete(dp);
      this.awaiting.delete(dp);
    }
    this.settle(dps, 'failed');
    if (this.asked) {
      // The unit has not answered since, so what was sent may still be on its way.
      this.connection.reset(reason);
    }
    if (Object.keys(changes).length) {
      this.log.warn(`Could not set: ${describe(this.model, changes)} (${reason})`);
    }
  }

  /** A last resort: the unit was switched on by a request, but refuses to leave a mode that must not start from HomeKit. */
  private switchOffIfUnsafe(): boolean {
    if (!this.isOn || !this.switchedOnByRequest || !this.lastMode?.neverResume) {
      return false;
    }
    if (!this.unsafeLogged) {
      this.unsafeLogged = true;
      this.log.warn(`Switching off again: the unit stays in ${this.lastMode.name.toLowerCase()} mode`);
    }
    this.pending.set(this.model.power, false);
    return true;
  }

  private logConfirmed(): void {
    if (Object.keys(this.confirmed).length) {
      this.log.info(`Set: ${describe(this.model, this.confirmed)}`);
      this.confirmed = {};
    }
  }

  /** Units that ignore settings while they are off get them when they are switched on. */
  private saveUntilOn(): void {
    const { power, mode, ignoresSettingsWhenOff } = this.model;
    if (!ignoresSettingsWhenOff || this.isOn) {
      return;
    }
    if (this.pending.get(power) === true) {
      this.restoreSaved();
      return;
    }
    if (this.modeAdded) {
      this.pending.delete(mode.dp);
      this.attempts.delete(mode.dp);
      this.modeAdded = false;
    }
    const settings = [...this.pending].filter(([dp]) => dp !== power);
    for (const [dp, value] of settings) {
      this.pending.delete(dp);
      this.attempts.delete(dp);
      this.saved.set(dp, value);
    }
    this.settle(settings.map(([dp]) => dp), 'done');
    if (settings.length) {
      this.log.info(`Saved until the unit is switched on: ${describe(this.model, Object.fromEntries(settings))}`);
    }
  }

  private restoreSaved(): void {
    for (const [dp, value] of this.saved) {
      if (!this.pending.has(dp)) {
        this.pending.set(dp, value);
      }
    }
    this.saved.clear();
  }

  /** The mode the unit reported last. */
  private get lastMode(): ModeDefinition | undefined {
    const { dp, modes } = this.model.mode;
    return modes.find(({ value }) => value === this.reported[dp]);
  }

  /**
   * Units resume the mode they were last used in. If that could be one that must not start from HomeKit (a heater), every "on"
   * carries a mode. What the unit reported last is no reason to leave it out: someone may be using its buttons right now.
   */
  private guardMode(): void {
    const { power, mode } = this.model;
    if (this.pending.get(power) === true && mode.modes.some((m) => m.neverResume)) {
      this.addSafeMode();
    }
  }

  /** The mode the unit was in, if that is a safe one, unless another was requested. */
  private addSafeMode(): void {
    const { dp } = this.model.mode;
    if (!this.pending.has(dp)) {
      const last = this.lastMode;
      this.pending.set(dp, (last && !last.neverResume ? last : normalMode(this.model)).value);
      this.modeAdded = true;
    }
  }

  /** Turns down changes that the unit is known to ignore in its current or requested mode, instead of retrying them in vain. */
  private refuseLocked(): void {
    const { mode } = this.state;
    for (const setting of mode.locked ?? []) {
      const dp = lockedDp(this.model, setting);
      if (dp !== undefined && this.pending.delete(dp)) {
        this.settle([dp], 'refused');
        this.log.info(`The ${setting === 'target' ? 'target humidity' : 'fan speed'} cannot be changed in ${mode.name.toLowerCase()} mode`);
      }
    }
  }

  /** Waits for a condition, checked whenever something happens. Returns whether it was met in time. */
  private until(condition: () => boolean, timeoutMs: number): Promise<boolean> {
    if (condition() || this.stopped) {
      return Promise.resolve(condition());
    }
    return new Promise((resolve) => {
      const waiter: { check: () => void; timer?: NodeJS.Timeout } = { check: () => undefined };
      const finish = () => {
        clearTimeout(waiter.timer);
        this.wakeups.delete(waiter.check);
        resolve(condition());
      };
      waiter.check = () => {
        if (condition() || this.stopped) {
          finish();
        }
      };
      waiter.timer = setTimeout(finish, timeoutMs);
      this.wakeups.add(waiter.check);
    });
  }

  private wake(): void {
    for (const check of [...this.wakeups]) {
      check();
    }
  }
}
