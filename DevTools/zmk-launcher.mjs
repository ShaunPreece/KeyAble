#!/usr/bin/env node
// Layouts and factory keymaps for ZMK boards that are in neither of Keychron's ZMK
// branches nor on its firmware pages, read from the two files Keychron Launcher downloads
// for a board (the B11 Pro):
// - its definition, static/device/<id>/json/v3.json: the matrix size and every key's
//   matrix position, but no keycodes;
// - its firmware, a plain Realtek .bin, listed by vapi/v2/firmware/<id>.
// <id> is the vendor and product ID as one decimal number.
//
// Three things in the firmware give the keymap:
// - the bindings: { const char *behavior name, uint32 param1, uint32 param2 } per key
//   position, layer after layer, as in the B Pro firmware (zmk-firmware.mjs);
// - the matrix transform: a uint32 per matrix cell, row by row, holding the key position
//   plus 1, or 0 where there is no key. The row after the definition's last one holds the
//   slide switches;
// - the strings the behavior names point at, which also give the load address.
// The transform must have a key at exactly the definition's positions, so the firmware and
// Launcher have to agree before anything is read. Bindings are translated as on the Ultra 8K
// boards (zmk-source.mjs), whose ZMK branch uses the same behavior names and keycodes, with
// the differences in launcherTranslator. A binding with no known keycode stops the board.
//
// Usage:
//   node DevTools/zmk-launcher.mjs fetch <pid>
//     downloads the board's definition and newest firmware
//   node DevTools/zmk-launcher.mjs list
//     every board downloaded, or why it cannot be decoded
//   node DevTools/zmk-launcher.mjs show <pid>
//     the decoded layers by matrix position
//   node DevTools/zmk-launcher.mjs entry <pid> <layoutId>
//     prints a KEYCHRON_LAYOUTS entry for the board
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { ROOT, appTables, hex, renderLayoutEntry } from './keyboard-sources.mjs';
import { imagePids } from './zmk-firmware.mjs';
import { keyCode, layerRoles, translator, ultraLayout } from './zmk-source.mjs';
import { linkedFileName, runAsCommand } from './firmware-files.mjs';

// One folder per board, named by its product ID, holding v3.json and one .bin.
const BOARDS_DIR = path.join(ROOT, 'ProjectAssets', 'keychron-firmware-bin', 'zmk-launcher');
const LAUNCHER_URL = 'https://launcher.keychron.com';
const launcherId = pid => 0x3434 * 0x10000 + pid;
const boardDir = pid => path.join(BOARDS_DIR, hex(pid));

// The matrix positions in a definition: { name, rows, cols, positions: Set of "row,col" }.
export function readDefinition(json, pid) {
  if (json.vendorProductId !== launcherId(pid)) throw new Error(`the definition is for ${json.vendorProductId}, not ${hex(pid)}`);
  if (json.layouts.keys.some(k => k.ei !== undefined)) throw new Error('the definition has a knob, which this script does not read');
  const positions = new Set(json.layouts.keys.filter(k => !k.d).map(k => `${k.row},${k.col}`));
  return { name: json.name, rows: json.matrix.rows, cols: json.matrix.cols, positions };
}

// The name of the behavior a binding points at, or null when it does not point at one.
function behaviorName(image, base, pointer) {
  const at = pointer - base;
  if (at < 0 || at >= image.length) return null;
  const end = image.indexOf(0, at);
  const name = image.toString('latin1', at, end);
  return /^[a-z][a-z0-9_]{1,30}$/.test(name) ? name : null;
}

