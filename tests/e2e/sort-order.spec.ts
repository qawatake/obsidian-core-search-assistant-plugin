import test, { type ElectronApplication, expect, type Page } from '@playwright/test';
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

const CARD_NAME = '.card-view-container .file-name-container';
const SELECTED_CARD = '.core-search-assistant_card-container.is-selected';
const CARDS_PER_PAGE = 6; // of the default layout
const OPTION_MODAL = '.core-search-assistant_option-modal';
const RESULT_TITLE = '.workspace-leaf-content[data-type="search"] .search-result-file-title .tree-item-inner';

const SORT_ORDERS = [
	{ key: 'g', id: 'alphabetical', text: 'Sort by file name (A → Z)' },
	{ key: 'h', id: 'alphabeticalReverse', text: 'Sort by file name (Z → A)' },
	{ key: 'j', id: 'byModifiedTime', text: 'Sort by modified time (new → old)' },
	{ key: 'k', id: 'byModifiedTimeReverse', text: 'Sort by modified time (old → new)' },
	{ key: 'l', id: 'byCreatedTime', text: 'Sort by created time (new → old)' },
	{ key: ';', id: 'byCreatedTimeReverse', text: 'Sort by created time (old → new)' },
];
const BY_RELEVANCE = { key: 'r', id: 'byRelevance', text: 'Sort by relevance' };

/**
 * Notes matching "quokka" whose order differs between all the sort orders.
 * b-quokka comes first both by modified time (old → new) and by created time
 * (new → old): the cards must be refreshed even if the first result stays.
 */
async function createNotes(window: Page) {
	await window.evaluate(async () => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { vault } = (globalThis as any).app;
		const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
		const contents: Record<string, string> = {
			'd-note': '# quokka\n\ntext',
			'a-note': 'quokka',
			'h-note': 'text quokka text quokka',
			'c-note': `quokka\n\n${'filler '.repeat(2000)}`,
			'f-note': '## quokka\n\nquokka',
			'e-note': 'text\n\nquokka quokka quokka',
			'g-note': '# text\n\nquokka',
			'b-quokka': '# quokka\n\nquokka quokka',
		};
		for (const [name, content] of Object.entries(contents)) {
			await vault.create(`${name}.md`, content);
			await wait();
		}
		for (const name of ['b-quokka', 'a-note', 'd-note', 'c-note', 'h-note', 'g-note', 'f-note', 'e-note']) {
			const file = vault.getFileByPath(`${name}.md`);
			await vault.modify(file, `${contents[name]}\n`);
			await wait();
		}
	});
}

async function search(window: Page, query: string) {
	await window.getByLabel('Search', { exact: true }).click();
	await window.getByRole('searchbox', { name: 'Search...' }).fill(query);
}

function supportsRelevance(window: Page): Promise<boolean> {
	return window.evaluate(() => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { workspace } = (globalThis as any).app;
		const { sortOrderDropdown } = workspace.getLeavesOfType('search')[0].view;
		return [...sortOrderDropdown.selectEl.options].some(
			(option: HTMLOptionElement) => option.value === 'byRelevance',
		);
	});
}

function currentSortOrder(window: Page): Promise<string> {
	return window.evaluate(
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		() => (globalThis as any).app.workspace.getLeavesOfType('search')[0].view.dom.sortOrder,
	);
}

function activeFile(window: Page): Promise<string | undefined> {
	// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
	return window.evaluate(() => (globalThis as any).app.workspace.getActiveFile()?.path);
}

/** The line this plugin puts under the search box. */
function sortOrderLine(window: Page, text: string | RegExp) {
	return window.locator('.search-info-container:visible').getByText(text, { exact: true });
}

/** File names in the built-in result list, from top to bottom. */
async function resultNames(window: Page): Promise<string[]> {
	return (await window.locator(RESULT_TITLE).allInnerTexts()).map((s) => s.trim());
}

/** Wait until the cards show the first page of the built-in list, in the same order. */
async function expectCardsToFollowResults(window: Page, count: number): Promise<string[]> {
	let results: string[] = [];
	await expect(async () => {
		results = await resultNames(window);
		expect(results).toHaveLength(count);
		const cards = await window.locator(CARD_NAME).allInnerTexts();
		expect(cards).toEqual(results.slice(0, CARDS_PER_PAGE).map((name) => `${name}.md`));
	}).toPass({ timeout: 5000 });
	return results;
}

