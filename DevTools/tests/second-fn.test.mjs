// Checks the Fn and Fn2 choices: which layer each writes to, what is said about it, and
// how resets and Review Changes treat the layers. Runs the real app in headless Edge
// against the simulated DemoKeyboard. Run with `npm test` in DevTools.
/* global KEYBOARD_DB, KEYCHRON_LAYOUTS, FACTORY_KEYMAPS, activeLayerRoles, stepKeys,
   writeKeyCodeOnLayer, readKeyCodeOnLayer */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APP_URL, useEdge } from './edge.mjs';

const V2_MAX_ANSI = 0x0920;   // five layers: Mac and Windows share one Fn2 layer
const V2_ULTRA_ANSI = 0x0C20;   // six layers: each layout has its own Fn2 layer
const B11_PRO_ANSI = 0x07B0;    // six layers, in the same order
const V6_MAX_ANSI = 0x0960;   // four layers: one Fn key

const newPage = useEdge('second-fn');

async function demoPage(pid) {
  const page = await newPage();
  await page.goto(APP_URL);
  await page.getByRole('button', { name: 'Try KeyAble Without a Keyboard (Demo)' }).click();
  await page.locator(`#model-listbox [role="option"][data-value="${pid}"]`).click();
  await page.locator('#btn-load-layout').click();
  await page.locator('#status-text', { hasText: 'Demo mode.' }).waitFor();
  await page.locator('#kbd-os-mode', { hasText: 'Windows' }).waitFor();
  return page;
}

async function chooseKey(page, label) {
  await page.keyboard.press('Alt+2');
  const idx = await page.evaluate(l => stepKeys.findIndex(k => k.label === l), label);
  await page.locator(`#key-list-listbox [role="option"][data-value="${idx}"]`).click();
  await page.locator('#h-key-selected', { hasText: label }).waitFor();
}

// Puts `code` straight onto a layer, given by its role, without using the page.
const putCode = (page, role, label, code) => page.evaluate(([r, l, c]) =>
  writeKeyCodeOnLayer(activeLayerRoles()[r], stepKeys.find(k => k.label === l), c), [role, label, code]);

// The key's code on every layer, by role.
const codesOf = (page, label) => page.evaluate(async l => {
  const key = stepKeys.find(k => k.label === l);
  const out = {};
  for (const [role, layer] of Object.entries(activeLayerRoles())) out[role] = await readKeyCodeOnLayer(layer, key);
  return out;
}, label);

const LETTER_A = 0x0004;
const MUTE = 0x007F;

const spokenMatching = (page, pattern) =>
  page.locator('#sr-live', { hasText: pattern }).waitFor({ timeout: 8000 });

// Chooses the first Single Key action offered and applies it.
async function applyFirstSingleKey(page) {
  await page.locator('#btn-remap-key').click();
  await page.locator('#h-step3').waitFor();
  await page.locator('#panel-single [role="option"][data-value]:not([data-value=""])').last().click();
  const confirmText = await page.locator('#apply-confirm-text').textContent();
  await page.locator('#btn-apply-remap').click();
  await page.locator('#step3-result', { hasText: /remapped|failed/ }).waitFor();
  return { confirmText, result: await page.locator('#s3-result-msg').textContent() };
}

test('a board with one Fn key has the checkbox, and one with two has the three choices', async () => {
  for (const [pid, two] of [[V6_MAX_ANSI, false], [V2_MAX_ANSI, true]]) {
    const page = await demoPage(pid);
    await chooseKey(page, 'G');
    assert.equal(await page.locator('#use-fn-layer').isVisible(), !two);
    assert.equal(await page.getByRole('group', { name: 'When should your new action happen?' }).isVisible(), two);
    if (two) {
      assert.deepEqual(await page.locator('input[name="fn-choice"]').evaluateAll(r => r.map(x => x.checked)), [true, false, false]);
    }
    await page.close();
  }
});

test('an Fn2 remap writes only the shared Fn2 layer, and says it changes both layouts', async () => {
  const page = await demoPage(V2_MAX_ANSI);
  await chooseKey(page, 'G');
  const before = await codesOf(page, 'G');
  await page.getByRole('radio', { name: 'When I hold Fn2 and press the key' }).check();
  await spokenMatching(page, /^Fn2 \+ G (is currently|currently)/);
  assert.equal(await page.locator('#h-key-selected').textContent(), 'You have selected: Fn2 + G');
  const { confirmText, result } = await applyFirstSingleKey(page);
  const after = await codesOf(page, 'G');
  assert.notEqual(after.fn2, before.fn2);
  assert.deepEqual({ ...after, fn2: before.fn2 }, before);
  for (const text of [confirmText, result]) assert.match(text, /both your Mac and Windows layouts/);
  await page.close();
});

