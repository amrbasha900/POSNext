import { beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
const qzPrint = vi.fn();

vi.mock("@/utils/apiWrapper", () => ({ call: (...args) => call(...args) }));
vi.mock("@/utils/offline/offlineReceiptCache", () => ({ getOfflineReceiptPayload: vi.fn() }));
vi.mock("@/utils/offline/sync", () => ({ getOfflineInvoiceByOfflineId: vi.fn() }));
vi.mock("@/utils/offline/workerClient", () => ({ offlineWorker: {} }));
vi.mock("@/utils/qzTray", () => ({ printHTML: (...args) => qzPrint(...args) }));
vi.mock("@/stores/posSettings", () => ({ usePOSSettingsStore: () => ({ settings: {} }) }));

const { printWithSilentFallback } = await import("../printInvoice");

const PRINT = "frappe.www.printview.get_html_and_style";
const formatsPrinted = () =>
	call.mock.calls.filter(([method]) => method === PRINT).map(([, args]) => args.print_format);

describe("silent print format", () => {
	let profile;

	beforeEach(() => {
		qzPrint.mockReset().mockResolvedValue(true);
		profile = { print_format: "Shop Receipt" };
		call.mockReset().mockImplementation(async (method) => {
			if (method === PRINT) return { html: "<p>receipt</p>" };
			if (method === "frappe.client.get") return profile;
			return { name: "ACC-SINV-1", pos_profile: "P1", items: [] };
		});
	});

	it("uses the format it is given, without extra requests", async () => {
		await printWithSilentFallback({ name: "ACC-SINV-1" }, "Shop Receipt");
		expect(formatsPrinted()).toEqual(["Shop Receipt"]);
		expect(call).toHaveBeenCalledTimes(1);
	});

	it("takes the format from the invoice's POS Profile on a reprint", async () => {
		await printWithSilentFallback({ name: "ACC-SINV-1" });
		expect(formatsPrinted()).toEqual(["Shop Receipt"]);
	});

	it("falls back to the default receipt when the profile sets none", async () => {
		profile = { print_format: null };
		await printWithSilentFallback({ name: "ACC-SINV-1" });
		expect(formatsPrinted()).toEqual(["POS Next Receipt"]);
	});
});