async function chooseSortOrder(window: Page, key: string) {
	await window.keyboard.press('Shift+Space');
	await expect(window.locator(OPTION_MODAL)).toBeVisible();
	await window.keyboard.press(key);
	await window.keyboard.press('Escape');
	await expect(window.locator(OPTION_MODAL)).toHaveCount(0);
}

test('cards follow the built-in result list under every sort order', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await createNotes(window);
	await search(window, 'quokka');
	await expectCardsToFollowResults(window, 8);

	const relevance = await supportsRelevance(window);
	const orders = relevance ? [...SORT_ORDERS, BY_RELEVANCE] : SORT_ORDERS;
	const seen = new Set<string>();
	for (const { key, id, text } of orders) {
		await test.step(id, async () => {
			await chooseSortOrder(window, key);
			expect(await currentSortOrder(window)).toBe(id);
			await expect(sortOrderLine(window, text)).toBeVisible();
			const names = await expectCardsToFollowResults(window, 8);
			seen.add(names.join());
		});
	}
	// otherwise the comparison above could pass without the cards being refreshed
	expect(seen.size).toBe(orders.length);
});

test('cards stay when a sort order that does not change the results is chosen', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	// a single result: the order is the same whatever is chosen
	await search(window, 'hoge');
	await expectCardsToFollowResults(window, 1);

	const orders = (await supportsRelevance(window)) ? [...SORT_ORDERS, BY_RELEVANCE] : SORT_ORDERS;
	for (const { key, id } of orders) {
		await test.step(id, async () => {
			await chooseSortOrder(window, key);
			expect(await currentSortOrder(window)).toBe(id);
			await expectCardsToFollowResults(window, 1);
		});
	}
});

test('cards follow the built-in result list when a result is inserted in the middle', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await createNotes(window);
	await search(window, 'quokka');
	await expectCardsToFollowResults(window, 8);
	await chooseSortOrder(window, 'g');
	await expectCardsToFollowResults(window, 8);
	// the plugin checks the cards for a while after a change: wait until it is over
	await window.waitForTimeout(1500);

	await window.evaluate(async () => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		await (globalThis as any).app.vault.create('b-quokka 2.md', 'quokka');
	});
	const names = await expectCardsToFollowResults(window, 9);
	expect(names).toEqual([
		'a-note',
		'b-quokka',
		'b-quokka 2',
		'c-note',
		'd-note',
		'e-note',
		'f-note',
		'g-note',
		'h-note',
	]);
});

test('works under the default sort order and describes it', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);

	await search(window, 'hoge');
	await expect(window.getByRole('button', { name: 'hoge' })).toBeVisible();
	// alphabetical or, as of Obsidian 1.16.2, by relevance
	const id = await currentSortOrder(window);
	const text = [...SORT_ORDERS, BY_RELEVANCE].find((order) => order.id === id)?.text;
	if (text === undefined) throw new Error(`unknown sort order: ${id}`);
	await expect(sortOrderLine(window, text)).toBeVisible();
});

test('offers sorting by relevance only where Obsidian supports it', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await search(window, 'hoge');
	await expect(window.getByRole('button', { name: 'hoge' })).toBeVisible();

	const relevance = await supportsRelevance(window);
	await window.keyboard.press('Shift+Space');
	await expect(window.locator(`${OPTION_MODAL} .suggestion-hotkey`)).toHaveText(
		relevance
			? ['A', 'S', 'D', 'F', 'R', 'G', 'H', 'J', 'K', 'L', ';']
			: ['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L', ';'],
	);
	await expect(
		window.locator(OPTION_MODAL).getByText(BY_RELEVANCE.text, { exact: true }),
	).toHaveCount(relevance ? 1 : 0);
});

test('a sort order this plugin does not know does not disable it', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	const errors: Error[] = [];
	window.on('pageerror', (error) => errors.push(error));
	await createNotes(window);
	await search(window, 'quokka');
	await expectCardsToFollowResults(window, 8);
	await chooseSortOrder(window, 'h');
	await expectCardsToFollowResults(window, 8);

	await window.evaluate(() => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		(globalThis as any).app.workspace.getLeavesOfType('search')[0].view.setSortOrder('byFutureOrder');
	});
	// the plugin looks at the sort order again on a click
	await window.getByRole('searchbox', { name: 'Search...' }).click();
	expect(await currentSortOrder(window)).toBe('byFutureOrder');
	await expect(sortOrderLine(window, /^Sort by/)).toHaveCount(0);
	await expectCardsToFollowResults(window, 8);

	// going back to a known one brings the line back
	await chooseSortOrder(window, 'g');
	await expect(sortOrderLine(window, 'Sort by file name (A → Z)')).toBeVisible();
	await expectCardsToFollowResults(window, 8);
	expect(errors).toEqual([]);
});

