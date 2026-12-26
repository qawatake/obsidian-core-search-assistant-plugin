import { ModeScope } from "ModeScope";
import {
	type CoreSearchAssistantEvents,
	EVENT_SEARCH_RESULT_ITEM_DETECTED,
	EVENT_SEARCH_RESULTS_CHANGED,
	EVENT_SORT_ORDER_CHANGED,
} from "SearchEvents";
import { parseCardLayout } from "Setting";
import { OptionModal } from "components/OptionModal";
import { PreviewModal } from "components/PreviewModal";
import type { SearchComponentInterface } from "interfaces/SearchComponentInterface";
import type CoreSearchAssistantPlugin from "main";
import * as obsidian from "obsidian";
import {
	type Debouncer,
	debounce,
	Notice,
	type SearchResultItem,
	type TFile,
} from "obsidian";
import CardViewComponent from "ui/CardViewComponent.svelte";
import Outline from "ui/Outline.svelte";
import WorkspacePreview from "ui/WorkspacePreview.svelte";
import { generateInternalLinkFrom } from "utils/Link";
import { delay, retry } from "utils/Util";

const DELAY_TO_RELOAD_IN_MILLISECOND = 1000;
const RETRY_INTERVAL = 1;
const RETRY_TRIALS = 1000;
const DELAY_TO_RENDER_CARD_VIEW_ON_ENTRY_IN_MILLISECOND = 100;

export class Controller extends obsidian.Component {
	private readonly app: obsidian.App;
	private readonly plugin: CoreSearchAssistantPlugin;
	private readonly searchInterface: SearchComponentInterface;
	private readonly events: CoreSearchAssistantEvents;
	private readonly modeScope: ModeScope;

	// children
	private outline: Outline | undefined;
	private cardViewComponent: CardViewComponent | undefined;
	private workspacePreviewComponent: WorkspacePreview | undefined;

	// debouncer
	private cardViewCheckDebouncer: Debouncer<[], void>;

	// state variables
	private currentFocusId: number | undefined;
	private focusedFile: TFile | undefined; // the selected file, which currentFocusId may no longer point to
	private countSearchItemDetected: number;

	// closures
	private _detachHotkeys: (() => void) | undefined;
	private _layoutChanged: (() => Promise<boolean>) | undefined;
	private _restoreOppositeSidedock: (() => void) | undefined;

	constructor(
		app: obsidian.App,
		plugin: CoreSearchAssistantPlugin,
		events: CoreSearchAssistantEvents,
		searchInterface: SearchComponentInterface,
	) {
		super();
		this.app = app;
		this.plugin = plugin;
		this.events = events;
		this.searchInterface = searchInterface;
		this.modeScope = new ModeScope();
		this.cardViewCheckDebouncer = debounce(
			this.onCheckCardView,
			DELAY_TO_RELOAD_IN_MILLISECOND,
			false, // otherwise the check would be put off as long as the results keep changing
		);

		// state variables
		this.countSearchItemDetected = 0;
	}

	override onunload() {
		this.exit();
	}

	override onload() {
		this.saveLayout(); // use to check whether to renew controller
		this.setSearchModeTriggers();
	}

	async enter() {
		if (this.modeScope.inSearchMode) {
			return;
		}
		// enter search mode before awaiting so that focus + input in a row does not enter twice and leak a hotkey scope
		this.modeScope.push();
		try {
			this.setHotkeys();
			this.addChildren();
			if (this.plugin.settings?.autoToggleSidebar) {
				this.collapseOppositeSidedock();
			}
			if (this.shouldDetectSearchItems) {
				this.searchInterface.startWatching(this.events);
				// delay to render cards after expanding sidebar
				await delay(DELAY_TO_RENDER_CARD_VIEW_ON_ENTRY_IN_MILLISECOND);
				if (!this.modeScope.inSearchMode) return;
				this.renewCardViewPage();
				this.cardViewCheckDebouncer();
			}
		} catch (err) {
			this.exit();
			throw err;
		}
	}

