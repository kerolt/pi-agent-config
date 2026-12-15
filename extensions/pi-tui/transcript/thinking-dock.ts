/**
 * 当前思考段的固定展示。
 *
 * 思考不再留在对话正文里：隐藏标签置空后，正文中不再出现每次思考的那一行。
 * 正在生成的那一段思考单独固定在输入框上方、工作状态行之上，与上方内容之间留一行空行。
 * 默认只显示最新的一行思考正文，点击展开最近几行，内容随生成实时更新，思考结束立即消失。
 * 左缩进跟随 outputPad，与对话正文一致。
 *
 * 位置靠插入输入区容器的字段实现：全屏布局里该容器由状态行、扩展组件区、输入框
 * 等组成，把组件插到状态行前面就落在工作状态行之上。布局结构不匹配时退回
 * aboveEditor 的普通扩展组件，提示条位置只是在状态行之下。
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	Container,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { tryCurrentTheme } from "../lib/codex-style.ts";
import { flushDegraded, markDegraded } from "../lib/degrade.ts";

/** 展开时最多显示的行数，超出时只留最新的几行 */
const MAX_VISIBLE_LINES = 8;

/** 参与排版的字符上限，思考很长时只看最近的部分 */
const TAIL_CHARS = 4000;

/** 折叠时参与取行的字符上限，只够铺满一行 */
const PREVIEW_CHARS = 400;

/** 组件实例与安装状态放在全局符号下，reload 之后继续用同一个 */
const STATE_KEY = Symbol.for("kerolt.pi-tui.thinking-dock");

type DockState = {
	component?: ThinkingDock;
	installed: boolean;
	warned: boolean;
	requestRender?: () => void;
	/** 正文左缩进，跟随 outputPad 设置 */
	padding?: number;
};

/** 组装完成后由 session_start 写入 */
let requestRender: (() => void) | undefined;

const shared = globalThis as Record<symbol, DockState | undefined>;
shared[STATE_KEY] ??= { installed: false, warned: false };
const state = shared[STATE_KEY]!;

/** reload 之后继续用第一次装进布局的那个组件 */
function dock(): ThinkingDock {
	state.component ??= new ThinkingDock();
	return state.component;
}

/** 只跟随当前正在生成的那一段思考 */
function currentThinking(message: { content?: unknown }): string {
	const content = Array.isArray(message.content) ? message.content as Array<{ type?: string; thinking?: string }> : [];
	let index = content.length - 1;

	// 结尾连续的思考块才属于当前这一段，之后出现正文或工具调用就算结束
	if (index < 0 || content[index]?.type !== "thinking") {
		return "";
	}

	const parts: string[] = [];
	while (index >= 0 && content[index]?.type === "thinking") {
		const text = content[index]?.thinking;
		if (typeof text === "string" && text.trim() !== "") {
			parts.unshift(text.trim());
		}
		index--;
	}

	return parts.join("\n\n");
}

/** 固定在输入区上方的思考行 */
class ThinkingDock implements Component {
	private text = "";
	private active = false;
	private expanded = false;
	private cache: { text: string; width: number; expanded: boolean; lines: string[] } | undefined;

	set(text: string): void {
		const active = text !== "";
		if (text === this.text && active === this.active) {
			return;
		}

		this.text = text;
		this.active = active;
		this.cache = undefined;
		requestRender?.();
	}

	/** 新一轮回复从折叠状态开始 */
	reset(): void {
		this.expanded = false;
		this.set("");
	}

	clear(): void {
		this.set("");
	}

	render(width: number): string[] {
		const theme = tryCurrentTheme();
		if (!this.active || theme === undefined || width <= 0) {
			return [];
		}

		const cached = this.cache;
		if (cached !== undefined && cached.text === this.text && cached.width === width && cached.expanded === this.expanded) {
			return cached.lines;
		}

		const lines = ["", ...this.body(width, theme)];
		this.cache = { text: this.text, width, expanded: this.expanded, lines };
		return lines;
	}

	/** 左缩进与对话正文一致，由 outputPad 决定 */
	private indent(): string {
		return " ".repeat(Math.max(0, state.padding ?? 1));
	}

