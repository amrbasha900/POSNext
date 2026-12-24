import { describe, expect, it } from "vitest";
import { evaluateOffers } from "../offlineOffers";

// The expected figures are ERPNext v15's own answers to the same rules and carts.
const line = (code, qty, price, more = {}) => ({
	item_code: code,
	item_name: code,
	item_group: "G",
	qty,
	price_list_rate: price,
	uom: "Nos",
	stock_uom: "Nos",
	conversion_factor: 1,
	...more,
});
const rule = (name, terms) => ({
	name,
	offer: "Item Price",
	apply_on: "Item Group",
	eligible_item_groups: ["G"],
	priority: 1,
	...terms,
});
const percent = (value) => ({ discount_type: "Discount Percentage", discount_percentage: value });
const discounts = (result) => result.items.map((item) => item.discount_amount || 0);

describe("evaluateOffers", () => {
	it("takes a discount amount off every unit", () => {
		const r = rule("R", { discount_type: "Discount Amount", discount_amount: 3 });
		expect(discounts(evaluateOffers([line("A", 5, 13)], [r]))).toEqual([15]);
	});

	it("gives one line one rule, the highest priority", () => {
		const rules = [rule("LOW", percent(50)), rule("HIGH", { ...percent(10), priority: 5 })];
		expect(discounts(evaluateOffers([line("A", 1, 100)], rules))).toEqual([10]);
	});

	it("gives nothing when two rules have the same rank, as ERPNext refuses to choose", () => {
		const rules = [rule("A", percent(50)), rule("B", percent(10))];
		expect(discounts(evaluateOffers([line("X", 1, 100)], rules))).toEqual([0]);
	});

	it("checks the minimum per line, or over all lines with mixed conditions", () => {
		const cart = [line("A", 1, 100), line("B", 1, 100)];
		const terms = { ...percent(10), min_qty: 2 };
		expect(discounts(evaluateOffers(cart, [rule("R", terms)]))).toEqual([0, 0]);
		const mixed = rule("R", { ...terms, mixed_conditions: 1 });
		expect(discounts(evaluateOffers(cart, [mixed]))).toEqual([10, 10]);
	});

	it("scales a fixed price to the unit sold and never raises a price", () => {
		const box = line("A", 1, 96, { uom: "Box", conversion_factor: 6 });
		const rate = (value) => rule("R", { discount_type: "Rate", rate: value });
		expect(discounts(evaluateOffers([box], [rate(9)]))).toEqual([42]);
		expect(discounts(evaluateOffers([box], [rate(20)]))).toEqual([0]);
	});

	it("keeps a rule limited to one unit off the other units", () => {
		const r = rule("R", { ...percent(10), eligible_uoms: { G: ["Box"] } });
		expect(discounts(evaluateOffers([line("A", 1, 100)], [r]))).toEqual([0]);
	});

	it("discounts the invoice once, not every line", () => {
		const r = rule("R", { ...percent(5), apply_on: "Transaction", min_amt: 100 });
		const result = evaluateOffers([line("A", 1, 100), line("B", 1, 100)], [r]);
		expect(result.discount_amount).toBe(10);
		expect(discounts(result)).toEqual([0, 0]);
	});

	it("repeats a gift for every n units", () => {
		const r = rule("R", {
			offer: "Give Product",
			same_item: 1,
			free_qty: 1,
			min_qty: 2,
			is_recursive: 1,
			recurse_for: 2,
			round_free_qty: 1,
		});
		const { free_items } = evaluateOffers([line("A", 5, 10)], [r]);
		expect(free_items).toHaveLength(1);
		expect(free_items[0]).toMatchObject({ item_code: "A", qty: 2, pricing_rules: "R" });
	});
});
