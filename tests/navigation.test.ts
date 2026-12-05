import { expect, mock, test } from "bun:test";
import {
	CustomEditor,
	type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import type { EditorComponent, TUI } from "@earendil-works/pi-tui";
import {
	bindDoubleLeftNavigation,
	createDoubleLeft,
	createPasteGuard,
} from "../ui/navigation.ts";
import {
	createEditorUI,
	type EditorFactory,
	editorTheme,
	KEYS,
} from "./tui-harness.ts";

const keybindings = { matches: () => false } as unknown as KeybindingsManager;

test("the chord is two Left taps within 500 ms at the text start, in any key encoding", () => {
	const chord = createDoubleLeft();
	const empty = { getText: () => "" };
	expect(chord.matches(KEYS.left, empty, 0)).toBe(false);
	expect(chord.matches(KEYS.left, empty, 500)).toBe(true);
	expect(chord.matches(KEYS.left, empty, 501)).toBe(false);
	expect(chord.matches(KEYS.left, empty, 1100)).toBe(false);
	expect(chord.matches("\x1bOD", empty, 1200)).toBe(true);
	expect(chord.matches("\x1b[1;1:3D", empty, 1300)).toBe(false);
	expect(chord.matches(KEYS.left, empty, 1300)).toBe(false);
	expect(chord.matches("\x1b[1;1:3D", empty, 1350)).toBe(false);
	expect(chord.matches("\x1b[1;1D", empty, 1400)).toBe(true);
	for (const other of ["x", KEYS.right, "\x1b[1;5D", "\x1b[1;1:2D"]) {
		expect(chord.matches(KEYS.left, empty, 2000)).toBe(false);
		expect(chord.matches(other, empty, 2100)).toBe(false);
		expect(chord.matches(KEYS.left, empty, 2200)).toBe(false);
		chord.reset();
	}
	expect(chord.matches(KEYS.left, { getText: () => "draft" }, 3000)).toBe(
		false,
	);
	expect(chord.matches(KEYS.left, { getText: () => "draft" }, 3100)).toBe(
		false,
	);
});

test("paste guard stays active across back-to-back paste sequences in one chunk", () => {
	const isPaste = createPasteGuard();
	expect(isPaste("x")).toBe(false);
	expect(
		isPaste(`${KEYS.pasteStart}one${KEYS.pasteEnd}${KEYS.pasteStart}two`),
	).toBe(true);
	expect(isPaste(KEYS.left)).toBe(true);
	expect(isPaste(KEYS.pasteEnd)).toBe(true);
	expect(isPaste(KEYS.left)).toBe(false);
});

test("the root editor opens the switcher only from its text start, never from pasted or disabled Lefts", () => {
	const tui = { requestRender() {}, terminal: { rows: 24 } } as TUI;
	const live = new CustomEditor(tui, editorTheme, keybindings);
	const previous = mock(() => live);
	const ui = createEditorUI(previous);
	const opened = mock(() => {});
	let enabled = false;
	const dispose = bindDoubleLeftNavigation(ui, () => enabled, opened);
	try {
		expect(ui.getEditorComponent()?.(tui, editorTheme, keybindings)).toBe(live);
		live.handleInput(KEYS.left);
		live.handleInput(KEYS.left);
		expect(opened).not.toHaveBeenCalled();
		enabled = true;
		live.setText("first\nsecond");
		live.handleInput(KEYS.ctrlA);
		live.handleInput(KEYS.left);
		live.handleInput(KEYS.left);
		expect(live.getCursor()).toEqual({ line: 0, col: 4 });
		while (live.getCursor().col > 0) live.handleInput(KEYS.left);
		live.handleInput(KEYS.left);
		for (const chunk of [KEYS.pasteStart, KEYS.left, KEYS.left, KEYS.pasteEnd])
			live.handleInput(chunk);
		expect(opened).not.toHaveBeenCalled();
		expect(live.getText()).toBe("[D[Dfirst\nsecond");
		while (live.getCursor().col > 0) live.handleInput(KEYS.left);
		live.handleInput(KEYS.left);
		expect(opened).not.toHaveBeenCalled();
		live.handleInput(KEYS.left);
		expect(opened).toHaveBeenCalledTimes(1);
		live.handleInput("X");
		expect(live.getText()).toBe("X[D[Dfirst\nsecond");
	} finally {
		dispose();
	}
});

test("root binding cleanup is idempotent and restores the editor without replacing a later extension's", () => {
	const forwarded = mock((_data: string) => {});
	const editor: EditorComponent = {
		handleInput: forwarded,
		getText: () => "",
		setText() {},
		render: () => [],
		invalidate() {},
	};
	const previous = mock(() => editor);
	const ui = createEditorUI(previous);
	const dispose = bindDoubleLeftNavigation(
		ui,
		() => true,
		() => {},
	);
	ui.getEditorComponent()?.({} as TUI, editorTheme, keybindings);
	expect(editor.handleInput).not.toBe(forwarded);
	dispose();
	dispose();
	expect(editor.handleInput).toBe(forwarded);
	expect(ui.getEditorComponent()).toBe(previous);
	expect(ui.setEditorComponent).toHaveBeenCalledTimes(2);

	const later = createEditorUI();
	const disposeLater = bindDoubleLeftNavigation(
		later,
		() => true,
		() => {},
	);
	const replacement: NonNullable<EditorFactory> = () => editor;
	later.setEditorComponent(replacement);
	disposeLater();
	expect(later.getEditorComponent()).toBe(replacement);
});
