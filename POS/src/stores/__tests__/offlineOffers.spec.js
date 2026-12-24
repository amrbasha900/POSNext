/**
 * Offers in the cart while offline: priced again on every change, like the server does online.
 * @vitest-environment jsdom
 */
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.hoisted(() => {
	globalThis.__ = (s, args) => (args ? `${s} ${args.join(" ")}` : s);
	return vi.fn(async () => []);
});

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
vi.mock("@/utils/offline", () => ({ isOffline: () => true, getCachedItem: vi.fn() }));
vi.mock("@/stores/posSettings", () => ({
	usePOSSettingsStore: () => ({ shouldEnforceStockValidation: () => false }),
}));

vi.mock("@/utils/offline/db", () => ({
	getOneTimeRedemptions: async () => [],
	setOneTimeRedemptions: async () => {},
	addOneTimeRedemptions: async () => {},
}));

const { usePOSCartStore } = await import("../posCart");
const { usePOSOffersStore } = await import("../posOffers");
const { offlineState } = await import("@/utils/offline/offlineState");

const offer = (terms) => ({
	name: "RULE",
	title: "Offer",
	offer: "Item Price",
	apply_on: "Item Group",
	auto: 1,
	coupon_based: 0,
	eligible_items: [],
	eligible_item_groups: ["G"],
	eligible_brands: [],
	...terms,
});
const tenPercent = { discount_type: "Discount Percentage", discount_percentage: 10 };
const product = (code) => ({
	item_code: code,
	item_name: code,
	item_group: "G",
	rate: 100,
	price_list_rate: 100,
	uom: "Nos",
	stock_uom: "Nos",
});

describe("offers while offline", () => {
	let cart;
	const start = (...offers) => {
		usePOSOffersStore().setAvailableOffers(offers);
		cart.posProfile = "P";
		cart.customer = "CUST";
	};
	const total = (expected) =>
		vi.waitFor(() => expect(cart.grandTotal).toBeCloseTo(expected, 2), { timeout: 3000 });

	beforeEach(() => {
		vi.spyOn(offlineState, "isOffline", "get").mockReturnValue(true);
		setActivePinia(createPinia());
		cart = usePOSCartStore();
	});

	it("reaches an item added after the offer first applied", async () => {
		start(offer(tenPercent));
		cart.addItem(product("A"));
		await total(90);
		cart.addItem(product("B"));
		await total(180);
	});

	it("leaves when the quantity drops below the minimum", async () => {
		start(offer({ ...tenPercent, min_qty: 2 }));
		cart.addItem(product("A"), 2);
		await total(180);
		cart.updateItemQuantity("A", 1);
		await total(100);
		expect(cart.appliedOffers).toEqual([]);
	});

	it("sells at a fixed price", async () => {
		start(offer({ discount_type: "Rate", rate: 70 }));
		cart.addItem(product("A"), 2);
		await total(140);
		expect(cart.formatItemsForSubmission(cart.invoiceItems)[0]).toMatchObject({
			price_list_rate: 100,
			rate: 70,
		});
	});

	it("adds and removes a gift that was not in the cart", async () => {
		start(
			offer({
				offer: "Give Product",
				min_qty: 2,
				free_item: "GIFT",
				free_qty: 1,
				free_item_name: "Gift",
			})
		);
		cart.addItem(product("A"), 2);
		await vi.waitFor(() => expect(cart.invoiceItems).toHaveLength(2), { timeout: 3000 });
		expect(cart.invoiceItems[1]).toMatchObject({
			item_code: "GIFT",
			is_free_item: 1,
			rate: 0,
		});
		cart.updateItemQuantity("A", 1);
		await vi.waitFor(() => expect(cart.invoiceItems).toHaveLength(1), { timeout: 3000 });
	});

	it("does not touch a discount typed by the cashier when no offer applies", async () => {
		start(offer({ ...tenPercent, min_qty: 5 }));
		cart.additionalDiscount = 15;
		cart.addItem(product("A"));
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(cart.grandTotal).toBe(85);
	});

	it("skips expired offers and those only the server can judge", async () => {
		start(
			offer({ ...tenPercent, valid_upto: "2020-01-01" }),
			offer({ ...tenPercent, name: "VIP", online_only: 1 })
		);
		cart.addItem(product("A"));
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(cart.grandTotal).toBe(100);
	});
});