// Every binding in the keymap, in order. The top letter row finds it: Q W E R T Y as
// key presses in consecutive bindings. Those point at the string "key_press", and each
// place that string occurs gives a possible load address; the right one makes the longest
// run of bindings that all name a behavior.
export function findBindings(image) {
  const SIZE = 12;
  const word = o => image.readUInt32LE(o);
  const qwerty = [0x14, 0x1A, 0x08, 0x15, 0x17, 0x1C].map(usage => 0x070000 | usage);
  let best = [];
  for (let o = 0; o + qwerty.length * SIZE <= image.length; o += 4) {
    if (!qwerty.every((p1, i) => word(o + i * SIZE + 4) === p1 && word(o + i * SIZE) === word(o))) continue;
    for (let s = image.indexOf('key_press\0'); s >= 0; s = image.indexOf('key_press\0', s + 1)) {
      const base = word(o) - s;
      const names = at => (at >= 0 && at + SIZE <= image.length ? behaviorName(image, base, word(at)) : null);
      let start = o, end = o;
      while (names(start - SIZE)) start -= SIZE;
      while (names(end)) end += SIZE;
      if ((end - start) / SIZE <= best.length) continue;
      best = [];
      for (let at = start; at < end; at += SIZE) best.push({ dev: names(at), p1: word(at + 4), p2: word(at + 8) });
    }
  }
  if (!best.length) throw new Error('no keymap found in the firmware');
  return best;
}

// The [row, col] of every key position, from the transform whose keys are exactly the
// definition's. The switch row's cells continue it.
export function findTransform(image, { rows, cols, positions }) {
  const cells = rows * cols;
  const at = (o, i) => image.readUInt32LE(o + i * 4);
  const wanted = Array.from({ length: cells }, (_, i) => positions.has(`${Math.floor(i / cols)},${i % cols}`));
  const found = [];
  for (let o = 0; o + (cells + cols) * 4 <= image.length; o += 4) {
    if (!wanted.every((key, i) => (at(o, i) !== 0) === key)) continue;
    const out = [];
    for (let i = 0; i < cells + cols; i++) {
      const position = at(o, i);
      if (position && position <= cells + cols && !out[position - 1]) out[position - 1] = [Math.floor(i / cols), i % cols];
    }
    // Every position once, with no gap, and none beyond what the cells hold.
    if (out.length >= positions.size && !out.includes(undefined)) found.push(out);
  }
  if (found.length !== 1) throw new Error(`${found.length} transforms in the firmware match the definition, not 1`);
  return found[0];
}

// The Ultra 8K translation with the two rules the B11 Pro's firmware adds to it:
// - consumer 0x19E, the Mac screen lock, is MAC_SCRN_LOCK;
// - user_custom 0xF000, the Windows key lock, is QK_MAGIC_TOGGLE_GUI.
function launcherTranslator() {
  const T = translator(new Set());
  return {
    ...T,
    consumer:   new Map([...T.consumer, [0x19E, T.v.MAC_SCRN_LOCK]]),
    userCustom: new Map([...T.userCustom, [0xF000, T.v.QK_MAGIC_TOGGLE_GUI]]),
  };
}

// One board, in the form zmkLayout takes, plus { name, file, encoders, via }: `via` is the
// definition as verify-keyboards.mjs compares it.
export function decodeBoard(pid, definition, image, file) {
  if (!imagePids(image).includes(pid)) throw new Error(`${file} is not firmware for ${hex(pid)}`);
  const def = readDefinition(definition, pid);
  const T = launcherTranslator();
  const positions = findTransform(image, def);
  const bindings = findBindings(image);
  const count = positions.length;
  if (bindings.length % count) throw new Error(`${bindings.length} bindings do not divide into layers of ${count} positions`);
  const kmLayers = Array.from({ length: bindings.length / count }, (_, l) => ({ keys: bindings.slice(l * count, (l + 1) * count) }));
  const keys = positions.map(([row, col], pos) => ({ row, col, pos })).filter(k => k.row < def.rows);
  const unmapped = [];
  const layers = kmLayers.map((layer, l) => Object.fromEntries(keys.map(k => {
    const binding = layer.keys[k.pos];
    const code = keyCode(binding, T);
    if (code === 0 && binding.dev !== 'none') unmapped.push(`layer ${l} (${k.row},${k.col}): ${binding.dev} 0x${binding.p1.toString(16)}`);
    return [`${k.row},${k.col}`, code];
  })));
  if (unmapped.length) throw new Error(`no known keycode for ${unmapped.join('; ')}`);
  return {
    pid, name: def.name, file, rows: def.rows, cols: def.cols, positions, keys, layers, knob: null, options: [],
    encoders: layers.map(() => []),
    roles: layerRoles(kmLayers, positions, def.rows, layers, T),
    via: { source: `${LAUNCHER_URL}/static/device/${launcherId(pid)}/json/v3.json`, keys: def.positions, knobs: 0 },
  };
}