test('an Fn remap on a board with two Fn keys writes only that layout\'s Fn layer', async () => {
  const page = await demoPage(V2_MAX_ANSI);
  await chooseKey(page, 'G');
  const before = await codesOf(page, 'G');
  await page.getByRole('radio', { name: 'When I hold Fn and press the key' }).check();
  const { confirmText, result } = await applyFirstSingleKey(page);
  const after = await codesOf(page, 'G');
  assert.notEqual(after.winFn, before.winFn);
  assert.deepEqual({ ...after, winFn: before.winFn }, before);
  assert.doesNotMatch(confirmText, /both/);
  assert.match(result, /on your Windows layout/);
  await page.close();
});

test('choosing another key goes back to the key on its own', async () => {
  const page = await demoPage(V2_MAX_ANSI);
  await chooseKey(page, 'G');
  await page.locator('#fn-choice-fn2').check();
  await page.getByRole('button', { name: 'Choose a Different Key' }).click();
  await chooseKey(page, 'H');
  assert.equal(await page.locator('#fn-choice-none').isChecked(), true);
  assert.equal(await page.locator('#h-key-selected').textContent(), 'You have selected: H');
  await page.close();
});

test('a key changed in three ways can have one reset, or all of them', async () => {
  const page = await demoPage(V2_MAX_ANSI);
  await chooseKey(page, 'G');
  const factory = await codesOf(page, 'G');
  const change = async () => { for (const role of ['win', 'winFn', 'fn2']) await putCode(page, role, 'G', LETTER_A); };
  await change();
  await page.locator('#btn-reset-key').click();
  const dialog = page.locator('#reset-choice');
  await dialog.waitFor();
  assert.equal(await page.locator('#h-reset-choice').textContent(), 'This key has three changes.');
  assert.deepEqual(await dialog.getByRole('button').allTextContents(), ['Reset all three actions',
    'Reset the normal action only', 'Reset the Fn action only', 'Reset the Fn2 action only', 'Cancel']);
  await dialog.getByRole('button', { name: 'Reset the Fn2 action only' }).click();
  await spokenMatching(page, /^Fn2 \+ G has been reset.*both your Mac and Windows layouts/);
  assert.deepEqual(await codesOf(page, 'G'), { ...factory, win: LETTER_A, winFn: LETTER_A });

  await change();
  await page.locator('#btn-reset-key').click();
  await dialog.getByRole('button', { name: 'Reset all three actions' }).click();
  await spokenMatching(page, /^G has been reset\. Its normal action, its Fn action and its Fn2 action are all back/);
  assert.deepEqual(await codesOf(page, 'G'), factory);

  await page.locator('#btn-reset-key').click();
  await spokenMatching(page, /already set to its default action, on its own, with Fn and with Fn2/);
  await page.close();
});

test('a key changed in two ways offers only those two', async () => {
  const page = await demoPage(V2_MAX_ANSI);
  await chooseKey(page, 'G');
  await putCode(page, 'winFn', 'G', LETTER_A);
  await putCode(page, 'fn2', 'G', MUTE);
  await page.locator('#btn-reset-key').click();
  const dialog = page.locator('#reset-choice');
  await dialog.waitFor();
  assert.deepEqual(await dialog.locator('button:visible').allTextContents(),
    ['Reset both actions', 'Reset the Fn action only', 'Reset the Fn2 action only', 'Cancel']);
  await page.close();
});

test('Review Changes lists an Fn2 change from either layout, and resets it', async () => {
  const page = await demoPage(V2_MAX_ANSI);
  await chooseKey(page, 'G');
  const factory = await codesOf(page, 'G');
  await putCode(page, 'fn2', 'G', LETTER_A);
  await putCode(page, 'macFn', 'G', LETTER_A);   // the other layout's own Fn layer: not listed
  await page.keyboard.press('Alt+1');
  await page.locator('#btn-changed-keys').click();
  await page.locator('#changed-keys-list li').first().waitFor({ timeout: 15000 });
  assert.deepEqual(await page.locator('#changed-keys-list .chg-label').allTextContents(),
    ['Fn2 + G. Current action: A. On both your Mac and Windows layouts.']);
  await page.getByRole('button', { name: 'Reset Fn2 + G' }).click();
  await page.locator('#changed-keys-heading', { hasText: 'All changes have been reset' }).waitFor();
  assert.equal((await codesOf(page, 'G')).fn2, factory.fn2);
  await page.close();
});