	reset() {
		if (!this.modeScope.inSearchMode) {
			return;
		}
		this.forget();
		this.unfocus();
		this.cardViewComponent?.["detachCards"]();
		this.countSearchItemDetected = 0;
		if (this.shouldDetectSearchItems) {
			// necessary because no item is detected when the results are only reordered below the first one
			this.cardViewCheckDebouncer();
		}
	}

	exit(reason?: SearchModeExitReason) {
		if (!this.modeScope.inSearchMode) {
			return;
		}
		this.reset();
		this.detachHotkeys();
		this.removeChildren();

		if (this.shouldCollapseSidedock(reason)) {
			this.collapseSidedock();
		}
		if (this.plugin.settings?.autoToggleSidebar) {
			this.restoreOppositeSidedock();
		}

		this.countSearchItemDetected = 0;
		this.searchInterface.stopWatching();

		this.unfocus();
		this.modeScope.reset();
	}

	focus() {
		if (this.currentFocusId === undefined) {
			return;
		}
		this.focusedFile = this.searchInterface.getResultItemAt(
			this.currentFocusId,
		)?.file;
		this.searchInterface.focusOn(this.currentFocusId);
		this.cardViewComponent?.["focusOn"](this.currentFocusId);
	}

	open(direction?: obsidian.SplitDirection) {
		const { focusedItem } = this;
		if (!focusedItem) {
			return;
		}
		this.searchInterface.open(focusedItem.file, direction);
	}

	async renewCardViewPage() {
		if (this.plugin.settings?.autoPreviewMode !== "cardView") return;

		this.cardViewComponent?.["detachCards"]();
		this.cardViewComponent?.["renderPage"](this.filesToBeRendered());
		if (this.currentFocusId !== undefined) {
			this.cardViewComponent?.["focusOn"](this.currentFocusId);
		}
	}

	private filesToBeRendered(): TFile[] {
		const cardsPerPage = this.cardsPerPage();
		if (cardsPerPage === undefined) {
			return [];
		}
		const pageId = Math.floor((this.currentFocusId ?? 0) / cardsPerPage);

		const items = this.plugin.searchInterface?.resultItems;
		if (!items) return [];
		return items.slice(pageId * cardsPerPage).map((item) => item.file);
	}

	private collapseSidedock() {
		this.searchInterface.collapseSidedock();
	}

	private collapseOppositeSidedock() {
		const collapsed = this.searchInterface.oppositeSidedock?.collapsed;
		this.searchInterface.collapseOppositeSidedock();
		this._restoreOppositeSidedock = () => {
			if (collapsed === false) {
				this.searchInterface.expandOppositeSidedock();
			}
		};
	}

	private restoreOppositeSidedock() {
		const restoreOppositeSidedock = this._restoreOppositeSidedock;
		if (restoreOppositeSidedock === undefined) {
			return undefined;
		}
		return restoreOppositeSidedock();
	}

	private addChildren() {
		this.removeChildren();

		const { settings } = this.plugin;
		if (settings === undefined) {
			throw "[ERROR in Core Search Assistant] failed to addChildren: failed to read setting";
		}
		this.outline = new Outline({
			target: document.body,
			props: {
				lineWidth: settings.outlineWidth,
			},
		});
		if (settings.autoPreviewMode === "cardView") {
			this.renewCardViewComponent();
		}
	}

	private removeChildren() {
		this.outline?.$destroy();
		this.outline = undefined;
		this.cardViewComponent?.$destroy();
		this.cardViewComponent = undefined;
		this.workspacePreviewComponent?.$destroy();
		this.workspacePreviewComponent = undefined;
	}

	private forget() {
		this.currentFocusId = undefined;
		this.focusedFile = undefined;
		this.countSearchItemDetected = 0;
	}

