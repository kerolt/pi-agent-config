/**
 * 连续的工具调用折叠成一个组。
 *
 * Pi 没有给工具行分组的扩展钩子，只能在转录容器组装时拦截：Container.prototype.addChild
 * 收到工具行时把它投进一个组组件，组头显示调用数量，点击组头或 ctrl+o 展开。
 *
 * 工具行从第一次调用开始就进组，组头随数量增长，不会先单独渲染再收进组里。
 * 点击组头只展开调用列表，各次调用的结果保持自己的折叠状态；ctrl+o 才是全部展开。
 * 没有可见正文的助手消息不打断分组，出现正文、用户消息或其他条目时重新开组。
 *
 * 拦截点依赖 Pi 内部的转录结构，未命中时通过 degrade 提示，原有渲染不受影响。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	Container,
	MouseRegion,
	Text,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { tryCurrentTheme } from "../lib/codex-style.ts";
import { flushDegraded, markDegraded } from "../lib/degrade.ts";

/** 补丁与组状态放在全局符号下，reload 之后仍然只有一份 */
const STATE_KEY = Symbol.for("kerolt.pi-tui.tool-groups");

/** 组头的刷新间隔，与工具行的转圈保持一致 */
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_INTERVAL_MS = 80;

/** 命令类工具在组头里单独计数 */
const COMMAND_TOOLS = new Set(["bash", "powershell"]);

interface GroupState {
	/** 每个容器当前打开的组 */
	groups: WeakMap<object, ToolGroup>;
	/** 累计拦截到的工具行数量，用来判断补丁是否仍然命中 */
	intercepted: number;
	/** 是否已经提示过未生效 */
	warned: boolean;
	/** 当前的拦截逻辑，reload 时换成新加载的那一份，原型上的补丁始终只有一个 */
	handler?: (parent: object, component: Component) => boolean;
}

const shared = globalThis as Record<symbol, GroupState | undefined>;
shared[STATE_KEY] ??= {
	groups: new WeakMap(),
	intercepted: 0,
	warned: false,
};
const state = shared[STATE_KEY]!;

/** 工具行：按运行时字段判断，扩展侧与 Pi 侧不是同一个类 */
function isToolRow(value: unknown): boolean {
	if (value === null || typeof value !== "object") {
		return false;
	}

	const row = value as Record<string, unknown>;
	return typeof row.render === "function" &&
		typeof row.setExpanded === "function" &&
		typeof row.updateResult === "function" &&
		typeof row.markExecutionStarted === "function" &&
		typeof row.toolCallId === "string" &&
		typeof row.toolName === "string";
}

/** 助手消息组件：同样只看字段 */
function isAssistantMessage(value: unknown): boolean {
	if (value === null || typeof value !== "object") {
		return false;
	}

	const component = value as Record<string, unknown>;
	return typeof component.render === "function" &&
		"hideThinkingBlock" in component &&
		"updateContent" in component;
}

/** 助手消息是否有正文；只有思考与工具调用的消息不打断分组 */
function assistantHasText(value: unknown): boolean {
	const message = (value as { lastMessage?: { content?: unknown; stopReason?: unknown } }).lastMessage;
	if (message === undefined) {
		return false;
	}

	// 这些结束原因会在正文区域补一行提示
	if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length") {
		return true;
	}

	const content = Array.isArray(message.content) ? message.content : [];
	return content.some((block) => {
		const item = block as { type?: string; text?: string };
		return item.type === "text" && typeof item.text === "string" && item.text.trim() !== "";
	});
}

function isRunning(row: Component): boolean {
	return (row as { isPartial?: boolean }).isPartial === true;
}

function isFailed(row: Component): boolean {
	return (row as { result?: { isError?: boolean } }).result?.isError === true;
}

function spinnerFrame(): string {
	return SPINNER_FRAMES[Math.floor(Date.now() / SPINNER_INTERVAL_MS) % SPINNER_FRAMES.length]!;
}

/** 组头：折叠时只有这一行，展开后下面是各次调用 */
class ToolGroup extends Container {
	private readonly rows: Component[] = [];
	private expanded = false;
	private readonly header = new Text("", 0, 0);
	private readonly headerRegion: Component;
	private layout: Array<{ child: Component; start: number; end: number }> = [];

	constructor() {
		super();
		this.headerRegion = new MouseRegion(this.header, (event) => {
			if (event.type !== "click" || event.button !== "left") {
				return undefined;
			}

			// 只展开这个组，组内每次调用的结果仍然保持自己的折叠状态
			this.expanded = !this.expanded;
			return { handled: true };
		});
		this.refreshHeader();
	}

	addTool(row: Component): void {
		// 第一个行进组时跟随 Pi 当前的展开状态，之后的展开由点击决定
		if (this.rows.length === 0) {
			this.expanded = (row as { expanded?: boolean }).expanded === true;
		}

		this.rows.push(row);
	}