// On these boards Fn2 is not shared, so nothing may reach or mention the other layout.
test('where each layout has its own Fn2 layer, an Fn2 change stays on that layout', async () => {
  for (const pid of [V2_ULTRA_ANSI, B11_PRO_ANSI]) {
    const page = await demoPage(pid);
    await chooseKey(page, 'G');
    const factory = await codesOf(page, 'G');
    await page.getByRole('radio', { name: 'When I hold Fn2 and press the key' }).check();
    assert.equal(await page.locator('#fn2-shared-note').isVisible(), false);
    const { confirmText, result } = await applyFirstSingleKey(page);
    const after = await codesOf(page, 'G');
    assert.notEqual(after.winFn2, factory.winFn2);
    assert.deepEqual({ ...after, winFn2: factory.winFn2 }, factory);
    assert.doesNotMatch(confirmText, /both/);
    assert.match(result, /on your Windows layout/);

    await putCode(page, 'macFn2', 'G', LETTER_A);   // the other layout's: not listed
    await page.keyboard.press('Alt+1');
    await page.locator('#btn-changed-keys').click();
    await page.locator('#changed-keys-list li').first().waitFor({ timeout: 15000 });
    const listed = await page.locator('#changed-keys-list .chg-label').allTextContents();
    assert.equal(listed.length, 1);
    assert.match(listed[0], /^Fn2 \+ G\. /);
    assert.doesNotMatch(listed[0], /both/i);
    await page.getByRole('button', { name: 'Reset Fn2 + G' }).click();
    await page.locator('#changed-keys-heading', { hasText: 'All changes have been reset' }).waitFor();
    assert.deepEqual(await codesOf(page, 'G'), { ...factory, macFn2: LETTER_A });
    await page.close();
  }
});

// The Fn choice tells the user which key is Fn2 by its place.
test('on every board with two Fn keys, Fn2 is to the right of Fn on both layouts', async () => {
  const page = await newPage();
  await page.goto(APP_URL);
  const { problems, checked } = await page.evaluate(() => {
    const out = [];
    let count = 0;
    for (const [pid, model] of Object.entries(FACTORY_KEYMAPS)) {
      const r = model.roles;
      if (!r || (r.fn2 === undefined && r.macFn2 === undefined)) continue;
      count++;
      const keys = KEYCHRON_LAYOUTS[KEYBOARD_DB[pid].layoutId].keys;
      const opens = (base, layer) => keys
        .map((k, order) => ({ order, code: model.layers[base][`${k.row},${k.col}`] }))
        .filter(k => k.code === (0x5220 | layer) || k.code === (0x5100 | layer)).map(k => k.order);
      for (const [base, fn, fn2] of [[r.mac, r.macFn, r.fn2 ?? r.macFn2], [r.win, r.winFn, r.fn2 ?? r.winFn2]]) {
        const [one, two] = [opens(base, fn), opens(base, fn2)];
        if (!one.length || two.length !== 1 || Math.max(...one) > two[0]) out.push(`${KEYBOARD_DB[pid].name}: Fn ${one}, Fn2 ${two}`);
      }
    }
    return { problems: out, checked: count };
  });
  assert.ok(checked >= 69, `${checked} boards checked`);
  assert.deepEqual(problems, []);
  await page.close();
});

test('Reset with Fn ticked resets the Fn action and leaves the key itself alone', async () => {
  const page = await demoPage(V6_MAX_ANSI);
  await chooseKey(page, 'G');
  const factory = await codesOf(page, 'G');
  await putCode(page, 'win', 'G', LETTER_A);
  await putCode(page, 'winFn', 'G', LETTER_A);
  await page.locator('#use-fn-layer').check();
  await page.locator('#btn-reset-key', { hasText: 'Reset Fn + G' }).click();
  await spokenMatching(page, /^Fn \+ G has been reset/);
  assert.deepEqual(await codesOf(page, 'G'), { ...factory, win: LETTER_A });
  await page.close();
});
