/**
 * Offers without a connection: the same rule selection and arithmetic as ERPNext's Pricing Rule
 * engine behind `pos_next.api.invoices.apply_offers`, over the offers cached by `get_offers`.
 *
 * Returns what apply_offers returns, so the cart applies both answers the same way. The whole cart
 * is evaluated each time: an offer reaches items added later, and leaves with what it depended on.
 *
 * Rules that need more than the cart (a customer's group or history, a formula...) arrive marked
 * `online_only` and are left out: a till must not give a discount it cannot verify.
 */

const num = (value) => Number.parseFloat(value) || 0;
/** Strip float noise as ERPNext does before comparing with a threshold. */
const clean = (value) => Number(num(value).toFixed(9));

const SCOPES = [
	{ applyOn: "Item Code", key: "item_code", listed: "eligible_items" },
	{ applyOn: "Item Group", key: "item_group", listed: "eligible_item_groups" },
	{ applyOn: "Brand", key: "brand", listed: "eligible_brands" },
];

/** The units a rule is limited to for this line; none when it holds for every unit. */
function limitedUoms(offer, line, scope) {
	return offer.eligible_uoms?.[line[scope.key]] || [];
}

function isListed(offer, value, scope) {
	const listed = offer[scope.listed] || [];
	const everyGroup = scope.key === "item_group" && listed.includes("All Item Groups");
	return everyGroup || Boolean(value && listed.includes(value));
}

function matchesLine(offer, line, scope) {
	if (!isListed(offer, line[scope.key], scope)) return false;
	const uoms = limitedUoms(offer, line, scope);
	return !uoms.length || uoms.includes(line.uom);
}

function withinLimits(offer, qty, amount, factor = 1) {
	const above = (value, min) => clean(value) >= clean(min);
	const below = (value, max) => !num(max) || clean(value) <= clean(max);
	return (
		above(qty, num(offer.min_qty) * factor) &&
		below(qty, num(offer.max_qty) * factor) &&
		above(amount, num(offer.min_amt)) &&
		below(amount, num(offer.max_amt))
	);
}

const stockQty = (line) => num(line.qty) * (num(line.conversion_factor) || 1);
const amountOf = (line) => num(line.qty) * num(line.price_list_rate);
const sum = (lines, amount) => lines.reduce((total, line) => total + amount(line), 0);

/** Of the rules matching a line, the one whose limits it meets with the highest priority. */
function pickRule(offers, line, lines, scope) {
	const [first] = offers;
	let qty = stockQty(line);
	let amount = amountOf(line);
	if (first.mixed_conditions) {
		// As in ERPNext, a line without a brand counts with the one being priced
		const counted = lines.filter((other) =>
			isListed(first, other[scope.key] || line[scope.key], scope)
		);
		qty = sum(counted, stockQty);
		amount = sum(counted, amountOf);
	}
	let rules = offers.filter((offer) => {
		const factor = limitedUoms(offer, line, scope).length
			? num(line.conversion_factor) || 1
			: 1;
		return withinLimits(offer, qty, amount, factor);
	});
	const highest = Math.max(0, ...rules.map((offer) => num(offer.priority)));
	if (highest) rules = rules.filter((offer) => num(offer.priority) === highest);
	// Two rules of equal rank are a set-up mistake: ERPNext refuses to choose, and so does the till
	return rules.length === 1 ? rules[0] : null;
}

function rulesForLine(line, lines, offers) {
	const found = [];
	const stackable = () => found.every(({ offer }) => offer.apply_multiple_pricing_rules);
	for (const scope of SCOPES) {
		for (const offer of offers) {
			if (offer.apply_on === scope.applyOn && matchesLine(offer, line, scope)) {
				found.push({ offer, scope });
			}
		}
		if (found.length && found[0].offer.has_priority) continue;
		if (found.length && !stackable()) break;
	}
	if (!found.length) return [];
	if (stackable()) {
		return found
			.filter(({ offer, scope }) => pickRule([offer], line, lines, scope))
			.map(({ offer }) => offer)
			.sort((a, b) => (num(a.priority) || 1) - (num(b.priority) || 1));
	}
	const rule = pickRule(
		found.map(({ offer }) => offer),
		line,
		lines,
		found[0].scope
	);
	return rule ? [rule] : [];
}

