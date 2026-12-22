import { computed, ref, nextTick } from "vue";
import { QueuedMutex } from "@/utils/mutex";

/**
 * Composable for the two item inputs: the barcode field and the name search.
 *
 * Barcodes (typed in the barcode field, or caught by the scanner listener) are
 * added to the cart; the name search only searches. There is no mode to switch.
 *
 * Concurrency model:
 *   - The code is **snapshotted** and its input cleared immediately, so the
 *     next scan starts into a clean field.
 *   - The snapshot is pushed into a {@link QueuedMutex}-backed queue
 *     (`processBarcodeScan`), which processes barcode lookups sequentially.
 *   - This guarantees no barcode is ever lost, even when scanning different
 *     items faster than the API can respond (~50 ms between scans).
 *   - The visible results are snapshotted with the text, so a name search
 *     that misses as a barcode can still add its single visible result.
 *
 * @param {Object} options
 * @param {Object} options.itemStore          - Pinia item-search store
 * @param {(item: Object, autoAdd: boolean) => boolean} options.onItemFound
 *        Component's selectItem(). Returns true if item was accepted.
 * @param {Object} options.showWarning        - useToast().showWarning
 */
export function useSearchInput({ itemStore, onItemFound, showWarning }) {
	// --- Reactive state (exposed) ---
	const searchInputRef = ref(null);
	const barcodeInputRef = ref(null);
	// Result highlighted with the arrow keys (-1 = none)
	const highlightedIndex = ref(-1);
	const highlightedCode = computed(
		() => itemStore.filteredItems?.[highlightedIndex.value]?.item_code ?? null
	);

	// --- Internal (non-reactive) ---
	const barcodeQueue = new QueuedMutex({ timeout: 10000, name: "BarcodeSearch" });

	// ---- Focus ----

	function focusSearchInput() {
		nextTick(() => {
			if (searchInputRef.value) {
				searchInputRef.value.focus();
			}
		});
	}

	// ---- Clear ----

	/** Atomic clear: store -> DOM input.value */
	function clearSearchAndResetInput() {
		highlightedIndex.value = -1;
		itemStore.clearSearch();
		if (searchInputRef.value) {
			searchInputRef.value.value = "";
		}
	}

	// ---- Event handlers ----

	function handleKeyDown(event) {
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			const count = itemStore.searchTerm?.trim() ? itemStore.filteredItems?.length || 0 : 0;
			if (!count) return;
			event.preventDefault();
			const step = event.key === "ArrowDown" ? 1 : -1;
			highlightedIndex.value = Math.min(
				count - 1,
				Math.max(0, highlightedIndex.value + step)
			);
			return;
		}
		if (event.key === "Escape") {
			clearSearchAndResetInput();
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();

			// Snapshot the barcode and the visible results NOW, before anything overwrites them
			const barcode = searchInputRef.value?.value?.trim() || itemStore.searchTerm?.trim();
			const visibleItems = itemStore.searchTerm?.trim()
				? [...(itemStore.filteredItems || [])]
				: [];
			const highlighted = visibleItems[highlightedIndex.value];
			if (barcode) {
				// Clear input immediately so next scan starts clean
				clearSearchAndResetInput();

				// Highlighted result: add it directly
				if (highlighted) {
					onItemFound(highlighted, false);
					focusSearchInput();
					return;
				}

				// Queue the search with the captured barcode
				processBarcodeScan(barcode, { visibleItems, onSettled: focusSearchInput });
			}
			return;
		}
	}

	/** Enter in the barcode field adds the item; the field stays focused for the next code. */
	function handleBarcodeKeyDown(event) {
		const input = event.target;
		if (event.key === "Escape") {
			input.value = "";
			return;
		}
		if (event.key !== "Enter") return;
		event.preventDefault();
		const barcode = input.value.trim();
		input.value = "";
		if (barcode) addBarcode(barcode);
	}

	/** Name search only: updates the displayed items (the store debounces the lookup). */
	function handleSearchInput(event) {
		const value = event.target.value;

		// Guard: ignore stale empty events after search was already cleared
		if (!value && !itemStore.searchTerm) {
			return;
		}

		itemStore.setSearchTerm(value);
		highlightedIndex.value = -1;
	}

	/** Clicking the search input selects its text so the next scan or typing replaces it. */
	function handleSearchClick() {
		searchInputRef.value?.select();
	}

	/**
	 * Queue a barcode scan for sequential processing.
	 *
	 * The barcode string is already captured (snapshotted) by the caller —
	 * it is never read from shared state here. The {@link QueuedMutex}
	 * ensures scans execute one at a time so every scan is resolved before
	 * the next begins, preventing double-adds and lost barcodes.
	 *
	 * Lookup: exact barcode match via `itemStore.searchByBarcode()`.
	 * If the barcode is not found, adds the single visible result; with several
	 * results it restores the query and asks the cashier to pick; otherwise
	 * shows a "not found" warning.
	 *
	 * @param {string}   barcode - Pre-captured barcode value
	 * @param {Object}   [options]
	 * @param {boolean}  [options.autoAdd] - When true, item is added without user click
	 * @param {Array}    [options.visibleItems] - Results that were visible when Enter was pressed
	 * @param {Function} [options.onSettled] - Runs after the lookup, whatever its outcome
	 */
	function processBarcodeScan(
		barcode,
		{ autoAdd = false, visibleItems = [], onSettled = () => {} } = {}
	) {
		barcodeQueue.withLock(async () => {
			try {
				const item = await itemStore.searchByBarcode(barcode);
				if (item) {
					onItemFound(item, autoAdd && !item._pickUom);
					onSettled();
					return;
				}
			} catch (error) {
				console.error("Barcode API error:", error);
			}

			// Barcode not found — fall back to the results snapshotted on Enter
			if (visibleItems.length === 1) {
				onItemFound(visibleItems[0], false);
				onSettled();
				return;
			}
			if (visibleItems.length > 1) {
				// Restore the query unless a new scan has started
				if (!searchInputRef.value?.value && !itemStore.searchTerm) {
					itemStore.setSearchTerm(barcode);
					if (searchInputRef.value) searchInputRef.value.value = barcode;
				}
				showWarning(
					__(
						"No barcode matches «{0}». Pick from the results or scan the barcode again.",
						[barcode]
					)
				);
				onSettled();
				return;
			}
			showWarning(
				__("No item matches «{0}». Search by name or scan the barcode again.", [barcode])
			);
			onSettled();
		});
	}

	/** Add a scanned barcode to the cart, leaving the focus and the name search as they are. */
	function addBarcode(barcode) {
		processBarcodeScan(barcode, { autoAdd: true });
	}

	return {
		// State
		searchInputRef,
		barcodeInputRef,
		highlightedIndex,
		highlightedCode,

		// Event handlers
		handleSearchInput,
		handleKeyDown,
		handleSearchClick,
		handleBarcodeKeyDown,

		// Utilities
		focusSearchInput,
		clearSearchAndResetInput,
		addBarcode,
	};
}
