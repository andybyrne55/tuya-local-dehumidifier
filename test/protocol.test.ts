import assert from 'node:assert/strict';
import { test } from 'node:test';

import { validateDevice } from '../src/config.js';
import { FrameSplitter } from '../src/protocol/splitter.js';
import { Command33, encodeFrame33, FRAME_33, Session33 } from '../src/protocol/v33.js';
import { Command35, decodeFrame35, encodeFrame35, FRAME_35, parsePayload35 } from '../src/protocol/v35.js';
import { clampTarget, decodeState, encodeChange, isDrying, percentToSpeed, speedToPercent } from '../src/state.js';
import { ELECTRIQ, OMNIDRY } from './models.js';

const key = Buffer.from('0123456789abcdef');
const frame = (text: string) => encodeFrame35({ sequence: 7, command: Command35.STATUS, payload: Buffer.from(text) }, key);

// Reported by a real OmniDry 20L.
const REAL = {
  '1': true, '2': 60, '4': 'low', '5': 'Sleep', '6': 57, '7': 14, '10': false, '16': false, '17': 'cancel', '19': 0,
  '20': false, '23': 0, '24': 'c', '102': 0, '104': 4,
};

test('3.5: a frame survives a round trip; a wrong key or altered byte is rejected', () => {
  const encoded = frame('hello');
  const decoded = decodeFrame35(encoded, key);
  assert.equal(decoded.payload.toString(), 'hello');
  assert.equal(decoded.sequence, 7);
  assert.throws(() => decodeFrame35(encoded, Buffer.from('fedcba9876543210')));
  encoded[32] ^= 1;
  assert.throws(() => decodeFrame35(encoded, key));
});

test('frames are found in split, merged and dirty streams', () => {
  const stream35 = Buffer.concat([Buffer.from('noise'), frame('one'), frame('two'), Buffer.from('00006699ffff', 'hex'), frame('three')]);
  const f33 = (text: string) => encodeFrame33(1, Command33.STATUS, Buffer.from(text));
  const stream33 = Buffer.concat([Buffer.from('noise'), f33('one'), f33('two'), Buffer.from('000055aaffff', 'hex'), f33('three')]);
  for (const size of [1, 7, 50, 1000]) {
    const read = (format: typeof FRAME_35, stream: Buffer, text: (f: Buffer) => string) => {
      const splitter = new FrameSplitter(format);
      const found: string[] = [];
      for (let i = 0; i < stream.length; i += size) {
        found.push(...splitter.push(stream.subarray(i, i + size)).map(text));
      }
      return found;
    };
    assert.deepEqual(read(FRAME_35, stream35, (f) => decodeFrame35(f, key).payload.toString()), ['one', 'two', 'three'], `3.5, chunks of ${size}`);
    assert.deepEqual(read(FRAME_33, stream33, (f) => f.subarray(16, -8).toString()), ['one', 'two', 'three'], `3.3, chunks of ${size}`);
  }
});

test('3.5: data points are read from every message form, and acks hold none', () => {
  const ok = Buffer.alloc(4);
  assert.deepEqual(parsePayload35(Buffer.from('{"dps":{"2":55}}')), { '2': 55 });
  assert.deepEqual(parsePayload35(Buffer.concat([ok, Buffer.from('{"dps":{"2":55}}')])), { '2': 55 });
  // Seen on a real unit: the header's counter bytes happened to contain a "{".
  const header = Buffer.from('332e350000000000007b0000000100', 'hex');
  const push = Buffer.concat([ok, header, Buffer.from('{"protocol":4,"t":1,"data":{"dps":{"5":"Auto"}}}')]);
  assert.deepEqual(parsePayload35(push), { '5': 'Auto' });
  for (const other of [ok, Buffer.alloc(0), Buffer.from('json obj data unvalid'), Buffer.from('{broken'), Buffer.from('null'), Buffer.from('{"dps":[1]}')]) {
    assert.equal(parsePayload35(other), undefined);
  }
});

test('3.3: a reply captured from a real unit format is read, and damage is noticed', () => {
  const session = new Session33(key, 'id');
  const text = encodeFrame33(1, Command33.QUERY, Buffer.concat([Buffer.alloc(4), Buffer.from('json obj data unvalid')]));
  assert.deepEqual(session.receive(text).map((e) => e.type), ['other']);
  const damaged = encodeFrame33(1, Command33.STATUS, Buffer.alloc(16));
  damaged[20] ^= 1;
  assert.deepEqual(session.receive(damaged), [{ type: 'other', text: 'a damaged frame' }]);
});

