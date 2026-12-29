#!/usr/bin/env node
// Checks every keyboard KeyAble supports against that keyboard's own firmware: each key
// in the app's layout must sit at a matrix position the firmware defines and carry the
// name keyNaming gives the firmware key there, and every firmware key must be in the
// layout. It also checks the factory dataset covers the same positions with the same
// codes, and that Keychron's VIA definition for the board agrees with the firmware.
// Sources and naming rules: keyboard-sources.mjs.
//
// VERIFIED needs the app to match the firmware AND a VIA definition to agree with it.
// FIRMWARE ONLY: the app matches the firmware and no VIA definition exists.
//
// Usage: node DevTools/verify-keyboards.mjs [--details]
// Exit code 1 when any keyboard with a layout is not VERIFIED or FIRMWARE ONLY and is
// not in KNOWN with the verdict it has, or when two matching boards name a key
// differently.
import { appTables, firmwareBoard, viaBoards, compareViaWithFirmware, keyNaming, unreadableFiles, hex } from './keyboard-sources.mjs';
import { ultraBoards, ultraLayout, launcherViaDefinitions } from './zmk-source.mjs';
import { bproBoards, bproLayout, LAUNCHER as BPRO_LAUNCHER } from './zmk-firmware.mjs';
import { launcherBoards } from './zmk-launcher.mjs';

// Boards whose verdict is understood and accepted, by product ID. A board here that
// gets any other verdict fails the run, so the entry is revisited.
const KNOWN = {
  0x0960: { verdict: 'SOURCES DISAGREE', reason: 'Keychron\'s VIA JSON has Right Shift and Numpad 0 one column right of the firmware' },
  0x0206: { verdict: 'SOURCES DISAGREE', reason: 'Keychron\'s VIA JSON has Right Shift and Numpad 0 one column right of the firmware and the shipped binary' },
  0x0209: { verdict: 'SOURCES DISAGREE', reason: 'Keychron\'s VIA JSON has Right Shift and Numpad 0 one column right of the firmware and the shipped binary' },
  0x0122: { verdict: 'SOURCES DISAGREE', reason: 'Keychron\'s VIA JSON has a key at (0,13), where the firmware and the shipped binary have none' },
  0x0382: { verdict: 'SOURCES DISAGREE', reason: 'Keychron\'s VIA JSON has no H key (2,6) and a key at (2,12), where the firmware and the shipped binary have none' },  0x076C: { verdict: 'SOURCES DISAGREE', reason: 'Keychron\'s b6pro_uk_25k VIA file has (1,1) twice and no (1,0), where the firmware and the US file have the 1 key' },
  0x0C10: { verdict: 'SOURCES DISAGREE', reason: 'Keychron\'s app/src/launcher/v1_ultra.json holds the ISO layout under the ANSI ID; its other two V1 Ultra ANSI files agree with the source' },
  0x0A54: { verdict: 'LAYOUT WRONG', reason: 'the source keymap is a copy of the ANSI one; the released binary holds the ISO layout, which the app uses' },
};

const DETAILS = process.argv.includes('--details');
const tables = appTables();
const { KEYCHRON_LAYOUTS, KEYBOARD_DB, FACTORY_KEYMAPS } = tables;
const { nameOf, conflicts } = keyNaming(tables);

function layoutProblems(layout, board) {
  const problems = [];
  // The app reads whole layers from the firmware's keymap buffer by these numbers, so
  // a wrong size reads every key from the wrong place.
  const size = board.matrixSize;
  if (!size) problems.push('the firmware declares no matrix size');
  else if (layout.rows !== size.rows || layout.cols !== size.cols) {
    problems.push(`matrix is ${layout.rows}x${layout.cols} in the app, ${size.rows}x${size.cols} in the firmware`);
  }
  const index = new Map(board.keys.map((k, i) => [k.pos, i]));
  const appAt = new Set(layout.keys.map(k => `${k.row},${k.col}`));
  for (const k of layout.keys) {
    const pos = `${k.row},${k.col}`;
    if (!index.has(pos)) { problems.push(`${k.label} at (${pos}): the firmware has no key there`); continue; }
    const want = nameOf(board, index.get(pos));
    if (want.error) problems.push(`${k.label} at (${pos}): ${want.error}`);
    else if (want.label !== k.label) problems.push(`${k.label} at (${pos}): the firmware key there is ${want.label}`);
    else if (!!want.isEncoder !== !!k.isEncoder) problems.push(`${k.label} at (${pos}): knob flag differs from the firmware`);
  }
  board.keys.forEach((f, i) => {
    if (appAt.has(f.pos)) return;
    const want = nameOf(board, i);
    problems.push(`(${f.pos}) is ${want.label || f.token} in the firmware, but no key in the app's layout uses it`);
  });
  return problems;
}