test('an item selected right after choosing a sort order stays selected', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await search(window, 'hoge');
	await expectCardsToFollowResults(window, 1);

	await chooseSortOrder(window, 'h');
	await window.keyboard.press('ArrowDown');
	// the plugin checks the cards after a while and fills in the missing ones
	await expectCardsToFollowResults(window, 1);
	await window.waitForTimeout(1500);
	await expect(window.locator(SELECTED_CARD)).toHaveAttribute('data-path', 'hoge.md');
	await expect(window.locator('.core-search-assistant_search-result-items-focus')).toHaveCount(1);

	await window.keyboard.press('Control+Enter');
	await expect.poll(() => activeFile(window)).toBe('hoge.md');
});

test('missing cards are filled in on the page of the selected item', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await createNotes(window);
	await search(window, 'quokka');
	await expectCardsToFollowResults(window, 8);

	// b-quokka comes first under both sort orders, so the cards are only rendered by the check
	await chooseSortOrder(window, 'k');
	await expectCardsToFollowResults(window, 8);
	await window.waitForTimeout(1500);
	await chooseSortOrder(window, 'l');
	// An item selected before Obsidian has sorted the results is followed to where it moves.
	await expect.poll(async () => (await resultNames(window))[1], { intervals: [20] }).toBe('g-note');
	await window.keyboard.press('ArrowDown');
	await window.keyboard.press('Control+]');
	await window.waitForTimeout(1500);

	const secondPage = (await resultNames(window)).slice(CARDS_PER_PAGE);
	await expect(window.locator(CARD_NAME)).toHaveText(secondPage.map((name) => `${name}.md`));
	await expect(window.locator(SELECTED_CARD)).toHaveAttribute('data-path', `${secondPage[0]}.md`);
	await window.keyboard.press('Control+Enter');
	await expect.poll(() => activeFile(window)).toBe(`${secondPage[0]}.md`);
});

test('cards are corrected while the results keep changing', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await createNotes(window);
	await search(window, 'quokka');
	await expectCardsToFollowResults(window, 8);
	await chooseSortOrder(window, 'g');
	await expectCardsToFollowResults(window, 8);
	await window.waitForTimeout(1500);

	// a new result every 300 ms for 6 s, all of them after the first two
	const done = window.evaluate(async () => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { vault } = (globalThis as any).app;
		for (let i = 0; i < 20; i++) {
			await vault.create(`b-quokka ${String(i).padStart(2, '0')}.md`, 'quokka');
			await new Promise((resolve) => setTimeout(resolve, 300));
		}
	});
	await expect(window.locator(CARD_NAME).nth(2)).toHaveText('b-quokka 00.md', { timeout: 3000 });
	await done;
	await expect(window.locator(CARD_NAME)).toHaveText(
		['a-note', 'b-quokka', 'b-quokka 00', 'b-quokka 01', 'b-quokka 02', 'b-quokka 03'].map(
			(name) => `${name}.md`,
		),
	);
});

test('cards loaded while the options modal is open do not focus the search box', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await window.evaluate(() => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { workspace } = (globalThis as any).app;
		const proto = Object.getPrototypeOf(workspace.getMostRecentLeaf());
		const { openFile } = proto;
		proto.openFile = async function (...args: unknown[]) {
			await openFile.apply(this, args);
			await new Promise((resolve) => setTimeout(resolve, 800));
		};
	});
	await search(window, 'hoge');
	await expect(window.locator(CARD_NAME)).toHaveText('hoge.md');

	await window.keyboard.press('Shift+Space');
	await expect(window.locator(OPTION_MODAL)).toBeVisible();
	const searchInput = window.getByRole('searchbox', { name: 'Search...' });
	// Obsidian moves the focus back into the modal at once, but a key pressed
	// before that is typed into the search box: look at the focus events.
	const focused = await searchInput.evaluate(async (el) => {
		let count = 0;
		const onFocus = () => count++;
		el.addEventListener('focus', onFocus);
		await new Promise((resolve) => setTimeout(resolve, 1200)); // the card is loaded meanwhile
		el.removeEventListener('focus', onFocus);
		return count;
	});
	expect(focused).toBe(0);
	await window.keyboard.press('h');
	await expect(searchInput).toHaveValue('hoge');
	expect(await currentSortOrder(window)).toBe('alphabeticalReverse');

	// the search box has the focus again once the modal is closed
	await window.keyboard.press('Escape');
	await expect(window.locator(OPTION_MODAL)).toHaveCount(0);
	await expect(searchInput).toBeFocused();
});