	/** 调用 Pi 的全局展开时连各次调用一起展开，点击组头只展开列表 */
	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		for (const row of this.rows) {
			(row as { setExpanded?: (value: boolean) => void }).setExpanded?.(expanded);
		}
	}

	/** 组头在每帧重建，工具行结束时不需要额外的通知 */
	private refreshHeader(): void {
		const theme = tryCurrentTheme();
		if (theme === undefined) {
			return;
		}

		const running = this.rows.some(isRunning);
		const failed = this.rows.filter(isFailed).length;
		const glyph = running ? theme.fg("success", spinnerFrame()) : theme.fg("dim", this.expanded ? "-" : "+");

		const commands = this.rows.filter((row) => COMMAND_TOOLS.has((row as { toolName?: string }).toolName ?? "")).length;
		const tools = this.rows.length - commands;
		const parts: string[] = [];
		if (commands > 0) {
			parts.push(`${commands} command${commands === 1 ? "" : "s"}`);
		}
		if (tools > 0) {
			parts.push(`${tools} tool${tools === 1 ? "" : "s"}`);
		}

		let text = ` ${glyph} ${theme.fg("text", parts.join(", "))}`;
		if (failed > 0) {
			text += ` ${theme.fg("error", `x ${failed} error${failed === 1 ? "" : "s"}`)}`;
		}

		this.header.setText(text);
	}

	/** 折叠时只有组头，展开后列出各次调用 */
	private shownChildren(): Component[] {
		return this.expanded ? [this.headerRegion, ...this.rows] : [this.headerRegion];
	}

	render(width: number): string[] {
		this.refreshHeader();

		// 与上文之间留一个空行，工具行自带的空行在折叠时不会渲染
		const lines: string[] = [""];
		this.layout = [];

		for (const child of this.shownChildren()) {
			const start = lines.length;
			for (const line of child.render(width)) {
				lines.push(line);
			}
			this.layout.push({ child, start, end: lines.length });
		}

		return lines;
	}

	/** 鼠标事件只发给实际显示的子组件 */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		for (const entry of this.layout) {
			if (event.y < entry.start || event.y >= entry.end) {
				continue;
			}

			const child = entry.child as { handleMouse?: (event: TuiMouseEvent) => TuiMouseEventResult | undefined };
			return child.handleMouse?.({
				...event,
				y: event.y - entry.start,
				height: entry.end - entry.start,
			});
		}

		return undefined;
	}

	invalidate(): void {
		this.header.invalidate();
		for (const row of this.rows) {
			row.invalidate();
		}
	}
}

/** 安装原型补丁，并把拦截逻辑指向当前加载的这一份 */
function install(): void {
	state.handler = route;

	const proto = Container.prototype as unknown as {
		addChild(component: Component): void;
	};

	const key = Symbol.for("kerolt.pi-tui.tool-groups.patch");
	if ((proto as unknown as Record<symbol, boolean>)[key] === true) {
		return;
	}

	Object.defineProperty(proto, key, { value: true });
	const originalAdd = proto.addChild;

	proto.addChild = function (this: object, component: Component) {
		if (state.handler?.(this, component) === true) {
			return;
		}

		return originalAdd.call(this, component);
	};
}

/** 把工具行收进组，返回 true 表示已经接管 */
function route(parent: object, component: Component): boolean {
	if (component instanceof ToolGroup) {
		return false;
	}

	if (!isToolRow(component)) {
		if (!isAssistantMessage(component)) {
			state.groups.delete(parent);
		}

		return false;
	}

	state.intercepted++;
	const proto = Container.prototype as unknown as {
		addChild(component: Component): void;
		removeChild(component: Component): void;
		children: Component[];
	};
	const children = (parent as { children?: Component[] }).children ?? [];
	const group = state.groups.get(parent);

	// 组之后只允许出现没有正文的助手消息
	const index = group === undefined ? -1 : children.indexOf(group);
	const tail = index >= 0 ? children.slice(index + 1) : [];
	const continuous = group !== undefined && tail.every((child) => isAssistantMessage(child) && !assistantHasText(child));

	if (group !== undefined && continuous) {
		if (tail.length > 0) {
			proto.removeChild.call(parent, group);
			proto.addChild.call(parent, group);
		}

		group.addTool(component);
		return true;
	}

	const next = new ToolGroup();
	state.groups.set(parent, next);
	proto.addChild.call(parent, next);
	next.addTool(component);
	return true;
}

/** 一轮结束后检查拦截是否命中过，容器结构变化时明确告知 */
function checkInterception(ctx: ExtensionContext): void {
	if (state.intercepted > 0 || state.warned || !ctx.hasUI || ctx.mode !== "tui") {
		return;
	}

	state.warned = true;
	markDegraded("工具分组未命中工具行");
	flushDegraded(ctx);
}

export default function (pi: ExtensionAPI) {
	install();

	pi.on("session_start", () => {
		install();
	});

	pi.on("tool_result", (_event, ctx) => {
		checkInterception(ctx);
	});
}
