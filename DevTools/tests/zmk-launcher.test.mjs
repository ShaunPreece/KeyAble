// Checks how a keymap is read out of a ZMK board's shipped firmware, on a small image built
// here, and that a firmware file which does not match Launcher's definition is refused. Also
// how layer roles are read from a ZMK keymap. Run with `npm test` in DevTools.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findBindings, findTransform, readDefinition } from '../zmk-launcher.mjs';
import { layerRoles } from '../zmk-source.mjs';

const BASE = 0x00119318;
const KEY_PRESS = 'key_press', MO = 'momentary_layer';
const QWERTY = [0x14, 0x1A, 0x08, 0x15, 0x17, 0x1C].map(u => [KEY_PRESS, 0x070000 | u]);

// An image holding the behavior names, a transform and then the bindings.
function image({ transform = [], bindings = [] }) {
  const names = Buffer.from(`junk\0${KEY_PRESS}\0${MO}\0`.padEnd(64, '\0'), 'latin1');
  const words = [...transform, 0xFFFFFFFF,
    ...bindings.flatMap(([dev, p1]) => [BASE + names.indexOf(`${dev}\0`), p1, 0]), 0xFFFFFFFF, 0, 0];
  const data = Buffer.alloc(words.length * 4);
  words.forEach((w, i) => data.writeUInt32LE(w, i * 4));
  return Buffer.concat([names, data]);
}

test('the bindings are found from the top letter row, to both ends of the keymap', () => {
  const bindings = [[MO, 3], ...QWERTY, [MO, 1], ...QWERTY, [KEY_PRESS, 0x070004]];
  const found = findBindings(image({ bindings }));
  assert.deepEqual(found.map(b => [b.dev, b.p1]), bindings);
});

test('firmware with no keymap throws', () => {
  assert.throws(() => findBindings(image({ bindings: [[MO, 1]] })), /no keymap/);
});

// Two rows of three with no key at (0,1), then the switch row.
const definition = { rows: 2, cols: 3, positions: new Set(['0,0', '0,2', '1,0', '1,1', '1,2']) };

test('the transform gives every key position, then the switches', () => {
  const transform = [2, 0, 1, 3, 4, 5, 6, 7, 0];
  assert.deepEqual(findTransform(image({ transform }), definition), [[0, 2], [0, 0], [1, 0], [1, 1], [1, 2], [2, 0], [2, 1]]);
});

test('a transform whose keys are not the ones in the definition throws', () => {
  assert.throws(() => findTransform(image({ transform: [2, 1, 0, 3, 4, 5, 6, 7, 0] }), definition), /0 transforms/);
});

test('a definition for another board is refused', () => {
  assert.throws(() => readDefinition({ vendorProductId: 0x343407B1 }, 0x07B0), /not 0x07B0/);
});

// ---- Layer roles: a Mac layer whose switch opens the Windows layer, then its Fn keys ----
const T = { v: { QK_MOMENTARY: 0x5220 } };
const mo = layer => 0x5220 | layer;
const roles = (win, layers) => layerRoles([{ keys: [{ dev: MO, p1: win }] }], [[5, 0]], 5, layers, T);

test('one Fn key per layout gives four roles, and two give six with Fn first', () => {
  assert.deepEqual(roles(2, [{ a: mo(1) }, {}, { a: mo(3) }, {}]), { mac: 0, win: 2, macFn: 1, winFn: 3 });
  assert.deepEqual(roles(3, [{ a: mo(1), b: mo(2) }, {}, {}, { a: mo(4), b: mo(5) }, {}, {}]),
    { mac: 0, win: 3, macFn: 1, winFn: 4, macFn2: 2, winFn2: 5 });
});

test('layers that do not each have one role throw', () => {
  assert.throws(() => roles(3, [{ a: mo(1), b: mo(2) }, {}, {}, { a: mo(4) }, {}, {}]), /2 Fn layers and the Windows layer 1/);
  assert.throws(() => roles(2, [{ a: mo(1) }, {}, { a: mo(3) }, {}, {}]), /one role/);
  assert.throws(() => roles(2, [{ a: mo(1) }, {}, { a: mo(1) }, {}]), /one role/);
});
