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
	// A card focuses the search box once its content is loaded. If that happened
	// while the modal is open, the key would also be typed into the search box.
	await expect(window.locator(CARD_NAME).first()).toBeVisible();
	await window.waitForTimeout(500);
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
