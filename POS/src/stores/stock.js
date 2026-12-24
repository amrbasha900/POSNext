/**
 * Stock Management Store - Smart & Minimal
 *
 * Core Formula: Display Stock = Server Stock - Pending Stock - Reserved Stock
 *
 * Pending is what this till sold offline and has not synced yet. It is kept apart from the
 * server's figure, so a refresh can neither lose it nor count it twice.
 *
 * This store is a LOCAL CACHE, not the source of truth.
 * The server database is the source. This cache stays synchronized via:
 *
 * 1. Realtime Updates (Socket.IO):
 *    - Other terminals submit invoices → realtime_events.py emits pos_stock_update
 *    - useRealtimeStock.js batches events → POSSale.vue filters by warehouse
 *    - Calls update() → Pinia reactivity triggers UI updates (100-800ms)
 *
 * 2. Direct Refresh (API):
 *    - Own invoice submission → calls refresh() with sold items
 *    - Manual refresh / warehouse change → calls refresh() with all items
 *    - Clears reservations + fetches fresh stock (50-200ms)
 *
 * Everything else is just Pinia reactivity doing its job.
 */

import { defineStore } from "pinia";
import { computed, ref, shallowRef } from "vue";
import { call } from "@/utils/apiWrapper";
import { offlineWorker } from "@/utils/offline/workerClient";
import { logger } from "@/utils/logger";
import { usePOSEventsStore } from "@/stores/posEvents";
import { getWarehouseStockQty, rowStockQty } from "@/utils/stockValidator";

const log = logger.create("Stock");