/** Create notes named `names` and list them by file name (A → Z). */
async function searchNotes(window: Page, names: string[]) {
	await createMatches(window, names);
	await search(window, 'numbat');
	await expectCardsToFollowResults(window, names.length);
	await chooseSortOrder(window, 'g');
	await expectCardsToFollowResults(window, names.length);
	// the plugin checks the cards for a while after a change: wait until it is over
	await window.waitForTimeout(1500);
}

async function createMatches(window: Page, names: string[]) {
	await window.evaluate(async (names) => {
		for (const name of names) {
			// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
			await (globalThis as any).app.vault.create(`${name}.md`, 'numbat');
		}
	}, names);
}

test('cards are filled in after a selection as more results are found', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await searchNotes(window, ['n1', 'n2']);

	await window.keyboard.press('ArrowDown');
	await expect(window.locator(SELECTED_CARD)).toHaveAttribute('data-path', 'n1.md');
	await createMatches(window, ['n3', 'n4', 'n5', 'n6', 'n7', 'n8']);
	await expectCardsToFollowResults(window, 8);
	await expect(window.locator(SELECTED_CARD)).toHaveAttribute('data-path', 'n1.md');

	await window.keyboard.press('Control+Enter');
	await expect.poll(() => activeFile(window)).toBe('n1.md');
});

const LIST_HIGHLIGHT = '.core-search-assistant_search-result-items-focus';

/** The selected file is `name` both in the result list and in the cards. */
async function expectSelected(window: Page, name: string) {
	await expect(window.locator(SELECTED_CARD)).toHaveCount(1);
	await expect(window.locator(SELECTED_CARD)).toHaveAttribute('data-path', `${name}.md`);
	await expect(window.locator(LIST_HIGHLIGHT)).toHaveCount(1);
	await expect(window.locator(`${LIST_HIGHLIGHT} .search-result-file-title .tree-item-inner`)).toHaveText(name);
}

/** Add a result above all the others and return as soon as it is there. */
async function insertOnTop(window: Page, name: string) {
	await createMatches(window, [name]);
	await expect
		.poll(async () => (await resultNames(window))[0], { intervals: [20] })
		.toBe(name);
}

test('the selection follows its file when another one takes its place', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await searchNotes(window, ['n1', 'n2']);

	await window.keyboard.press('ArrowDown');
	await expectSelected(window, 'n1');
	await insertOnTop(window, 'n0');
	await expectCardsToFollowResults(window, 3);
	await expectSelected(window, 'n1');

	await window.keyboard.press('ArrowDown');
	await expectSelected(window, 'n2');
	await window.keyboard.press('Control+Enter');
	await expect.poll(() => activeFile(window)).toBe('n2.md');
});

test('the cards turn to the page the selected file has moved to', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await searchNotes(window, ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8']);

	for (let i = 0; i < 6; i++) await window.keyboard.press('ArrowDown');
	await expectSelected(window, 'n6');
	await insertOnTop(window, 'n0');
	await expect(window.locator(CARD_NAME)).toHaveText(['n6.md', 'n7.md', 'n8.md']);
	await expectSelected(window, 'n6');

	// a key pressed before the plugin checks the cards
	await insertOnTop(window, 'n');
	await window.keyboard.press('ArrowDown');
	await expect(window.locator(CARD_NAME)).toHaveText(['n5.md', 'n6.md', 'n7.md', 'n8.md']);
	await expectSelected(window, 'n7');
});

