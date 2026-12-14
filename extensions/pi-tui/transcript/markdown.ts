/**
 * 对话正文的 Markdown 改写。
 *
 * 使用 pi 公开的 registerMarkdownTransformer：它拿到渲染前的 Markdown 源文本，
 * 返回改过的文本，一个扩展只能注册一个改写函数。这里做两件事：加行首标记，
 * 让一、二级标题带下划线并保留井号前缀。思考块不在注册范围内，保持原样。
 *
 * 行首标记只用给用户消息 `›`，助手正文不加标记。首行是 Markdown 块级语法时
 * （围栏、标题、列表、引用、表格、缩进代码），单独起一行放标记，避免破坏原来的块。
 */

import type { ExtensionAPI, MarkdownMessageType } from "@earendil-works/pi-coding-agent";

/** 每种消息面使用的标记，没有登记的面不处理 */
const GLYPHS: Partial<Record<MarkdownMessageType, string>> = {
	user: "›",
};

/** 首行属于 Markdown 块级语法时不能直接在行首插入字符 */
const BLOCK_START = /^\s{0,3}(?:```|~~~|#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s?|\|)/;

/** 四个空格以上的缩进是代码块，同样不能插入 */
const INDENTED_CODE = /^ {4,}\S/;

/** 围栏代码块的开始与结束标记 */
const FENCE = /^ {0,3}(```|~~~)/;

/** 一、二级标题：行首最多三个空格，一到两个井号，后面接文字 */
const TOP_HEADING = /^( {0,3})(#{1,2})(?!#)\s+(\S.*)$/;

/** 在第一条非空行前放标记，已有标记时不重复添加 */
export function markFirstLine(markdown: string, glyph: string): string {
	if (markdown.startsWith(`${glyph} `)) {
		return markdown;
	}

	const lines = markdown.split("\n");
	const index = lines.findIndex((line) => line.trim() !== "");
	if (index < 0) {
		return markdown;
	}

	const line = lines[index]!;
	if (BLOCK_START.test(line) || INDENTED_CODE.test(line)) {
		lines.splice(index, 0, glyph);
	}
	else {
		lines[index] = `${glyph} ${line}`;
	}

	return lines.join("\n");
}

/**
 * 给一、二级标题加下划线，并把井号前缀写进标题文字里。
 *
 * 渲染组件只给一级标题加下划线，二级没有下划线，三级及以下保留 `#` 前缀。
 * 这里把一、二级都变成一级标题，原来的井号当普通文字写进标题内部，于是这两级
 * 同时得到下划线与 `#` / `##` 前缀；三级及更深保持原样，只有前缀。
 * 围栏代码块里的行不动，围栏外的缩进代码不会被匹配。
 */
export function underlineHeadings(markdown: string): string {
	const lines = markdown.split("\n");
	let fence: string | undefined;

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		const marker = FENCE.exec(line)?.[1];
		if (marker !== undefined) {
			// 只有同种围栏才关闭，``` 与 ~~~ 各自计数
			if (fence === undefined) {
				fence = marker;
			}
			else if (fence === marker) {
				fence = undefined;
			}
			continue;
		}

		if (fence !== undefined) {
			continue;
		}

		const match = TOP_HEADING.exec(line);
		if (match !== null) {
			lines[index] = `${match[1]}# ${match[2]} ${match[3]}`;
		}
	}

	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	pi.registerMarkdownTransformer((markdown, context) => {
		const glyph = GLYPHS[context.messageType];
		const body = underlineHeadings(markdown);
		if (glyph === undefined) {
			return body;
		}

		return markFirstLine(body, glyph);
	}, { messageTypes: ["user", "assistant"] });
}
