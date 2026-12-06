import test, { type ElectronApplication, expect } from '@playwright/test';
import {
	closeObsidian,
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

test('検索欄にフォーカスしてすぐ入力しても、Esc のあと他の hotkey が使える', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);

	// フォーカス直後 (search mode に入りきる前) に入力する
	await window.getByLabel('Search', { exact: true }).click();
	const searchInput = window.getByRole('searchbox', { name: 'Search...' });
	await searchInput.fill('hoge');
	await expect(window.getByRole('button', { name: 'hoge' })).toBeVisible();

	await window.keyboard.press('Escape');

	// command palette が開ける
	await window.keyboard.press('ControlOrMeta+p');
	await expect(window.locator('.prompt')).toBeVisible();
});

test('global hotkeys (Ctrl+O / Quick Switcher) work during and after card-view search', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);

	await window.getByLabel('Search', { exact: true }).click();
	const searchInput = window.getByRole('searchbox', { name: 'Search...' });
	await searchInput.fill('hoge');
	await expect(window.getByRole('button', { name: 'hoge' })).toBeVisible();

	// Global shortcut works even while search mode is active
	await window.keyboard.press('ControlOrMeta+o');
	await expect(window.locator('.prompt')).toBeVisible();
	await window.keyboard.press('Escape');
	await expect(window.locator('.prompt')).toHaveCount(0);

	// Closing the Quick Switcher does not end search mode
	await expect(window.locator('.card-view-container')).toBeVisible();

	// Clicking a card exits search mode for good
	await window.getByRole('button', { name: 'hoge' }).click();
	await expect(window.locator('.card-view-container')).toHaveCount(0);
	await window.waitForTimeout(1500);
	await expect(window.locator('.card-view-container')).toHaveCount(0);

	// search-mode keys are no longer handled
	await window.keyboard.press('ArrowDown');
	await expect(
		window.locator('.core-search-assistant_search-result-items-focus'),
	).toHaveCount(0);

	await window.keyboard.press('ControlOrMeta+o');
	await expect(window.locator('.prompt')).toBeVisible();
});