test('actions apply to the selected file right after the results have moved', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	// do not touch the real clipboard
	await window.evaluate(() => {
		// biome-ignore lint/suspicious/noExplicitAny: records what is copied
		const g = globalThis as any;
		g.copied = [];
		navigator.clipboard.writeText = async (text) => {
			g.copied.push(text);
		};
	});
	await searchNotes(window, ['n1', 'n2']);
	const select = async () => {
		await window.keyboard.press('ArrowDown');
		await expect(window.locator(SELECTED_CARD)).toHaveCount(1);
	};
	const selectedName = async () =>
		(await window.locator(SELECTED_CARD).getAttribute('data-path'))?.replace('.md', '');
	const searchAgain = async () => {
		await search(window, '');
		await search(window, 'numbat');
		await window.waitForTimeout(1500);
	};

	await test.step('copy link', async () => {
		await select();
		expect(await selectedName()).toBe('n1');
		await insertOnTop(window, 'm9');
		await window.keyboard.press('Control+I');
		// biome-ignore lint/suspicious/noExplicitAny: records what is copied
		await expect.poll(() => window.evaluate(() => (globalThis as any).copied)).toEqual(['[[n1]]']);
	});
	await test.step('preview', async () => {
		await insertOnTop(window, 'm8');
		await window.keyboard.press('Control+Space');
		const modal = window.locator('.core-search-assistant_preview-modal');
		await expect(modal).toContainText('n1');
		await window.keyboard.press('Control+Space');
		await expect(modal).toHaveCount(0);
	});
	await test.step('open', async () => {
		await window.waitForTimeout(500); // the preview gives the hotkeys back after a while
		await insertOnTop(window, 'm7');
		await window.keyboard.press('Control+Enter');
		await expect.poll(() => activeFile(window)).toBe('n1.md');
	});
	await test.step('open in a new pane', async () => {
		await searchAgain();
		await select();
		const name = await selectedName();
		expect(name).toBe('m7');
		await insertOnTop(window, 'm6');
		await window.keyboard.press('Control+Shift+Enter');
		await expect.poll(() => activeFile(window)).toBe('m7.md');
	});
});

/** Change settings of this plugin, as the settings tab does. */
async function setSettings(window: Page, settings: Record<string, unknown>) {
	await window.evaluate((settings) => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { plugins } = (globalThis as any).app.plugins;
		Object.assign(plugins['obsidian-core-search-assistant-plugin'].settings, settings);
	}, settings);
}

/** Like searchNotes, for the modes in which no card appears by itself. */
async function searchNotesWithoutCards(window: Page, names: string[]) {
	await createMatches(window, names);
	await search(window, 'numbat');
	await expect.poll(async () => (await resultNames(window)).length).toBe(names.length);
	await chooseSortOrder(window, 'g');
	await expect.poll(() => resultNames(window)).toEqual(names);
}

const HIGHLIGHTED = `${LIST_HIGHLIGHT} .search-result-file-title .tree-item-inner`;

for (const centered of [false, true]) {
	test(`arrow keys scroll to a selected file that has moved far away (centered: ${centered})`, async () => {
		const window = await app.firstWindow();
		await settleVaultWindow(app, window);
		await setSettings(window, { autoPreviewMode: 'none', keepSelectedItemsCentered: centered });
		const numbers = Array.from({ length: 100 }, (_, i) => String(i).padStart(2, '0'));
		await createMatches(window, numbers.map((n) => `n${n}`));
		await search(window, 'numbat');
		await expect.poll(async () => (await resultNames(window))[0]).toMatch(/^n\d\d$/);
		await window.waitForTimeout(1500);
		await chooseSortOrder(window, 'g');
		await expect.poll(async () => (await resultNames(window))[0]).toBe('n00');
		await window.keyboard.press('ArrowDown');
		await expect(window.locator(HIGHLIGHTED)).toHaveText('n00');

		await createMatches(window, numbers.map((n) => `m${n}`));
		await expect.poll(async () => (await resultNames(window))[0]).toBe('m00');
		await window.waitForTimeout(1500);

		const list = window.locator('.workspace-leaf-content[data-type="search"] .search-result-container');
		for (const [key, name] of [['ArrowDown', 'n01'], ['ArrowDown', 'n02'], ['ArrowUp', 'n01']] as const) {
			await window.keyboard.press(key);
			await expect(window.locator(HIGHLIGHTED)).toHaveText(name);
			await expect(window.locator(HIGHLIGHTED)).toBeInViewport();
		}
		if (centered) {
			const offset = async () => {
				const item = await window.locator(LIST_HIGHLIGHT).boundingBox();
				const box = await list.boundingBox();
				if (!item || !box) return Number.NaN;
				return Math.abs(item.y + item.height / 2 - (box.y + box.height / 2));
			};
			await expect.poll(offset).toBeLessThan(30);
		}
	});
}