	private navigateForward() {
		if (this.focusedFileGone) {
			this.focusNear(this.currentFocusId ?? 0);
			return;
		}
		this.followFocusedFile();
		let updated = true;
		const numResults = this.searchInterface.count() ?? 0;

		// update currentFucusId
		if (this.currentFocusId === undefined) {
			this.currentFocusId = 0;
		} else {
			this.currentFocusId++;
			if (this.currentFocusId >= numResults) {
				this.currentFocusId = numResults - 1;
				updated = false;
			}
		}

		if (!updated) return;

		const { settings } = this.plugin;
		if (!settings) return;
		if (
			settings.autoPreviewMode === "cardView" &&
			this.shouldTransitNextPageInCardView()
		) {
			this.renewCardViewPage();
		} else if (settings.autoPreviewMode === "singleView") {
			this.renewWorkspacePreviewComponent();
		}

		this.focus();
	}

	private navigateBack() {
		if (this.focusedFileGone) {
			this.focusNear((this.currentFocusId ?? 0) - 1);
			return;
		}
		this.followFocusedFile();
		if (this.currentFocusId === undefined) {
			return;
		}

		let updated = true;
		this.currentFocusId--;
		if (this.currentFocusId < 0) {
			this.currentFocusId = 0;
			updated = false;
		}
		if (!updated) return;

		const { settings } = this.plugin;
		if (!settings) return;
		if (
			settings.autoPreviewMode === "cardView" &&
			this.shouldTransitPreviousPageInCardView()
		) {
			this.renewCardViewPage();
		} else if (settings.autoPreviewMode === "singleView") {
			this.renewWorkspacePreviewComponent();
		}

		this.focus();
	}

	/** Select the item at the position, or the closest one if there is none. */
	private focusNear(pos: number) {
		const last = this.searchInterface.count() - 1;
		if (last < 0) return; // decide when there are results again
		this.currentFocusId = Math.max(0, Math.min(pos, last));
		if (this.cardsShown) {
			this.renewCardViewPage();
		} else if (this.plugin.settings?.autoPreviewMode === "singleView") {
			this.renewWorkspacePreviewComponent();
		}
		this.focus();
	}

	private moveToNextPage() {
		this.followFocusedFile();
		const pageId = this.pageId;
		if (pageId === undefined) return;
		const pageCount = this.pageCount;
		if (pageCount === undefined) return;
		if (pageId >= pageCount - 1) return;
		const cardsPerPage = this.cardsPerPage();
		if (cardsPerPage === undefined) return;
		this.currentFocusId = cardsPerPage * (pageId + 1);

		this.renewCardViewPage();
		this.focus();
	}

	private moveToPreviousPage() {
		this.followFocusedFile();
		const pageId = this.pageId;
		if (pageId === undefined) return;
		const pageCount = this.pageCount;
		if (pageCount === undefined) return;
		if (pageId <= 0) return;
		const cardsPerPage = this.cardsPerPage();
		if (cardsPerPage === undefined) return;
		this.currentFocusId = cardsPerPage * (pageId - 1);

		this.renewCardViewPage();
		this.focus();
	}

	private unfocus() {
		this.searchInterface.unfocus();
	}

	private openPreviewModal() {
		const { focusedItem } = this;
		if (!focusedItem) {
			return;
		}
		new PreviewModal(this.app, this.plugin, this.modeScope, focusedItem).open();
	}

	private shouldTransitNextPageInCardView(): boolean {
		if (this.currentFocusId === undefined || this.currentFocusId === 0) {
			return false;
		}
		if (!this.plugin.settings) {
			return false;
		}
		const [row, column] = parseCardLayout(this.plugin.settings.cardViewLayout);
		const cardsPerPage = row * column;
		return this.currentFocusId % cardsPerPage === 0;
	}

	private shouldTransitPreviousPageInCardView(): boolean {
		if (!this.plugin.settings) {
			return false;
		}
		const [row, column] = parseCardLayout(this.plugin.settings.cardViewLayout);
		const cardsPerPage = row * column;

		if (this.currentFocusId === undefined) {
			return false;
		}
		return (this.currentFocusId + 1) % cardsPerPage === 0;
	}

	private get pageId(): number | undefined {
		if (this.currentFocusId === undefined) return undefined;
		const cardsPerPage = this.cardsPerPage();
		if (cardsPerPage === undefined) return undefined;
		const pageId = Math.floor(this.currentFocusId / cardsPerPage);
		return pageId;
	}