function datasetNote(pid, board) {
  const model = FACTORY_KEYMAPS[pid];
  if (!model) return 'no factory dataset';
  const win = model.layers[(model.roles && model.roles.win) ?? 2];
  const dsSet = new Set(Object.keys(win)), fwSet = new Set(board.keys.map(k => k.pos));
  const extra = [...dsSet].filter(p => !fwSet.has(p)).length;
  const missing = [...fwSet].filter(p => !dsSet.has(p)).length;
  const codes = board.keys.filter(k => k.code !== undefined && win[k.pos] !== undefined && win[k.pos] !== k.code).length;
  return extra || missing || codes ? `factory dataset differs: ${extra} extra, ${missing} missing, ${codes} codes` : null;
}

// Sets r.verdict from its layout problems and its VIA definitions, and notes a board
// that has none.
function recordVerdict(r, vias, viaAgrees) {
  if (!vias.length) r.notes.push('no VIA definition');
  if (r.problems.length) r.verdict = 'LAYOUT WRONG';
  else if (!vias.length) r.verdict = 'FIRMWARE ONLY';
  else r.verdict = viaAgrees ? 'VERIFIED' : 'SOURCES DISAGREE';
}

// A ZMK board: its layout and factory dataset against what Keychron's ZMK branch gives,
// and that against Keychron's VIA definitions, which leave out the knob press.
// - Ultra 8K: zmk-source.mjs reads layout and factory layers from the source.
// - B Pro: zmk-firmware.mjs reads them from the shipped firmware, at the source's positions.
// - B11 Pro: zmk-launcher.mjs reads them from the shipped firmware, positions included.
const ultra = new Map(ultraBoards().map(b => [b.pid, b]));
const bpro = bproBoards();
const launcher = new Map(launcherBoards().map(b => [b.pid, b]));
const ZMK = {
  'zmk-ultra': { boards: ultra, layoutOf: ultraLayout, via: launcherViaDefinitions(), branch: 'rtl8762g app/boards/shields' },
  'zmk-launcher': { boards: launcher, layoutOf: ultraLayout, via: new Map([...launcher].map(([pid, b]) => [pid, b.via ? [b.via] : []])) },
  zmk: { boards: bpro, layoutOf: bproLayout, via: launcherViaDefinitions(BPRO_LAUNCHER), branch: 'keychron_bpro app/boards/shields/keychron' },
};
function checkZmk(r, pid, layout, firmware) {
  const { boards, layoutOf, via, branch } = ZMK[firmware];
  const b = boards.get(pid);
  if (!b || b.error) { r.verdict = b ? b.error : 'NOT IN THE ZMK SOURCE'; return; }
  r.source = [branch && `Keychron/zmk ${branch}/${b.shield}`, b.file && `firmware ${b.file}`].filter(Boolean).join(', ');
  const want = layoutOf(b, tables);
  if (layout.rows !== want.rows || layout.cols !== want.cols) {
    r.problems.push(`matrix is ${layout.rows}x${layout.cols} in the app, ${want.rows}x${want.cols} in the firmware`);
  }
  const wantAt = new Map(want.keys.map(k => [`${k.row},${k.col}`, k]));
  const appAt = new Set(layout.keys.map(k => `${k.row},${k.col}`));
  for (const k of layout.keys) {
    const pos = `${k.row},${k.col}`, w = wantAt.get(pos);
    if (!w) r.problems.push(`${k.label} at (${pos}): the firmware has no key there`);
    else if (w.label !== k.label) r.problems.push(`${k.label} at (${pos}): the firmware key there is ${w.label}`);
    else if (!!w.isEncoder !== !!k.isEncoder) r.problems.push(`${k.label} at (${pos}): knob flag differs from the firmware`);
  }
  for (const [pos, w] of wantAt) if (!appAt.has(pos)) r.problems.push(`(${pos}) is ${w.label} in the firmware, but no key in the app's layout uses it`);
  const model = FACTORY_KEYMAPS[pid];
  if (!model) r.notes.push('no factory dataset');
  else if (JSON.stringify(model.layers) !== JSON.stringify(b.layers) ||
    JSON.stringify(model.encoders) !== JSON.stringify(b.encoders ?? b.layers.map(() => []))) {
    r.notes.push('factory dataset differs from the source');
  } else if (model.roles && JSON.stringify(model.roles) !== JSON.stringify(b.roles)) {
    r.problems.push(`layer roles are ${JSON.stringify(model.roles)} in the app, ${JSON.stringify(b.roles)} in the firmware`);
  }
  const vias = via.get(pid) || [];
  const fw = new Set(want.keys.filter(k => !k.isEncoder).map(k => `${k.row},${k.col}`));
  let viaAgrees = vias.length > 0;
  for (const v of vias) {
    const viaOnly = [...v.keys].filter(p => !fw.has(p)), fwOnly = [...fw].filter(p => !v.keys.has(p));
    if (viaOnly.length || fwOnly.length || v.knobs !== (b.knob ? 1 : 0)) {
      viaAgrees = false;
      r.notes.push(`VIA ${v.source} disagrees with the firmware: VIA-only ${viaOnly.join(' ') || 'none'}, ` +
        `firmware-only ${fwOnly.join(' ') || 'none'}, knobs ${v.knobs} in VIA, ${b.knob ? 1 : 0} in the firmware`);
    }
  }
  recordVerdict(r, vias, viaAgrees);
}