for (const autoPreviewMode of ['none', 'singleView', 'cardView']) {
	test(`a listed item can be selected after the selected file is gone (${autoPreviewMode})`, async () => {
		const window = await app.firstWindow();
		await settleVaultWindow(app, window);
		await setSettings(window, { autoPreviewMode, renderCardsManually: true });
		await searchNotesWithoutCards(window, ['n1', 'n2']);

		await window.keyboard.press('ArrowDown');
		await window.keyboard.press('ArrowDown');
		await expect(window.locator(HIGHLIGHTED)).toHaveText('n2');
		await window.evaluate(async () => {
			// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
			const { vault } = (globalThis as any).app;
			await vault.delete(vault.getFileByPath('n2.md'));
		});
		await expect.poll(() => resultNames(window)).toEqual(['n1']);
		await window.keyboard.press('ArrowDown');
		await expect(window.locator(HIGHLIGHTED)).toHaveText('n1');
		await window.keyboard.press('Control+Enter');
		await expect.poll(() => activeFile(window)).toBe('n1.md');
	});
}

async function deleteNote(window: Page, name: string) {
	await window.evaluate(async (path) => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { vault } = (globalThis as any).app;
		await vault.delete(vault.getFileByPath(path));
	}, `${name}.md`);
	await expect.poll(() => resultNames(window)).not.toContain(name);
}

for (const autoPreviewMode of ['none', 'cardView']) {
	test(`arrow keys go on from the position of a selected file that is gone (${autoPreviewMode})`, async () => {
		const window = await app.firstWindow();
		await settleVaultWindow(app, window);
		await setSettings(window, { autoPreviewMode, renderCardsManually: true });
		await searchNotesWithoutCards(window, ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8']);
		if (autoPreviewMode === 'cardView') {
			await window.keyboard.press('Enter');
			await expect(window.locator(CARD_NAME)).toHaveCount(CARDS_PER_PAGE);
		}
		const expectHighlighted = async (name: string) => {
			await expect(window.locator(HIGHLIGHTED)).toHaveText(name);
			if (autoPreviewMode === 'cardView') await expectSelected(window, name);
		};

		for (let i = 0; i < 7; i++) await window.keyboard.press('ArrowDown');
		await expectHighlighted('n7');
		await deleteNote(window, 'n7');
		await window.keyboard.press('ArrowDown');
		await expectHighlighted('n8'); // took the position of n7
		await deleteNote(window, 'n8');
		await window.keyboard.press('ArrowDown');
		await expectHighlighted('n6'); // the last one
		await deleteNote(window, 'n6');
		await window.keyboard.press('ArrowUp');
		await expectHighlighted('n5');
		for (let i = 0; i < 4; i++) await window.keyboard.press('ArrowUp');
		await expectHighlighted('n1');
		await deleteNote(window, 'n1');
		await window.keyboard.press('ArrowUp');
		await expectHighlighted('n2'); // the first one
	});
}

test('arrow keys select a result again after the selected file, the only result, is gone', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	const errors: Error[] = [];
	window.on('pageerror', (error) => errors.push(error));
	await setSettings(window, { autoPreviewMode: 'none' });
	await searchNotesWithoutCards(window, ['n1']);

	await window.keyboard.press('ArrowDown');
	await expect(window.locator(HIGHLIGHTED)).toHaveText('n1');
	await deleteNote(window, 'n1');
	await window.keyboard.press('ArrowDown');
	await window.keyboard.press('ArrowUp');
	await createMatches(window, ['n2', 'n3']);
	await expect.poll(() => resultNames(window)).toEqual(['n2', 'n3']);
	await expect(window.locator(LIST_HIGHLIGHT)).toHaveCount(0);
	await window.keyboard.press('ArrowDown');
	await expect(window.locator(HIGHLIGHTED)).toHaveText('n2');
	await window.keyboard.press('Control+Enter');
	await expect.poll(() => activeFile(window)).toBe('n2.md');
	expect(errors).toEqual([]);
});