	/** 默认只给最新的一行，展开后给最新的几行 */
	private body(width: number, theme: Theme): string[] {
		const indent = this.indent();

		// 左右各留一份 outputPad，换行宽度与对话正文一致
		const available = Math.max(1, width - visibleWidth(indent) * 2);
		const limit = this.expanded ? TAIL_CHARS : PREVIEW_CHARS;
		const source = this.text.length > limit ? this.text.slice(-limit) : this.text;
		const wrapped = wrapTextWithAnsi(source, available);

		const capacity = this.expanded ? MAX_VISIBLE_LINES : 1;
		const start = Math.max(0, wrapped.length - capacity);
		const shown = wrapped.slice(start).map((line) => line.replace(/\s+$/, ""));
		while (shown.length > 0 && shown[shown.length - 1] === "") {
			shown.pop();
		}

		return shown.map((line, index) => {
			const more = index === 0 && start > 0 ? theme.fg("dim", "… ") : "";
			return truncateToWidth(indent + more + theme.italic(theme.fg("thinkingText", line)), width, "…");
		});
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (!this.active || event.type !== "click" || event.button !== "left") {
			return undefined;
		}

		// 第一行是与上文的空行，不承担点击
		if (event.y <= 0) {
			return undefined;
		}

		this.expanded = !this.expanded;
		this.cache = undefined;
		requestRender?.();
		return { handled: true };
	}

	invalidate(): void {
		this.cache = undefined;
	}
}

/** 在组件树里找直接包含目标节点的容器 */
function findParent(node: unknown, target: unknown): { children: Component[] } | undefined {
	const children = (node as { children?: unknown }).children;
	if (!Array.isArray(children)) {
		return undefined;
	}

	for (const child of children) {
		if (child === target) {
			return node as { children: Component[] };
		}
	}

	for (const child of children) {
		const found = findParent(child, target);
		if (found !== undefined) {
			return found;
		}
	}

	return undefined;
}

/** 把组件插到工作状态行之前，找不到布局时退回普通扩展组件 */
function placeInDock(ctx: ExtensionContext, component: ThinkingDock): void {
	let tui: unknown;
	const probe = new Container();

	ctx.ui.setWidget("codex-thinking-probe", (instance) => {
		tui = instance;
		state.requestRender ??= () => (instance as { requestRender(): void }).requestRender();
		return probe;
	});

	const root = (tui as { layoutRoot?: unknown } | undefined)?.layoutRoot ?? tui;
	const widgetsAbove = findParent(root, probe);
	const stack = widgetsAbove === undefined ? undefined : findParent(root, widgetsAbove) as
		| { children: Component[]; entries?: Array<{ component: Component; shrink?: number; minSize?: number }> }
		| undefined;

	ctx.ui.setWidget("codex-thinking-probe", undefined);

	if (widgetsAbove === undefined || stack === undefined || stack.entries === undefined) {
		// 布局与预期不同，退回到扩展组件区；位置在状态行之下，仍然只占一行
		ctx.ui.setWidget("codex-thinking", () => component, { placement: "aboveEditor" });
		if (!state.warned) {
			state.warned = true;
			markDegraded("思考行未放到工作状态行之上");
			flushDegraded(ctx);
		}
		return;
	}

	if (stack.children.includes(component)) {
		return;
	}

	const index = Math.max(0, stack.children.indexOf(widgetsAbove as Component) - 1);
	stack.children.splice(index, 0, component);
	stack.entries.splice(index, 0, { component, shrink: 1, minSize: 0 });
}

export default function (pi: ExtensionAPI) {
	requestRender = () => state.requestRender?.();

	pi.on("session_start", (_event, ctx) => {
		dock().clear();
		state.padding = pi.getSettings().outputPad ?? 1;

		if (ctx.hasUI) {
			// 隐藏标签置空后，正文里的思考块连空行都不再出现
			ctx.ui.setHiddenThinkingLabel("");
			if (!state.installed) {
				placeInDock(ctx, dock());
				state.installed = true;
			}
		}

		if (!pi.getSettings().hideThinkingBlock && ctx.hasUI && ctx.mode === "tui") {
			markDegraded("思考段仍在正文里显示：hideThinkingBlock 为 false");
			flushDegraded(ctx);
		}
	});

	pi.on("message_start", ({ message }) => {
		if (message.role === "assistant") {
			dock().reset();
		}
	});

	pi.on("message_update", ({ message }) => {
		if (message.role !== "assistant") {
			return;
		}

		dock().set(currentThinking(message));
	});

	pi.on("message_end", ({ message }) => {
		if (message.role === "assistant") {
			dock().clear();
		}
	});

	pi.on("session_shutdown", () => {
		dock().clear();
	});
}
