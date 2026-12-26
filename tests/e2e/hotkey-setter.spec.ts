import test, { type ElectronApplication, expect, type Page } from '@playwright/test';
import {
	closeObsidian,
	findSettingsWindow,
	launchObsidian,
	settleVaultWindow,
} from '../support/obsidian';

let app: ElectronApplication;

test.beforeEach(async () => {
	app = await launchObsidian();
});

test.afterEach(async () => {
	if (app) await closeObsidian(app);
});

/** この plugin の設定画面を開く。`window` は vault の窓、`settings` は Settings の出ている窓。 */
async function openPluginSettings(): Promise<{ window: Page; settings: Page }> {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);

	await window.evaluate((id) => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const setting = (globalThis as any).app.setting;
		setting.open();
		setting.openTabById(id);
	}, 'obsidian-core-search-assistant-plugin');
	// Settings may open in its own window
	await expect.poll(async () => (await findSettingsWindow(app)) !== undefined).toBe(true);
	const settings = await findSettingsWindow(app);
	if (!settings) throw new Error('Settings not found');
	return { window, settings };
}

/** Hotkeys タブの絞り込み欄に文字が打てることを確かめる。 */
async function expectTypingWorks(window: Page, settings: Page) {
	await window.evaluate(() => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		(globalThis as any).app.setting.openTabById('hotkeys');
	});
	const filter = settings.locator('.vertical-tab-content input').first();
	await filter.click();
	await settings.keyboard.type('abc');
	await expect(filter).toHaveValue('abc');
}

test('hotkey の追加ボタンを2回押してから Esc でやめても、キー入力が効く', async () => {
	const { window, settings } = await openPluginSettings();

	// 同じ action の追加ボタンを、キーを押さずに2回押してから Esc でやめる
	const addButton = settings.locator('[aria-label="Customize this action"]').first();
	await addButton.click();
	await addButton.click();
	await settings.keyboard.press('Escape');

	await expectTypingWorks(window, settings);
});

test('hotkey の追加ボタンを押すと Press hotkey... が出て、Esc で消える', async () => {
	const { settings } = await openPluginSettings();
	const row = settings.locator('.item-container').first();
	const hotkeys = settings.locator('span.setting-hotkey');
	const before = await hotkeys.allInnerTexts();
	await expect(settings.getByText('Press hotkey...')).toHaveCount(0);

	await row.locator('[aria-label="Customize this action"]').click();
	await expect(row.getByText('Press hotkey...')).toBeVisible();
	// ほかの action の行には出ない
	await expect(settings.getByText('Press hotkey...')).toHaveCount(1);

	await settings.keyboard.press('Escape');
	await expect(settings.getByText('Press hotkey...')).toHaveCount(0);
	// 表示だけでなくキー待ちも終わっていて、次のキーはどの行にも入らない
	await settings.keyboard.press('Shift+F9');
	expect(await hotkeys.allInnerTexts()).toEqual(before);
});

test('Press hotkey... は受け入れられないキーでは出たままで、hotkey を足すと消える', async () => {
	const { settings } = await openPluginSettings();
	const row = settings.locator('.item-container').first();
	const hotkeys = row.locator('span.setting-hotkey');
	const before = await hotkeys.count();

	await row.locator('[aria-label="Customize this action"]').click();
	await expect(row.getByText('Press hotkey...')).toBeVisible();

	// Ctrl+P は別の action (Select the previous item) の既定の hotkey
	await settings.keyboard.press('Control+p');
	await expect(settings.locator('.notice', { hasText: 'Hotkeys are conflicting!' })).toBeVisible();
	await expect(row.getByText('Press hotkey...')).toBeVisible();
	await expect(hotkeys).toHaveCount(before);

	await settings.keyboard.press('Shift+F9');
	await expect(hotkeys).toHaveCount(before + 1);
	await expect(hotkeys.last()).toContainText('F9');
	await expect(settings.getByText('Press hotkey...')).toHaveCount(0);
});

for (const { name, first, second } of [
	{ name: 'search mode の行どうし', first: 'Select the next item', second: 'Select the previous item' },
	{ name: 'search mode の行と preview modal の行', first: 'Select the next item', second: 'Scroll down a bit' },
]) {
	test(`別の行の追加ボタンを押すと、前の行のキー待ちは終わる (${name})`, async () => {
		const { settings } = await openPluginSettings();
		const rowOf = (action: string) =>
			settings.locator('.item-container').filter({ has: settings.getByText(action, { exact: true }) });
		const rowA = rowOf(first);
		const rowB = rowOf(second);
		const hotkeysA = rowA.locator('span.setting-hotkey');
		const hotkeysB = rowB.locator('span.setting-hotkey');
		const beforeA = await hotkeysA.allInnerTexts();
		const beforeB = await hotkeysB.count();

		await rowA.locator('[aria-label="Customize this action"]').click();
		await expect(rowA.getByText('Press hotkey...')).toBeVisible();
		await rowB.locator('[aria-label="Customize this action"]').click();
		await expect(rowB.getByText('Press hotkey...')).toBeVisible();
		await expect(settings.getByText('Press hotkey...')).toHaveCount(1);

		// 次のキーは後から押した行にだけ入る
		await settings.keyboard.press('Shift+F9');
		await expect(hotkeysB).toHaveCount(beforeB + 1);
		await expect(hotkeysB.last()).toContainText('F9');
		await expect(settings.getByText('Press hotkey...')).toHaveCount(0);

		// その次のキーは、どちらの行にも入らない
		await settings.keyboard.press('Shift+F8');
		await expect(hotkeysB).toHaveCount(beforeB + 1);
		expect(await hotkeysA.allInnerTexts()).toEqual(beforeA);
	});
}

test('別の行の追加ボタンを続けて押しても、Esc 1回でどの行も待たなくなり、キー入力が効く', async () => {
	const { window, settings } = await openPluginSettings();
	const addButtons = settings.locator('[aria-label="Customize this action"]');
	const hotkeys = settings.locator('span.setting-hotkey');
	const before = await hotkeys.allInnerTexts();
	await addButtons.nth(0).click();
	await addButtons.nth(1).click();
	await settings.keyboard.press('Escape');
	await expect(settings.getByText('Press hotkey...')).toHaveCount(0);
	// タブを移ると待ちも片付くので、その前に次のキーがどの行にも入らないことを見る
	await settings.keyboard.press('Shift+F9');
	expect(await hotkeys.allInnerTexts()).toEqual(before);

	await expectTypingWorks(window, settings);
});