test('a real report is understood', () => {
  const { mode, ...rest } = decodeState(OMNIDRY, REAL);
  assert.equal(mode.name, 'Night');
  assert.deepEqual(rest, {
    power: true, target: 60, fan: 0, humidity: 57, temperature: 14, locked: false, swing: undefined,
    options: {}, tankFull: false, cleanFilter: false, faults: [],
  });
  const faulty = decodeState(OMNIDRY, { ...REAL, '19': 1 | 2 | 64 });
  assert.equal(faulty.tankFull, true);
  assert.equal(faulty.cleanFilter, true);
  assert.deepEqual(faulty.faults, ['coil defrosting']);
});

test('drying is derived from mode, humidity and tank', () => {
  const state = { ...decodeState(OMNIDRY, REAL), humidity: 61 };
  const laundry = OMNIDRY.mode.modes[1];
  assert.equal(isDrying(state), true);
  assert.equal(isDrying({ ...state, humidity: 60 }), false);
  assert.equal(isDrying({ ...state, humidity: 40, mode: laundry }), true);
  assert.equal(isDrying({ ...state, tankFull: true }), false);
  assert.equal(isDrying({ ...state, power: false }), false);
  assert.equal(isDrying(decodeState(ELECTRIQ, { '1': true, '2': 40, '5': 'Fan', '6': 90 })), false);
});

test('changes are encoded within the range the unit accepts', () => {
  assert.deepEqual([0, 32, 33, 57, 100].map((p) => clampTarget(OMNIDRY, p)), [30, 30, 35, 55, 80]);
  assert.equal(clampTarget(ELECTRIQ, 0), 35);
  const change = { power: true, mode: OMNIDRY.mode.modes[2], fan: 1, target: 100, locked: true, swing: true };
  assert.deepEqual(encodeChange(OMNIDRY, change), { '1': true, '2': 80, '4': 'high', '5': 'Sleep', '16': true });
});

test('fan speeds map to percentages and back', () => {
  for (const speeds of [2, 3, 4, 6]) {
    for (let i = 0; i < speeds; i++) {
      assert.equal(percentToSpeed(speeds, speedToPercent(speeds, i)), i);
    }
  }
  assert.deepEqual([1, 50, 51, 100].map((p) => percentToSpeed(2, p)), [0, 0, 0, 1]);
});

test('config: required settings, defaults and bad values', () => {
  const one = { omnidry: OMNIDRY };
  const two = { omnidry: OMNIDRY, electriq: ELECTRIQ };
  const good = { name: 'D', ip: '192.168.1.50', deviceId: 'x', localKey: '0123456789abcdef' };
  const { config } = validateDevice(good, one);
  assert.equal(config?.model, OMNIDRY);
  assert.equal(config?.tankAlert, 'leak');
  assert.deepEqual([...config!.shownSwitches], ['laundrySwitch', 'nightSwitch']);
  assert.deepEqual([...validateDevice({ ...good, laundrySwitch: false }, one).config!.shownSwitches], ['nightSwitch']);
  assert.equal(validateDevice({ ...good, localKey: ' 0123456789abcdef ' }, one).config?.localKey, '0123456789abcdef');
  for (const bad of [{ localKey: 'short' }, { ip: 'nope' }, { model: 'toString' }, { model: 7 }, { name: '' }]) {
    assert.equal(validateDevice({ ...good, ...bad }, one).config, undefined);
  }
  assert.equal(validateDevice({}, one).errors.length, 4);
  assert.equal(validateDevice(null, one).config, undefined);
  const odd = validateDevice({ ...good, tankAlert: 'siren', debug: 'yes' }, one);
  assert.equal(odd.warnings.length, 2);
  assert.equal(odd.config?.debug, false);
  // A plugin that gets a second model: entries without one keep meaning the first.
  assert.equal(validateDevice(good, two).config?.model, OMNIDRY);
  const { shownSwitches } = validateDevice({ ...good, model: 'electriq', uvLightSwitch: true }, two).config!;
  assert.deepEqual([...shownSwitches], ['autoSwitch', 'fanOnlySwitch', 'uvLightSwitch']);
});
