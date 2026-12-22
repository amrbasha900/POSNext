/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import { useBarcodeScanner } from "@/composables/useBarcodeScanner";

vi.mock("vue", async (original) => ({
	...(await original()),
	onUnmounted: (fn) => (cleanup = fn),
}));
let cleanup;
let mode;
let now;
let onScan;
let onBlocked;
let input;

/** Press a key as a browser would: the field changes only if nobody prevented it. */
function press(key, { gap = 5, el = document.activeElement, ...init } = {}) {
	now += gap;
	vi.advanceTimersByTime(gap);
	const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
	Object.defineProperty(event, "timeStamp", { value: now });
	const accepted = el.dispatchEvent(event);
	if (accepted && key.length === 1 && el.tagName === "INPUT") {
		el.value += key;
		el.dispatchEvent(new Event("input", { bubbles: true }));
	}
	return accepted;
}
const send = (text, gap) => [...text].forEach((key) => press(key, { gap }));

beforeEach(() => {
	vi.useFakeTimers();
	now = 1000;
	mode = "add";
	onScan = vi.fn();
	onBlocked = vi.fn();
	input = document.body.appendChild(document.createElement("input"));
	effectScope().run(() => useBarcodeScanner({ getMode: () => mode, onScan, onBlocked }));
});
afterEach(() => {
	cleanup();
	document.body.innerHTML = "";
	vi.useRealTimers();
});

describe("useBarcodeScanner", () => {
	it("catches a scan when nothing is focused", () => {
		send("6281000");
		press("Enter");
		expect(onScan).toHaveBeenCalledWith("6281000");
	});

	it("keeps a scan out of the focused field", () => {
		const onInput = vi.fn();
		input.value = "2";
		input.focus();
		input.addEventListener("input", onInput);
		send("6281000");
		press("Enter");
		vi.runAllTimers();
		expect(onScan).toHaveBeenCalledWith("6281000");
		expect(input.value).toBe("2");
		expect(onInput).not.toHaveBeenCalled();
	});

	it("does not press the focused button with the scan's Enter", () => {
		const button = document.body.appendChild(document.createElement("button"));
		const onKeydown = vi.fn();
		button.addEventListener("keydown", (e) => e.key === "Enter" && onKeydown());
		button.focus();
		send("6281000");
		expect(press("Enter")).toBe(false);
		expect(onKeydown).not.toHaveBeenCalled();
	});

	it("passes normal typing on, then lets Enter through", () => {
		input.focus();
		send("125", 120);
		expect(press("Enter", { gap: 120 })).toBe(true);
		expect(input.value).toBe("125");
		expect(onScan).not.toHaveBeenCalled();
	});

	it("keeps two keys typed quickly, in order", () => {
		input.focus();
		send("12", 20);
		press("Enter", { gap: 20 });
		expect(input.value).toBe("12");
		expect(onScan).not.toHaveBeenCalled();
	});

	it("does not take a key held down for a scan", () => {
		input.focus();
		press("5");
		for (let i = 0; i < 5; i++) press("5", { gap: 30, repeat: true });
		press("Enter", { gap: 30 });
		expect(input.value).toBe("555555");
		expect(onScan).not.toHaveBeenCalled();
	});

	it("reads letters under an Arabic keyboard layout", () => {
		press("ش", { code: "KeyA", shiftKey: true });
		press("Shift");
		press("١", { code: "Digit1" });
		press("2", { code: "Digit2" });
		press("Enter");
		expect(onScan).toHaveBeenCalledWith("A12");
	});

	it("swallows a scan while blocked, but passes typed keys on", () => {
		mode = "block";
		const keys = [];
		window.addEventListener("keydown", (e) => keys.push(e.key));
		send("6281000");
		press("Enter");
		vi.runAllTimers();
		expect(onBlocked).toHaveBeenCalledWith("6281000");
		expect(onScan).not.toHaveBeenCalled();
		expect(keys).toEqual([]);

		send("50", 120);
		press("Enter", { gap: 120 });
		expect(keys).toEqual(["5", "0", "Enter"]);
	});

	it("leaves the keys alone when off", () => {
		mode = "off";
		input.focus();
		send("6281000");
		expect(press("Enter")).toBe(true);
		expect(input.value).toBe("6281000");
		expect(onScan).not.toHaveBeenCalled();
	});
});