export const useStockStore = defineStore("stock", () => {
	// Get event store instance
	const eventsStore = usePOSEventsStore();
	// ========================================================================
	// STATE - Just 2 Maps, that's it!
	// ========================================================================
	const server = ref(new Map()); // item_code -> { qty, warehouse, ts }
	const reserved = ref(new Map()); // item_code -> qty
	const warehouse = ref(null); // Current warehouse
	const refreshing = ref(false); // Loading state
	const pendingInvoices = shallowRef([]); // Offline queue
	const editedInvoiceId = ref(null); // Queued invoice open in the cart: its lines are reserved there

	// item_code -> qty sold offline from this warehouse, not synced yet
	const pending = computed(() => {
		const sold = new Map();
		for (const invoice of pendingInvoices.value) {
			if (editedInvoiceId.value && invoice.offline_id === editedInvoiceId.value) continue;
			for (const row of invoice.data?.items || []) {
				const elsewhere =
					row.warehouse && warehouse.value && row.warehouse !== warehouse.value;
				if (elsewhere) continue;
				sold.set(row.item_code, (sold.get(row.item_code) || 0) + rowStockQty(row));
			}
		}
		return sold;
	});

	// ========================================================================
	// GETTERS - Functions that return reactive computed values
	// ========================================================================
	const getDisplayStock = (itemCode) => {
		// Always return the actual calculated stock (can be negative)
		// Display is independent of whether negative stock sales are allowed
		return (
			(server.value.get(itemCode)?.qty || 0) -
			(pending.value.get(itemCode) || 0) -
			(reserved.value.get(itemCode) || 0)
		);
	};

	/** What can still be sold of an item, the current cart included. */
	const getAvailableQty = (item) => {
		const known = server.value.get(item.item_code);
		const sameWarehouse =
			!item.warehouse || !known?.warehouse || item.warehouse === known.warehouse;
		const qty = known && sameWarehouse ? known.qty : getWarehouseStockQty(item);
		return qty - (pending.value.get(item.item_code) || 0);
	};

	const getStockInfo = (itemCode) => ({
		code: itemCode,
		server: server.value.get(itemCode)?.qty || 0,
		reserved: reserved.value.get(itemCode) || 0,
		display: getDisplayStock(itemCode),
		warehouse: server.value.get(itemCode)?.warehouse || warehouse.value,
	});

	// ========================================================================
	// ACTIONS - Minimal, focused
	// ========================================================================

	// Initialize items from server
	const init = (items) =>
		items?.forEach((item) =>
			server.value.set(item.item_code, {
				qty: item.actual_qty ?? item.stock_qty ?? 0,
				warehouse: item.warehouse || warehouse.value,
				ts: Date.now(),
			})
		);

	// Update reservations from cart
	const reserve = (cartItems) => {
		reserved.value.clear();

		// Early return for empty or invalid cart
		if (!cartItems || !Array.isArray(cartItems) || cartItems.length === 0) {
			return;
		}

		cartItems.forEach((cartItem) => {
			// Skip items with missing item_code
			if (!cartItem?.item_code) return;

			const quantity = Number(cartItem.quantity) || 0;
			// Skip items with zero or negative quantity
			if (quantity <= 0) return;

			const factor = Number(cartItem.conversion_factor) || 1;
			const itemCode = cartItem.item_code;

			const current = reserved.value.get(itemCode) || 0;
			reserved.value.set(itemCode, current + quantity * factor);
		});
	};

	// Apply updates from server or realtime Socket.IO events
	// Called by: POSSale.vue:770 (realtime), various refresh flows
	// Does NOT clear reservations - only updates server stock
	// Pinia reactivity automatically recalculates display stock
	// Unchanged figures are skipped: writing them would redraw the item grid for nothing
	const update = (stockUpdates) =>
		stockUpdates?.forEach((stockUpdate) => {
			const qty = stockUpdate.actual_qty ?? stockUpdate.stock_qty;
			const itemWarehouse = stockUpdate.warehouse || warehouse.value;
			const known = server.value.get(stockUpdate.item_code);
			if (known && known.qty === qty && known.warehouse === itemWarehouse) return;
			server.value.set(stockUpdate.item_code, {
				qty,
				warehouse: itemWarehouse,
				ts: Date.now(),
			});
		});

	/** @param {Array} invoices - the offline queue: every invoice not synced yet */
	const setPendingInvoices = (invoices) => {
		pendingInvoices.value = invoices || [];
	};

	/** @param {string|null} offlineId - queued invoice being edited in the cart, null when done */
	const setEditedInvoice = (offlineId) => {
		editedInvoiceId.value = offlineId;
	};

	// Refresh stock from server (direct API call)
	// Called after invoice submission, manual refresh, or warehouse change
	// Leaves reservations alone: the cart may change while the request runs
	// This is the fallback when realtime Socket.IO is down
	const refresh = async (itemCodes, targetWarehouse) => {
		if (!targetWarehouse && !warehouse.value) return;

		refreshing.value = true;

		try {
			const codesToRefresh =
				itemCodes ||
				Array.from(new Set([...server.value.keys(), ...pending.value.keys()]));
			if (!codesToRefresh.length) return;

			const response = await Promise.race([
				call("pos_next.api.items.get_stock_quantities", {
					item_codes: JSON.stringify(codesToRefresh),
					warehouse: targetWarehouse || warehouse.value,
				}),
				new Promise((_, reject) => setTimeout(reject, 10000)),
			]);

			const stockData = response?.message || response || [];
			update(stockData);

			// Update IndexedDB and wait for timestamp update
			await offlineWorker.updateStockQuantities(stockData).catch(() => {});

			log.success(`Refreshed ${stockData.length} items`);
		} catch (error) {
			log.error("Refresh failed", error);
		} finally {
			refreshing.value = false;
		}
	};

	// ========================================================================
	// EVENT LISTENERS - React to settings changes
	// ========================================================================

	// Listen to warehouse changes from settings
	eventsStore.on("settings:warehouse-changed", async ({ newWarehouse }) => {
		log.info(`Event received: Warehouse changed to ${newWarehouse}`);

		// Update warehouse
		warehouse.value = newWarehouse;

		// Refresh all stock for new warehouse
		const itemCodes = Array.from(server.value.keys());
		if (itemCodes.length > 0) {
			log.info(`Refreshing ${itemCodes.length} items for new warehouse`);
			await refresh(itemCodes, newWarehouse);
		}
	});

	return {
		// State
		server,
		reserved,
		pending,
		warehouse,
		refreshing,

		// Getters
		getDisplayStock,
		getStockInfo,
		getAvailableQty,

		// Actions
		init,
		reserve,
		update,
		setPendingInvoices,
		setEditedInvoice,
		refresh,
		setWarehouse: (targetWarehouse) => (warehouse.value = targetWarehouse),
		clear: () => reserved.value.clear(),
		reset: () => {
			server.value.clear();
			reserved.value.clear();
		},
	};
});