	private get pageCount(): number | undefined {
		const numResults = this.plugin.searchInterface?.count();
		const cardsPerPage = this.cardsPerPage();
		if (cardsPerPage === undefined) return undefined;
		const pageCount = Math.ceil((numResults ?? 0) / cardsPerPage);
		return pageCount;
	}

	private cardsPerPage(): number | undefined {
		if (!this.plugin.settings) {
			return undefined;
		}

		const [row, column] = parseCardLayout(this.plugin.settings.cardViewLayout);
		return row * column;
	}

	/**
	 * check layout change
	 * use for detecting whether layout-change really occurs
	 * @returns callback which returns
	 */
	private saveLayout() {
		this.app.workspace.onLayoutReady(async () => {
			const inputEl = await retry(
				() => this.searchInterface.searchInputEl,
				RETRY_INTERVAL,
				RETRY_TRIALS,
			);
			this._layoutChanged = async () =>
				inputEl !==
				(await retry(
					() => this.searchInterface.searchInputEl,
					RETRY_INTERVAL,
					RETRY_TRIALS,
				));
		});
	}

	async layoutChanged(): Promise<boolean> {
		const shouldRenewController = await this._layoutChanged?.();
		if (shouldRenewController === undefined) {
			throw "[ERROR in Core Search Assistant] failed to renewRequired: saveLayout was not called.";
		}
		return shouldRenewController;
	}