/** Discount per unit, in the line's unit. */
function unitDiscount(rules, line) {
	const listRate = num(line.price_list_rate);
	let price = listRate;
	for (const rule of rules) {
		if (rule.discount_type !== "Rate" || !num(rule.rate)) continue;
		const scope = SCOPES.find(({ applyOn }) => applyOn === rule.apply_on);
		const perStockUnit = !limitedUoms(rule, line, scope).length;
		price = num(rule.rate) * (perStockUnit ? num(line.conversion_factor) || 1 : 1);
	}
	let off = 0;
	for (const rule of rules) {
		if (rule.discount_type === "Discount Percentage") {
			const base = rule.apply_discount_on_rate ? price - off : price;
			off += (base * num(rule.discount_percentage)) / 100;
		} else if (rule.discount_type === "Discount Amount") {
			off += num(rule.discount_amount);
		}
	}
	return Math.min(Math.max(listRate - price + off, 0), listRate);
}

function freeItem(offer, line, lines) {
	const itemCode = offer.same_item && line ? line.item_code : offer.free_item;
	if (!itemCode) return null;
	let qty = num(offer.free_qty) || 1;
	if (offer.is_recursive && line) {
		const bought =
			sum(
				lines.filter((other) => other.item_code === line.item_code),
				(other) => num(other.qty)
			) - num(offer.apply_recursion_over);
		const every = num(offer.recurse_for);
		if (bought > 0 && every > 0) {
			qty = offer.round_free_qty ? Math.floor(bought / every) * qty : (bought * qty) / every;
		}
	}
	if (qty <= 0) return null;
	const same = line?.item_code === itemCode;
	const stockUom = same ? line.stock_uom : offer.free_item_stock_uom;
	const uom = offer.free_item_uom || stockUom;
	return {
		item_code: itemCode,
		item_name: (same ? line.item_name : offer.free_item_name) || itemCode,
		qty,
		uom,
		stock_uom: stockUom || uom,
		conversion_factor: num(offer.free_item_conversion_factor) || 1,
		is_free_item: 1,
		pricing_rules: offer.name,
	};
}

const descending = (a, b) => (a < b ? 1 : a > b ? -1 : 0);

/**
 * The order ERPNext reads rules in. It decides whether limits are checked per line or over the
 * whole cart when both kinds match a line. Priority is text there, so "9" comes before "10".
 */
function inReadingOrder(offers) {
	const priority = (offer) => (num(offer.priority) ? String(offer.priority) : "");
	return [...offers].sort(
		(a, b) => descending(priority(a), priority(b)) || descending(a.name, b.name)
	);
}

/**
 * @param {Array<Object>} rows - every cart row, free ones included: the answer keeps their order
 * @param {Array<Object>} offers - the offers that may apply (see get_offers)
 * @returns {{items: Array, free_items: Array, applied_pricing_rules: string[], discount_amount: number}}
 */
export function evaluateOffers(rows, offers) {
	const lines = rows.filter((row) => !row.is_free_item && num(row.qty) > 0);
	const lineOffers = inReadingOrder(offers);
	const applied = new Set();
	const freeItems = new Map();
	const addFreeItem = (offer, line) => {
		const free = freeItem(offer, line, lines);
		if (!free) return;
		freeItems.set(`${free.item_code}\0${offer.name}`, free);
	};

	const items = rows.map((row) => {
		if (!lines.includes(row)) return {};
		const rules = rulesForLine(row, lines, lineOffers);
		if (!rules.length) return {};
		for (const rule of rules) {
			applied.add(rule.name);
			if (rule.offer === "Give Product") addFreeItem(rule, row);
		}
		const off = unitDiscount(
			rules.filter((rule) => rule.offer !== "Give Product"),
			row
		);
		return {
			discount_percentage: num(row.price_list_rate)
				? (off / num(row.price_list_rate)) * 100
				: 0,
			discount_amount: off * num(row.qty),
			pricing_rules: rules.map((rule) => rule.name).join(","),
		};
	});

	// Rules on the whole invoice look at list prices, and the last one that fits sets the discount
	const total = sum(lines, amountOf);
	const totalQty = sum(lines, (line) => num(line.qty));
	let percentage = 0;
	let amount = 0;
	const invoiceOffers = offers
		.filter((offer) => offer.apply_on === "Transaction")
		.sort((a, b) => descending(b.name, a.name));
	for (const offer of total > 0 ? invoiceOffers : []) {
		if (!withinLimits(offer, totalQty, total)) continue;
		if (offer.offer === "Give Product") {
			addFreeItem(offer, null);
			applied.add(offer.name);
			continue;
		}
		if (num(offer.discount_percentage)) percentage = num(offer.discount_percentage);
		else if (num(offer.discount_amount)) amount = num(offer.discount_amount);
		else continue;
		applied.add(offer.name);
	}

	return {
		items,
		free_items: [...freeItems.values()],
		applied_pricing_rules: [...applied],
		discount_amount: percentage ? (total * percentage) / 100 : amount,
	};
}