test('a selected file is opened after it has been created again or renamed', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await setSettings(window, { autoPreviewMode: 'none' });
	await searchNotesWithoutCards(window, ['n1', 'n2', 'n3']);

	await window.keyboard.press('ArrowDown');
	await window.keyboard.press('ArrowDown');
	await deleteNote(window, 'n2');
	await createMatches(window, ['n2']);
	await expect.poll(() => resultNames(window)).toEqual(['n1', 'n2', 'n3']);
	await window.evaluate(async () => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { workspace } = (globalThis as any).app;
		const { openFile } = Object.getPrototypeOf(workspace.getMostRecentLeaf());
		// biome-ignore lint/suspicious/noExplicitAny: records the opened file
		Object.getPrototypeOf(workspace.getMostRecentLeaf()).openFile = function (file: any, ...rest: unknown[]) {
			// biome-ignore lint/suspicious/noExplicitAny: records the opened file
			(globalThis as any).openedDeletedFile = file.deleted;
			return openFile.call(this, file, ...rest);
		};
	});
	await window.keyboard.press('Control+Enter');
	await expect.poll(() => activeFile(window)).toBe('n2.md');
	// biome-ignore lint/suspicious/noExplicitAny: records the opened file
	expect(await window.evaluate(() => (globalThis as any).openedDeletedFile)).toBe(false);

	await search(window, '');
	await search(window, 'numbat');
	await expect.poll(() => resultNames(window)).toEqual(['n1', 'n2', 'n3']);
	await window.keyboard.press('ArrowDown');
	await expect(window.locator(HIGHLIGHTED)).toHaveText('n1');
	await window.evaluate(async () => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { vault, fileManager } = (globalThis as any).app;
		await fileManager.renameFile(vault.getFileByPath('n1.md'), 'n9.md');
	});
	await window.keyboard.press('Control+Enter');
	await expect.poll(() => activeFile(window)).toBe('n9.md');
});

test('cards rendered manually do not appear by themselves when the selected file moves', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await setSettings(window, { renderCardsManually: true });
	await searchNotesWithoutCards(window, ['n1', 'n2']);
	// choosing a sort order renders the cards: search again to be without them
	await search(window, 'numba');
	await search(window, 'numbat');
	await expect.poll(() => resultNames(window)).toEqual(['n1', 'n2']);
	await expect(window.locator(CARD_NAME)).toHaveCount(0);

	await window.keyboard.press('ArrowDown');
	await expect(window.locator(HIGHLIGHTED)).toHaveText('n1');
	await insertOnTop(window, 'n0');
	await window.keyboard.press('ArrowDown');
	await expect(window.locator(HIGHLIGHTED)).toHaveText('n2');
	await expect(window.locator(CARD_NAME)).toHaveCount(0);

	// cards already shown follow the selection
	await window.keyboard.press('Enter');
	await expect(window.locator(CARD_NAME)).toHaveText(['n0.md', 'n1.md', 'n2.md']);
	await window.keyboard.press('ArrowDown');
	await insertOnTop(window, 'n');
	await window.keyboard.press('ArrowDown');
	await expect(window.locator(CARD_NAME)).toHaveText(['n.md', 'n0.md', 'n1.md', 'n2.md']);
	await expectSelected(window, 'n1');
});

for (const autoPreviewMode of ['none', 'cardView']) {
	test(`the first result is opened when a key selected it before it was found (${autoPreviewMode})`, async () => {
		const window = await app.firstWindow();
		await settleVaultWindow(app, window);
		await setSettings(window, { autoPreviewMode });
		await search(window, 'numbat');
		await window.waitForTimeout(1500);

		await window.keyboard.press('ArrowDown');
		await createMatches(window, ['n1']);
		await expect.poll(() => resultNames(window)).toEqual(['n1']);
		await window.keyboard.press('Control+Enter');
		await expect.poll(() => activeFile(window)).toBe('n1.md');
	});
}

test('the highlight in the result list stays when the selected file is modified', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await searchNotes(window, ['n1', 'n2']);

	await window.keyboard.press('ArrowDown');
	await expectSelected(window, 'n1');
	await window.evaluate(async () => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { vault } = (globalThis as any).app;
		await vault.modify(vault.getFileByPath('n1.md'), 'numbat numbat');
	});
	await window.waitForTimeout(2000);
	await expectSelected(window, 'n1');
});