	private setSearchModeTriggers() {
		this.registerEvent(
			this.events.on(
				EVENT_SEARCH_RESULT_ITEM_DETECTED,
				this.onSearchResultItemDetected,
			),
		);

		this.registerEvent(
			this.events.on(EVENT_SEARCH_RESULTS_CHANGED, this.onSearchResultsChanged),
		);

		this.registerEvent(
			this.events.on(EVENT_SORT_ORDER_CHANGED, this.onSortOrderChanged),
		);

		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				if (
					this.modeScope.inSearchMode &&
					leaf &&
					leaf !== this.searchInterface.searchLeaf
				) {
					this.exit({ id: "leaf", leaf });
				}
			}),
		);

		this.app.workspace.onLayoutReady(async () => {
			const appContainerEl = await retry(
				() => this.app.dom.appContainerEl,
				RETRY_INTERVAL,
				RETRY_TRIALS,
			);
			if (appContainerEl === undefined) {
				throw "[ERROR in Core Search Assistant] failed to find the app container element";
			}

			const inputEl = await retry(
				() => this.plugin.searchInterface?.searchInputEl,
				RETRY_INTERVAL,
				RETRY_TRIALS,
			);
			if (inputEl === undefined) {
				throw "[ERROR in Core Search Assistant] failed to find the search input form.";
			}

			// card view should refresh
			const matchingCaseButtonEl = await retry(
				() => this.plugin.searchInterface?.matchingCaseButtonEl,
				RETRY_INTERVAL,
				RETRY_TRIALS,
			);
			if (matchingCaseButtonEl === undefined) {
				throw "[ERROR in Core Search Assistant] failed to find the matching case button.";
			}

			// by using appContainerEl instead of document, can ignore menu element appearing when changeSortOrderEl clicked
			this.registerDomEvent(appContainerEl, "click", (evt) => {
				const targetEl = evt.target;
				if (!(targetEl instanceof HTMLElement)) {
					return;
				}
				// search panel
				if (
					this.plugin.searchInterface?.searchLeaf?.containerEl.contains(
						targetEl,
					)
				) {
					if (!this.plugin.searchInterface.isBuiltInElementToOpenFile(targetEl))
						return;
				}
				// search tab header
				if (this.plugin.searchInterface?.tabHeaderEl?.contains(targetEl)) {
					return;
				}
				// buttons to show more context
				// this button element has no parent, so we must check it directly
				if (this.plugin.searchInterface?.isShowMoreContextButton(targetEl)) {
					return;
				}
				if (this.modeScope.inSearchMode && !this.modeScope.modalOpen) {
					this.exit({ id: "mouse", event: evt });
				}
			});
			this.registerDomEvent(matchingCaseButtonEl, "click", () => {
				if (this.modeScope.inSearchMode) {
					this.reset();
				}
			});

			// x "keydown" → capture Ctrl + Enter key
			// x "keypress" → do not recognize Backspace key
			this.registerDomEvent(inputEl, "input", () => {
				if (!this.modeScope.inSearchMode) {
					this.enter();
				}
				this.reset();
			});
			// reload card view
			// Enter key is not recognized by input event
			this.registerDomEvent(inputEl, "keypress", (evt) => {
				if (evt.key !== "Enter") {
					return;
				}
				if (!this.modeScope.inSearchMode) {
					this.enter();
				}
				this.reset();
			});
			this.registerDomEvent(inputEl, "focus", () => {
				if (!this.modeScope.inSearchMode) {
					this.enter();
				}
			});
		});
	}

	private setHotkeys() {
		this.detachHotkeys();
		const hotkeyMap = this.plugin.settings?.searchModeHotkeys;
		if (!hotkeyMap) return;

		const scope = new obsidian.Scope(this.app.scope);
		this.app.keymap.pushScope(scope);
		// set before registering so that a throw below does not leave the scope on the keymap
		this._detachHotkeys = () => {
			this.app.keymap.popScope(scope);
		};

		hotkeyMap.selectNext.forEach((hotkey) => {
			scope.register(hotkey.modifiers, hotkey.key, (evt: KeyboardEvent) => {
				evt.preventDefault(); // ← necessary to stop cursor in search input
				this.navigateForward();
			});
		});
		hotkeyMap.selectPrevious.forEach((hotkey) => {
			scope.register(hotkey.modifiers, hotkey.key, (evt: KeyboardEvent) => {
				evt.preventDefault();
				this.navigateBack();
			});
		});
		hotkeyMap.open.forEach((hotkey) => {
			scope.register(hotkey.modifiers, hotkey.key, (evt: KeyboardEvent) => {
				evt.preventDefault(); // ← necessary to prevent renew query, which triggers item detection events
				this.open();
				this.exit();
			});
		});
		hotkeyMap.openInNewPane.forEach((hotkey) => {
			scope.register(hotkey.modifiers, hotkey.key, (evt: KeyboardEvent) => {
				evt.preventDefault();
				this.open(this.plugin.settings?.splitDirection);
				this.exit();
			});
		});
		hotkeyMap.previewModal.forEach((hotkey) => {
			scope.register(hotkey.modifiers, hotkey.key, () => {
				if (this.app.vault.config.legacyEditor) {
					return;
				}
				this.openPreviewModal();
			});
		});
		hotkeyMap.showOptions.forEach((hotkey) => {
			scope.register(hotkey.modifiers, hotkey.key, () => {
				new OptionModal(this.app, this.plugin, this.modeScope).open();
			});
		});
		hotkeyMap.nextPage.forEach((hotkey) => {
			scope.register(hotkey.modifiers, hotkey.key, () => {
				if (this.plugin.settings?.autoPreviewMode === "cardView") {
					this.moveToNextPage();
				}
			});
		});
		hotkeyMap.previousPage.forEach((hotkey) => {
			scope.register(hotkey.modifiers, hotkey.key, () => {
				if (this.plugin.settings?.autoPreviewMode === "cardView") {
					this.moveToPreviousPage();
				}
			});
		});
		hotkeyMap.copyLink.forEach((hotkey) => {
			scope.register(hotkey.modifiers, hotkey.key, () => {
				const item = this.focusedFile
					? this.focusedItem
					: this.searchInterface.getResultItemAt(0);
				if (!item) return;
				const { file } = item;
				const internalLink = generateInternalLinkFrom(this.app, file);
				navigator.clipboard.writeText(internalLink);
				new Notice("Copy wiki link!");
			});
		});
		scope.register([], "Escape", (evt) => {
			evt.preventDefault(); // to prevent esc key from triggering callback to clear the input form, which was introduced in Obsidian v0.15.6.
			this.exit();
		});

		scope.register([], "Enter", (evt) => {
			setTimeout(this.focusOnInput, 100); // neccesary because otherwise focus + enter triggers submit events

			const shouldRenderCardsManually =
				this.plugin.settings?.autoPreviewMode === "cardView" &&
				this.plugin.settings.renderCardsManually;
			if (shouldRenderCardsManually) {
				evt.preventDefault(); // prevent submit to stop renewing search results
				this.reset();
				this.renewCardViewPage();
			}
		});
	}

	private detachHotkeys() {
		const detachHotkeys = this._detachHotkeys;
		if (detachHotkeys === undefined) {
			return;
		}
		this._detachHotkeys = undefined;
		detachHotkeys();
	}

	private get onSearchResultItemDetected(): () => void {
		return () => {
			if (this.plugin.settings?.autoPreviewMode !== "cardView") {
				return;
			}
			// ↓ is necessary because items are detected at an unexpected timing.
			if (this.currentFocusId !== undefined) {
				return;
			}

			if (this.countSearchItemDetected === 0) {
				this.cardViewComponent?.["detachCards"]();
			}

			const item = this.searchInterface.getResultItemAt(
				this.countSearchItemDetected,
			);
			if (!item) return;
			this.cardViewComponent?.["addCard"](item.file);
			this.cardViewCheckDebouncer();
			this.countSearchItemDetected++;
		};
	}

	/** the result of the selected file, wherever it is now; undefined if it has left the results */
	private get focusedItem(): SearchResultItem | undefined {
		if (!this.focusedFile) {
			// selected before there was any result
			return this.currentFocusId === undefined
				? undefined
				: this.searchInterface.getResultItemAt(this.currentFocusId);
		}
		return this.searchInterface.resultItems.find(
			// not the same object if the file has been deleted and created again
			(item) => item.file.path === this.focusedFile?.path,
		);
	}

	private get focusedFileGone(): boolean {
		return this.focusedFile !== undefined && this.focusedItem === undefined;
	}

	/**
	 * Make currentFocusId, the cards and the highlight agree with the selected file after the results have changed.
	 * Does not scroll the results. Does nothing if the file has left the results.
	 */
	private followFocusedFile() {
		const { focusedItem } = this;
		if (!focusedItem) return;
		this.focusedFile = focusedItem.file;
		const pos = this.searchInterface.resultItems.indexOf(focusedItem);
		const moved = pos !== this.currentFocusId;
		this.currentFocusId = pos;
		if (
			(moved && this.cardsShown) ||
			(this.shouldDetectSearchItems && !this.cardsCorrect)
		) {
			this.renewCardViewPage();
		}
		// even if not moved, because Obsidian makes a new element when it searches the file again
		this.searchInterface.highlight(pos);
	}

	private dropSelection() {
		const { cardsShown } = this;
		this.reset();
		if (cardsShown) this.renewCardViewPage();
		// otherwise the next item detected would detach the cards just rendered
		this.countSearchItemDetected = Math.min(
			this.searchInterface.count(),
			this.cardsPerPage() ?? 0,
		);
	}

	/** false if cards are rendered manually and have not been yet */
	private get cardsShown(): boolean {
		return (
			this.shouldDetectSearchItems ||
			(this.cardViewComponent?.["hasCards"]() ?? false)
		);
	}

	private get cardsCorrect(): boolean {
		return (
			this.cardViewComponent?.["checkCardsRenderedCorrectly"](
				this.filesToBeRendered(),
			) ?? true
		);
	}

	private get shouldDetectSearchItems(): boolean {
		return (
			this.plugin.settings?.autoPreviewMode === "cardView" &&
			this.plugin.settings.renderCardsManually === false
		);
	}

	/** whether something that took the focus may give it back to the search box */
	get canFocusSearchInput(): boolean {
		// focusing the search box enters search mode, and a modal gives the focus back by itself when it is closed
		return this.modeScope.inSearchMode && !this.modeScope.modalOpen;
	}

	private get onSearchResultsChanged(): () => void {
		return () => {
			// an item inserted between others or removed is not detected as a new item,
			// and new items are ignored while an item is selected
			this.cardViewCheckDebouncer();
		};
	}

	private renewCardViewComponent() {
		this.cardViewComponent?.$destroy();
		const { settings } = this.plugin;
		if (!settings) return;
		const focusEl = this.searchInterface.searchInputEl;
		if (!focusEl) return;
		const layout = parseCardLayout(settings.cardViewLayout);
		this.app.workspace.onLayoutReady(() => {
			if (!this.modeScope.inSearchMode) {
				return;
			}
			this.cardViewComponent?.$destroy();
			const containerEl = this.app.workspace.rootSplit.containerEl;
			const cardViewComponent = new CardViewComponent({
				target: containerEl,
				props: {
					layout: layout,
					focusEl: focusEl,
				},
			});
			cardViewComponent.$on("should-destroy", () => {
				this.exit();
			});
			this.cardViewComponent = cardViewComponent;
		});
	}

	private renewWorkspacePreviewComponent() {
		this.workspacePreviewComponent?.$destroy();
		if (this.currentFocusId === undefined) return;
		const focusEl = this.searchInterface.searchInputEl;
		if (!focusEl) return;
		const item = this.searchInterface.getResultItemAt(this.currentFocusId);
		if (!item) return;
		this.app.workspace.onLayoutReady(() => {
			if (!this.modeScope.inSearchMode) {
				return;
			}
			this.workspacePreviewComponent?.$destroy();
			const containerEl = this.app.workspace.rootSplit.containerEl;
			const workspacePreviewComponent = new WorkspacePreview({
				target: containerEl,
				props: {
					file: item.file,
					matches: item.result.content ?? [],
					focusEl: focusEl,
				},
			});
			this.workspacePreviewComponent = workspacePreviewComponent;
		});
	}

	private get focusOnInput(): () => Promise<void> {
		return async () => {
			const inputEl = await retry(
				() => this.plugin.searchInterface?.searchInputEl,
				RETRY_INTERVAL,
				RETRY_TRIALS,
			);
			if (inputEl === undefined) {
				throw "[ERROR in Core Search Assistant] failed to find the search input form.";
			}
			inputEl.focus();
		};
	}

	private get onSortOrderChanged(): () => void {
		return () => {
			this.reset();
			if (this.plugin.settings?.autoPreviewMode === "cardView") {
				this.renewCardViewPage();
			}
		};
	}

	private shouldCollapseSidedock(reason?: SearchModeExitReason): boolean {
		if (!this.plugin.settings?.autoToggleSidebar) {
			return false;
		}
		if (reason === undefined) {
			return true;
		}
		if (reason.id === "leaf") {
			// e.g. another view in the same sidebar became active
			return reason.leaf.getRoot() !== this.searchInterface.sideDock;
		}
		if (reason.id !== "mouse") {
			return true;
		}
		const targetEl = reason.event.target;
		if (!(targetEl instanceof HTMLElement)) {
			return true;
		}
		return !this.searchInterface.sideDock?.containerEl.contains(targetEl);
	}

	private get onCheckCardView(): () => void {
		return () => {
			if (!this.cardViewComponent) return;
			this.followFocusedFile();
			if (this.focusedItem) return;
			if (this.currentFocusId === undefined && this.cardsCorrect) return;
			this.dropSelection();
		};
	}
}

type SearchModeExitReason =
	| SearchModeExitByMouse
	| SearchModeExitByKeyboard
	| SearchModeExitOnOpeningFile
	| SearchModeExitOnLeafChange
	| SearchModeExitUnknownReason;

interface SearchModeExitByMouse {
	id: "mouse";
	event: MouseEvent;
}

interface SearchModeExitByKeyboard {
	id: "keyboard";
	event: KeyboardEvent;
}

interface SearchModeExitOnOpeningFile {
	id: "file";
}

interface SearchModeExitOnLeafChange {
	id: "leaf";
	leaf: obsidian.WorkspaceLeaf;
}

interface SearchModeExitUnknownReason {
	id: "unknown";
}
