import { onUnmounted } from "vue";

/**
 * Keyboard-wedge barcode scanner support that works wherever the focus is.
 *
 * A scanner "types" the code within a few milliseconds per key and ends with
 * Enter; people do not. Keys typed into a field are held for KEY_GAP_MS before
 * they reach it, so a scan never lands in a quantity, a search or an amount.
 * Normal typing is passed on unchanged once the gap has elapsed.
 */
const KEY_GAP_MS = 50;
const ENTER_GAP_MS = 150;
const MIN_LENGTH = 3;

const NON_TEXT_INPUTS = [
	"button",
	"checkbox",
	"color",
	"file",
	"image",
	"radio",
	"range",
	"reset",
	"submit",
];

function isEditable(el) {
	if (!el) return false;
	if (el.isContentEditable || el.tagName === "TEXTAREA") return true;
	return el.tagName === "INPUT" && !NON_TEXT_INPUTS.includes(el.type);
}

/** The Latin character of a key, so codes read correctly under an Arabic keyboard layout. */
function barcodeChar(event) {
	if (/^[\x20-\x7e]$/.test(event.key)) return event.key;
	const [, digit, letter] = /^(?:(?:Digit|Numpad)(\d)|Key([A-Z]))$/.exec(event.code || "") || [];
	if (digit) return digit;
	if (letter) return event.shiftKey ? letter : letter.toLowerCase();
	return event.key;
}

function insertText(el, text) {
	if (document.activeElement === el && document.execCommand?.("insertText", false, text)) return;
	try {
		el.setRangeText(text, el.selectionStart, el.selectionEnd, "end");
	} catch {
		el.value += text; // type=number has no selection
	}
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * @param {Object} options
 * @param {(target: Element) => "add" | "block" | "off"} options.getMode
 *        add: report the scan. block: swallow it and call onBlocked. off: leave the keys alone.
 * @param {(barcode: string) => void} options.onScan
 * @param {(barcode: string) => void} [options.onBlocked]
 */
export function useBarcodeScanner({ getMode, onScan, onBlocked = () => {} }) {
	const replayed = new WeakSet();
	let code = "";
	let lastKeyAt = 0;
	let target = null;
	let valueBefore = null; // the field's text before the first key of this burst
	let held = []; // keys not yet passed on
	let holdTimer = null;

	function passOnHeldKeys() {
		clearTimeout(holdTimer);
		const events = held;
		held = [];
		if (!events.length) return;
		if (isEditable(target)) {
			insertText(target, events.map((e) => e.key).join(""));
			return;
		}
		for (const { key, code: keyCode, shiftKey } of events) {
			const copy = new KeyboardEvent("keydown", {
				key,
				code: keyCode,
				shiftKey,
				bubbles: true,
				cancelable: true,
			});
			replayed.add(copy);
			target.dispatchEvent(copy);
		}
	}

	function reset() {
		clearTimeout(holdTimer);
		held = [];
		code = "";
		target = null;
		valueBefore = null;
	}

	function endBurst() {
		passOnHeldKeys();
		reset();
	}

	/** A slow burst may have reached the field before it proved to be a scan: undo that. */
	function restoreField() {
		if (valueBefore === null || target.value === valueBefore) return;
		target.value = valueBefore;
		target.dispatchEvent(new Event("input", { bubbles: true }));
	}

	function swallow(event) {
		event.preventDefault();
		event.stopImmediatePropagation();
	}

	function onKeydown(event) {
		if (replayed.has(event) || ["Shift", "CapsLock"].includes(event.key)) return;

		const mode = getMode(event.target);
		if (
			mode === "off" ||
			event.ctrlKey ||
			event.metaKey ||
			event.altKey ||
			event.isComposing ||
			event.repeat
		) {
			endBurst();
			return;
		}

		if (event.key === "Enter") {
			if (code.length >= MIN_LENGTH && event.timeStamp - lastKeyAt <= ENTER_GAP_MS) {
				swallow(event);
				const barcode = code.trim();
				restoreField();
				reset();
				(mode === "block" ? onBlocked : onScan)(barcode);
			} else {
				endBurst();
			}
			return;
		}

		if (event.key?.length !== 1) {
			endBurst();
			return;
		}

		if (code && (event.timeStamp - lastKeyAt > KEY_GAP_MS || event.target !== target)) {
			endBurst();
		}
		const editable = isEditable(event.target);
		if (!code) {
			target = event.target;
			valueBefore = editable && "value" in target ? target.value : null;
		}
		code += barcodeChar(event);
		lastKeyAt = event.timeStamp;

		if (editable || mode === "block") {
			swallow(event);
			held.push(event);
			clearTimeout(holdTimer);
			holdTimer = setTimeout(passOnHeldKeys, KEY_GAP_MS);
		}
	}

	window.addEventListener("keydown", onKeydown, true);
	onUnmounted(() => {
		window.removeEventListener("keydown", onKeydown, true);
		reset();
	});
}
