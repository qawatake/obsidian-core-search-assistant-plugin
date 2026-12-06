export class ModeScope {
	private _depth = 0;
	// modals of this plugin (PreviewModal, OptionModal) currently open
	private _modalCount = 0;

	get inSearchMode(): boolean {
		return this._depth > 0;
	}

	get depth(): number {
		return this._depth;
	}

	push() {
		this._depth++;
	}

	pop() {
		this._depth--;
		if (this.depth < 0) {
			throw "[ERROR in Core Search Assistant] ModeScope.depth < 0";
		}
	}

	get modalOpen(): boolean {
		return this._modalCount > 0;
	}

	modalOpened() {
		this._modalCount++;
	}

	modalClosed() {
		this._modalCount = Math.max(0, this._modalCount - 1);
	}

	reset() {
		this._depth = 0;
	}
}
