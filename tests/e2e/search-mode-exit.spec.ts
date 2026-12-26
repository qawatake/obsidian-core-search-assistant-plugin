import test, { type ElectronApplication, expect, type Page } from '@playwright/test';
import {
	closeObsidian,
	launchObsidian,
	PLUGIN_ID,
	settleVaultWindow,
} from '../support/obsidian';

let app: ElectronApplication;

test.beforeEach(async () => {
	app = await launchObsidian();
});

test.afterEach(async () => {
	if (app) await closeObsidian(app);
});

const CARD_VIEW = '.card-view-container';

async function enterSearchMode(window: Page) {
	await window.getByLabel('Search', { exact: true }).click();
	const searchInput = window.getByRole('searchbox', { name: 'Search...' });
	await searchInput.click();
	await searchInput.fill('hoge');
	await expect(window.getByRole('button', { name: 'hoge' })).toBeVisible();
	await expect(window.locator(CARD_VIEW)).toBeVisible();
}

test('a card click that finishes late does not end a search session started meanwhile', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await enterSearchMode(window);

	// Make the card's click handler finish 1s after the click. setActiveLeaf is
	// stubbed so that only the card's own late "click" can end the new session.
	await window.evaluate(() => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { workspace } = (globalThis as any).app;
		const proto = Object.getPrototypeOf(workspace.getMostRecentLeaf());
		proto.openFile = () => new Promise((resolve) => setTimeout(resolve, 1000));
		workspace.setActiveLeaf = () => {};
	});

	await window.getByRole('button', { name: 'hoge' }).click();
	await expect(window.locator(CARD_VIEW)).toHaveCount(0);

	// start a new search session before the card's click handler finishes
	const searchInput = window.getByRole('searchbox', { name: 'Search...' });
	await searchInput.click();
	await searchInput.fill('hog');
	await expect(window.locator(CARD_VIEW)).toBeVisible();

	await window.waitForTimeout(1500);
	await expect(window.locator(CARD_VIEW)).toBeVisible();
});

test('a throw while setting search-mode hotkeys leaves no scope on the keymap', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);

	await window.evaluate((id) => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { searchModeHotkeys } = (globalThis as any).app.plugins.plugins[id]
			.settings;
		// a key nothing else uses, to tell the plugin's scope apart
		searchModeHotkeys.selectNext = [{ modifiers: [], key: 'F19' }];
		// a malformed entry, as a broken data.json could give
		searchModeHotkeys.copyLink = null;
	}, PLUGIN_ID);

	// opening search focuses its input and enters search mode, which throws
	await window.getByLabel('Search', { exact: true }).click();
	await window.getByRole('searchbox', { name: 'Search...' }).click();
	await window.waitForTimeout(500);

	const leaked = await window.evaluate(() => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const stack = (globalThis as any).app.keymap.getWindowStack(window);
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		return [stack.scope, ...stack.prevScopes].filter((scope: any) =>
			// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
			scope?.keys?.some((k: any) => k.key?.toLowerCase() === 'f19'),
		).length;
	});
	expect(leaked).toBe(0);
});

test('exiting because another leaf in the same sidebar became active keeps the sidebar open', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);

	// put an outline view in another split of the sidebar that holds search
	await window.evaluate(async (id) => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const obsidianApp = (globalThis as any).app;
		obsidianApp.plugins.plugins[id].settings.autoToggleSidebar = true;
		const leaf = obsidianApp.workspace.getLeftLeaf(true);
		await leaf.setViewState({ type: 'outline' });
	}, PLUGIN_ID);

	await enterSearchMode(window);
	const activate = (where: 'outline' | 'editor') =>
		window.evaluate((where) => {
			// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
			const { workspace } = (globalThis as any).app;
			const leaf =
				where === 'outline'
					? workspace.getLeavesOfType('outline')[0]
					: workspace.getMostRecentLeaf(workspace.rootSplit);
			workspace.setActiveLeaf(leaf, { focus: true });
		}, where);
	const leftCollapsed = () =>
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		window.evaluate(() => (globalThis as any).app.workspace.leftSplit.collapsed);

	// make sure activating the outline really changes the active leaf
	await window.evaluate(() => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { workspace } = (globalThis as any).app;
		workspace.setActiveLeaf(workspace.getLeavesOfType('search')[0], {
			focus: true,
		});
	});
	await expect
		.poll(() =>
			window.evaluate(() => {
				// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
				const { workspace } = (globalThis as any).app;
				return workspace.activeLeaf === workspace.getLeavesOfType('search')[0];
			}),
		)
		.toBe(true);
	await expect(window.locator(CARD_VIEW)).toBeVisible();

	await activate('outline');
	await expect(window.locator(CARD_VIEW)).toHaveCount(0);
	expect(await leftCollapsed()).toBe(false);

	// a leaf outside the sidebar still collapses it, as before
	await enterSearchMode(window);
	await activate('editor');
	await expect(window.locator(CARD_VIEW)).toHaveCount(0);
	await expect.poll(leftCollapsed).toBe(true);
});

test('click outside exits search mode unless one of this plugin\'s modals is open', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await enterSearchMode(window);

	// a modal container another plugin left behind (e.g. still animating closed)
	await window.evaluate(() => {
		const el = document.createElement('div');
		el.className = 'modal-container';
		el.style.display = 'none';
		document.body.appendChild(el);
	});
	// a real click would land on the card view's backdrop, so click directly
	const clickStatusBar = () =>
		window.evaluate(() => {
			(document.querySelector('.status-bar') as HTMLElement).click();
		});
	await clickStatusBar();
	await expect(window.locator(CARD_VIEW)).toHaveCount(0);

	// this plugin's option modal is open: a click in the app does not exit
	await enterSearchMode(window);
	await window.keyboard.press('Shift+Space');
	await expect(window.locator('.core-search-assistant_option-modal')).toBeVisible();
	await clickStatusBar();
	await window.waitForTimeout(300);
	await expect(window.locator(CARD_VIEW)).toBeVisible();
});

test('a card loaded after search mode ended does not enter it again', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);

	// Make the content of a card take 800 ms to load.
	await window.evaluate(async () => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { workspace } = (globalThis as any).app;
		await workspace.getLeftLeaf(true).setViewState({ type: 'outline' });
		const proto = Object.getPrototypeOf(workspace.getMostRecentLeaf());
		const { openFile } = proto;
		proto.openFile = async function (...args: unknown[]) {
			await openFile.apply(this, args);
			await new Promise((resolve) => setTimeout(resolve, 800));
		};
	});

	await enterSearchMode(window);
	await window.waitForTimeout(300); // the cards are rendered once more on entry
	await window.evaluate(() => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { workspace } = (globalThis as any).app;
		workspace.setActiveLeaf(workspace.getLeavesOfType('search')[0], { focus: true });
		workspace.setActiveLeaf(workspace.getLeavesOfType('outline')[0], { focus: true });
	});
	await expect(window.locator(CARD_VIEW)).toHaveCount(0);

	await window.waitForTimeout(1500);
	await expect(window.locator(CARD_VIEW)).toHaveCount(0);
});