test('the result list does not scroll when the selection follows its file', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await createMatches(
		window,
		Array.from({ length: 80 }, (_, i) => `n${String(i).padStart(2, '0')}`),
	);
	await search(window, 'numbat');
	await expect(window.locator(CARD_NAME)).toHaveCount(CARDS_PER_PAGE);
	await chooseSortOrder(window, 'g');
	await expect(window.locator(CARD_NAME).first()).toHaveText('n00.md');
	await window.waitForTimeout(1500);
	await window.keyboard.press('ArrowDown');
	await window.keyboard.press('Control+]');
	await expect(window.locator(SELECTED_CARD)).toHaveAttribute('data-path', 'n06.md');

	const list = window.locator('.workspace-leaf-content[data-type="search"] .search-result-container');
	const scrollTop = () => list.evaluate((el) => Math.round(el.scrollTop));
	await list.evaluate((el) => {
		el.scrollTop = 600;
	});
	expect(await scrollTop()).toBe(600);
	await window.evaluate(async () => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { vault } = (globalThis as any).app;
		await vault.delete(vault.getFileByPath('n04.md'));
	});

	// n06 is now the last one of the first page
	await expect(window.locator(CARD_NAME)).toHaveText(
		['n00', 'n01', 'n02', 'n03', 'n05', 'n06'].map((name) => `${name}.md`),
	);
	await expect(window.locator(SELECTED_CARD)).toHaveAttribute('data-path', 'n06.md');
	expect(await scrollTop()).toBe(600);
});

test('cards of the remaining results are shown when the selected one is gone', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await searchNotes(window, ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8']);

	await window.keyboard.press('ArrowDown');
	await window.keyboard.press('Control+]');
	await expect(window.locator(SELECTED_CARD)).toHaveAttribute('data-path', 'n7.md');
	await window.evaluate(async () => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { vault } = (globalThis as any).app;
		for (const name of ['n5', 'n6', 'n7', 'n8']) {
			await vault.delete(vault.getFileByPath(`${name}.md`));
		}
	});
	await expectCardsToFollowResults(window, 4);
	await expect(window.locator(SELECTED_CARD)).toHaveCount(0);
});

test('cards are shown for results found after selecting without any result', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await search(window, 'numbat');
	await window.waitForTimeout(1500);

	await window.keyboard.press('ArrowDown');
	await window.keyboard.press('ArrowDown');
	await createMatches(window, ['n1', 'n2']);
	await expectCardsToFollowResults(window, 2);
	await expect(window.locator(SELECTED_CARD)).toHaveCount(0);
});

test('the result list does not scroll back to the selected item when the cards are corrected', async () => {
	const window = await app.firstWindow();
	await settleVaultWindow(app, window);
	await createMatches(
		window,
		Array.from({ length: 80 }, (_, i) => `n${String(i).padStart(2, '0')}`),
	);
	await search(window, 'numbat');
	await expect(window.locator(CARD_NAME)).toHaveCount(CARDS_PER_PAGE);
	await chooseSortOrder(window, 'g');
	await expect(window.locator(CARD_NAME).first()).toHaveText('n00.md');
	await window.waitForTimeout(1500);
	await window.keyboard.press('ArrowDown');

	const list = window.locator('.workspace-leaf-content[data-type="search"] .search-result-container');
	const scrollTop = () => list.evaluate((el) => Math.round(el.scrollTop));
	await list.evaluate((el) => {
		el.scrollTop = 200;
	});
	expect(await scrollTop()).toBe(200);
	await window.evaluate(async () => {
		// biome-ignore lint/suspicious/noExplicitAny: Obsidian internal API
		const { vault } = (globalThis as any).app;
		await vault.delete(vault.getFileByPath('n04.md'));
	});

	await expect(window.locator(CARD_NAME)).toHaveText(
		['n00', 'n01', 'n02', 'n03', 'n05', 'n06'].map((name) => `${name}.md`),
	);
	await expect(window.locator(SELECTED_CARD)).toHaveAttribute('data-path', 'n00.md');
	await expect(window.locator('.core-search-assistant_search-result-items-focus')).toHaveCount(1);
	expect(await scrollTop()).toBe(200);

	// selecting with a key still scrolls to the item
	await window.keyboard.press('ArrowDown');
	await expect.poll(scrollTop).toBeLessThan(200);
});
