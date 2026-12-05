import { mock } from "bun:test";
import {
	type ExtensionUIContext,
	getSelectListTheme,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	CURSOR_MARKER,
	type EditorTheme,
	KeybindingsManager,
	stripTerminalSequences,
	type Terminal,
	Text,
	TUI_KEYBINDINGS,
	TuiAltScreen,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { SWITCHER_OVERLAY } from "../ui/switcher.ts";
import { onCleanup } from "./fixtures.ts";

export const KEYS = {
	up: "\x1b[A",
	down: "\x1b[B",
	right: "\x1b[C",
	left: "\x1b[D",
	enter: "\r",
	newline: "\n",
	tab: "\t",
	shiftTab: "\x1b[Z",
	esc: "\x1b",
	ctrlA: "\x01",
	ctrlC: "\x03",
	ctrlO: "\x0f",
	ctrlT: "\x14",
	ctrlU: "\x15",
	ctrlUndo: "\x1b[45;5u",
	pageUp: "\x1b[5~",
	pageDown: "\x1b[6~",
	ctrlHome: "\x1b[1;5H",
	ctrlEnd: "\x1b[1;5F",
	pasteStart: "\x1b[200~",
	pasteEnd: "\x1b[201~",
} as const;

export const theme = { fg: (_color: string, text: string) => text } as Theme;

export const editorTheme: EditorTheme = {
	borderColor: (text) => text,
	selectList: getSelectListTheme(),
};

export type EditorFactory = ReturnType<
	ExtensionUIContext["getEditorComponent"]
>;

export function createEditorUI(previous?: EditorFactory) {
	let current = previous;
	return {
		getEditorComponent: () => current,
		setEditorComponent: mock((factory: EditorFactory) => {
			current = factory;
		}),
	};
}

export function fullscreen({ columns = 100, rows = 24 } = {}) {
	let send = (_data: string) => {};
	let mounted: Component | undefined;
	const terminal: Terminal = {
		columns,
		rows,
		kittyProtocolActive: false,
		start(onInput) {
			send = onInput;
		},
		stop() {},
		drainInput: async () => {},
		write() {},
		moveBy() {},
		hideCursor() {},
		showCursor() {},
		clearLine() {},
		clearFromCursor() {},
		clearScreen() {},
		setTitle() {},
		setProgress() {},
		setProgramStatus() {},
	};
	const tui = new TuiAltScreen(terminal);
	tui.addChild(
		new Text(
			Array.from({ length: 100 }, (_, i) => `ROOT_TRANSCRIPT ${i}`).join("\n"),
			0,
			0,
		),
	);
	tui.start();
	onCleanup(() => tui.stop());
	const harness = {
		tui,
		keybindings: new KeybindingsManager({
			...TUI_KEYBINDINGS,
			"app.interrupt": { defaultKeys: "escape" },
			"app.tools.expand": { defaultKeys: "ctrl+o" },
			"app.thinking.toggle": { defaultKeys: "ctrl+t" },
		}),
		mount(component: Component) {
			mounted = component;
			const overlay = tui.showOverlay(component, SWITCHER_OVERLAY);
			tui.renderNow();
			return overlay;
		},
		input(data: string) {
			send(data);
			tui.renderNow();
		},
		mouse(button: number, x: number, y: number, release = false) {
			send(`\x1b[<${button};${x + 1};${y + 1}${release ? "m" : "M"}`);
			tui.renderNow();
		},
		click(x: number, y: number) {
			harness.mouse(0, x, y);
			harness.mouse(0, x, y, true);
		},
		screen(): string[] {
			tui.renderNow();
			return tui
				.getScreenLines()
				.map((line) => stripTerminalSequences(line).trimEnd());
		},
		text: () => harness.screen().join("\n"),
		row(text: string): number {
			const row = harness.screen().findIndex((line) => line.includes(text));
			if (row < 0) throw new Error(`${text} is not visible`);
			return row;
		},
		cursor(): { row: number; col: number } | undefined {
			const lines = mounted?.render(columns) ?? [];
			const row = lines.findIndex((line) => line.includes(CURSOR_MARKER));
			const line = lines[row];
			if (line === undefined) return undefined;
			return {
				row,
				col: visibleWidth(line.slice(0, line.indexOf(CURSOR_MARKER))),
			};
		},
	};
	return harness;
}