const results = [];
for (const [pidText, entry] of Object.entries(KEYBOARD_DB)) {
  const pid = Number(pidText);
  const layout = KEYCHRON_LAYOUTS[entry.layoutId];
  const r = { pid, name: entry.name, layoutId: entry.layoutId, problems: [], notes: [] };
  results.push(r);
  if (!layout) { r.verdict = 'NO LAYOUT IN APP'; continue; }
  if (entry.firmware in ZMK) { checkZmk(r, pid, layout, entry.firmware); continue; }
  const board = firmwareBoard(pid);
  r.source = board.source;
  if (board.error) { r.verdict = board.error; continue; }

  r.problems = layoutProblems(layout, board);
  const ds = datasetNote(pid, board);
  if (ds) r.notes.push(ds);

  const vias = viaBoards(pid);
  let viaAgrees = vias.length > 0;
  for (const v of vias) {
    const c = compareViaWithFirmware(board, v);
    if (!c.agrees) {
      viaAgrees = false;
      r.notes.push(`VIA ${v.source} disagrees with the firmware: VIA-only ${c.viaOnly.join(' ') || 'none'}, ` +
        `firmware-only ${c.fwOnly.join(' ') || 'none'}${c.sameOrder === false ? ', physical order differs' : ''}`);
    } else if (c.sameOrder === null) {
      r.notes.push(`VIA ${v.source} is drawn rotated, so its keys are compared but not their order`);
    }
  }
  recordVerdict(r, vias, viaAgrees);
}

results.sort((a, b) => a.verdict.localeCompare(b.verdict) || a.pid - b.pid);
const counts = {};
for (const r of results) counts[r.verdict] = (counts[r.verdict] || 0) + 1;
console.log(`KeyAble keyboards checked against their own firmware and VIA definitions: ${results.length}`);
for (const [v, n] of Object.entries(counts)) console.log(`  ${v}: ${n}`);
for (const c of conflicts) console.log(`  NAMING CONFLICT between matching boards: ${c}`);
// A board whose VIA definition cannot be read would pass as FIRMWARE ONLY, so an
// unreadable VIA file fails the run; an unreadable board file only hides boards.
const unreadableVia = [...unreadableFiles.keys()].filter(f => /via_json|via-keyboards/.test(f));
for (const [file, error] of unreadableFiles) console.log(`  UNREADABLE, skipped: ${file}: ${error}`);
console.log('');
for (const r of results) {
  const known = KNOWN[r.pid];
  const accepted = known && known.verdict === r.verdict ? ` (known: ${known.reason})` : '';
  console.log(`${r.verdict.padEnd(16)} ${hex(r.pid)} ${r.name} [${r.layoutId}]` +
    (r.problems.length ? `, ${r.problems.length} problems` : '') + (r.notes.length ? `; ${r.notes.join('; ')}` : '') + accepted);
  if (DETAILS && r.source) console.log(`    source: ${r.source}`);
  if (DETAILS) for (const p of r.problems) console.log(`    - ${p}`);
}
const passes = r => ['VERIFIED', 'FIRMWARE ONLY', 'NO LAYOUT IN APP'].includes(r.verdict) ||
  (KNOWN[r.pid] !== undefined && KNOWN[r.pid].verdict === r.verdict);
const changedKnown = Object.keys(KNOWN).map(Number)
  .filter(pid => !results.some(r => r.pid === pid && r.verdict === KNOWN[pid].verdict));
for (const pid of changedKnown) console.log(`KNOWN entry ${hex(pid)} no longer matches its verdict; update or remove it.`);
process.exitCode = conflicts.length || unreadableVia.length || changedKnown.length || !results.every(passes) ? 1 : 0;