// Every downloaded board, as decodeBoard gives it or as { pid, error }.
export function launcherBoards() {
  if (!existsSync(BOARDS_DIR)) return [];
  return readdirSync(BOARDS_DIR).filter(d => /^0x[0-9A-F]{4}$/.test(d)).sort().map(d => {
    const pid = Number(d);
    try {
      const bins = readdirSync(boardDir(pid)).filter(f => f.endsWith('.bin'));
      if (bins.length !== 1) throw new Error(`${bins.length} firmware files in ${d}, not 1`);
      const definition = JSON.parse(readFileSync(path.join(boardDir(pid), 'v3.json'), 'utf8'));
      return decodeBoard(pid, definition, readFileSync(path.join(boardDir(pid), bins[0])), bins[0]);
    } catch (err) {
      return { pid, error: err.message };
    }
  });
}

function board(pid) {
  const b = launcherBoards().find(x => x.pid === pid);
  if (!b) throw new Error(`${hex(pid)}: not downloaded; run fetch first`);
  if (b.error) throw new Error(`${hex(pid)}: ${b.error}`);
  return b;
}

// ---- Commands ----
async function get(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res;
}

async function fetchBoard(pid) {
  const definition = await (await get(`${LAUNCHER_URL}/static/device/${launcherId(pid)}/json/v3.json`)).text();
  readDefinition(JSON.parse(definition), pid);
  const { data } = await (await get(`${LAUNCHER_URL}/vapi/v2/firmware/${launcherId(pid)}`)).json();
  const newest = data.list[0];
  if (!newest) throw new Error(`${hex(pid)}: Launcher lists no firmware`);
  const file = linkedFileName(newest.path);
  if (!file || !file.endsWith('.bin')) throw new Error(`${hex(pid)}: ${newest.path} is not a .bin file`);
  const image = Buffer.from(await (await get(newest.path)).arrayBuffer());
  mkdirSync(boardDir(pid), { recursive: true });
  const old = readdirSync(boardDir(pid)).filter(f => f.endsWith('.bin') && f !== file);
  if (old.length) throw new Error(`${boardDir(pid)} holds ${old.join(', ')}; delete it to replace it with ${file}`);
  writeFileSync(path.join(boardDir(pid), 'v3.json'), definition);
  writeFileSync(path.join(boardDir(pid), file), image);
  console.log(`${hex(pid)}: v3.json and ${file} (version ${newest.version})`);
}

function list() {
  for (const b of launcherBoards()) {
    console.log(b.error ? `${hex(b.pid)}: ERROR ${b.error}`
      : `${hex(b.pid)} ${b.name}: ${b.layers.length} layers, ${b.keys.length} keys, matrix ${b.rows}x${b.cols}, roles ${JSON.stringify(b.roles)}, ${b.file}`);
  }
}

function show(pid) {
  const b = board(pid);
  b.layers.forEach((layer, l) => {
    console.log(`layer ${l}: ` + Object.entries(layer).map(([pos, code]) => `${pos}=${hex(code)}`).join(' '));
  });
}

function entry(pid, id) {
  const b = board(pid);
  console.log(renderLayoutEntry([
    `${b.name}. Generated by DevTools/zmk-launcher.mjs: positions from the matrix transform`,
    `in ${b.file}, which Keychron Launcher's`,
    'definition of the board agrees with; names from the factory keymap in the same file.',
  ], id, ultraLayout(b, appTables())));
}

if (runAsCommand(import.meta.url)) {
  const [mode, pid, id] = process.argv.slice(2);
  try {
    if (mode === 'fetch' && pid) await fetchBoard(Number(pid));
    else if (mode === 'list') list();
    else if (mode === 'show' && pid) show(Number(pid));
    else if (mode === 'entry' && pid && id) entry(Number(pid), id);
    else { console.error('usage: fetch <pid> | list | show <pid> | entry <pid> <layoutId>'); process.exitCode = 1; }
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exitCode = 1;
  }
}
