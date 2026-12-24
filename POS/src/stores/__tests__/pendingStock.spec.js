/**
 * Stock never goes below zero on a till: offline sales hold their stock until they are synced.
 * @vitest-environment jsdom
 */
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.hoisted(() => {
	globalThis.__ = (s, args) => (args ? `${s} ${args.join(" ")}` : s);
	return vi.fn(async () => []);
});
const settings = vi.hoisted(() => ({ enforce: true }));

vi.mock("frappe-ui", () => ({
	call: vi.fn(async () => ({})),
	createResource: () => ({ submit: vi.fn(), reload: vi.fn(), fetch: vi.fn() }),
}));
vi.mock("@/utils/apiWrapper", () => ({ call }));
vi.mock("@/utils/offline/workerClient", () => ({
	offlineWorker: new Proxy({}, { get: () => vi.fn(async () => ({})) }),
}));
vi.mock("@/composables/useToast", () => ({
	useToast: () => ({ showSuccess: vi.fn(), showError: vi.fn(), showWarning: vi.fn() }),
}));
vi.mock("@/utils/offline", () => ({ isOffline: () => false, getCachedItem: vi.fn() }));
vi.mock("@/stores/posSettings", () => ({
	usePOSSettingsStore: () => ({ shouldEnforceStockValidation: () => settings.enforce }),
}));

const { usePOSCartStore } = await import("../posCart");
const { useStockStore } = await import("../stock");

const milk = {
	item_code: "MILK",
	item_name: "Milk",
	rate: 5,
	price_list_rate: 5,
	uom: "Nos",
	stock_uom: "Nos",
	is_stock_item: 1,
	actual_qty: 5,
	warehouse: "W",
};
const queued = (id, qty, factor = 1) => ({
	offline_id: id,
	data: { items: [{ item_code: "MILK", qty, conversion_factor: factor, warehouse: "W" }] },
});

describe("stock held by offline sales", () => {
	let cart;
	let stock;
	const add = (qty) => cart.addItem({ ...milk }, qty, true, { warehouse: "W" });

	beforeEach(() => {
		settings.enforce = true;
		setActivePinia(createPinia());
		cart = usePOSCartStore();
		stock = useStockStore();
		stock.setWarehouse("W");
		stock.init([milk]);
	});

	it("refuses more than what offline sales left", () => {
		stock.setPendingInvoices([queued("A", 3)]);
		expect(stock.getDisplayStock("MILK")).toBe(2);
		add(2);
		expect(() => add(1)).toThrow();
	});

	it("holds stock for an item that was never listed on screen", () => {
		stock.reset();
		stock.setPendingInvoices([queued("A", 4)]);
		add(1);
		expect(() => add(1)).toThrow();
	});

	it("a server refresh before the sync neither loses the sale nor counts it twice", async () => {
		stock.setPendingInvoices([queued("A", 3)]);
		call.mockResolvedValueOnce([{ item_code: "MILK", actual_qty: 5, warehouse: "W" }]);
		await stock.refresh(["MILK"], "W");
		expect(stock.getDisplayStock("MILK")).toBe(2);

		call.mockResolvedValueOnce([{ item_code: "MILK", actual_qty: 2, warehouse: "W" }]);
		await stock.refresh(["MILK"], "W");
		stock.setPendingInvoices([]);
		expect(stock.getDisplayStock("MILK")).toBe(2);
	});

	it("counts units, and leaves out other warehouses and the invoice being edited", () => {
		const other = queued("C", 50);
		other.data.items[0].warehouse = "ELSEWHERE";
		stock.setPendingInvoices([queued("A", 1, 3), queued("B", 1), other]);
		expect(stock.getDisplayStock("MILK")).toBe(1);
		stock.setEditedInvoice("A");
		expect(stock.getDisplayStock("MILK")).toBe(4);
	});

	it("at payment, names the items another till has sold meanwhile", () => {
		add(4);
		expect(cart.getStockShortages()).toEqual([]);
		stock.update([{ item_code: "MILK", actual_qty: 1, warehouse: "W" }]);
		expect(cart.getStockShortages()).toEqual([
			{ item_code: "MILK", item_name: "Milk", requested: 4, available: 1 },
		]);
	});

	it("reports nothing when negative stock is allowed", () => {
		settings.enforce = false;
		add(9);
		expect(cart.getStockShortages()).toEqual([]);
	});
});
