import { getActiveDocument } from "../activeDoc";
import { positionCard } from "../popupUtils";
import { getFuriganaSegments } from "./furigana";
import { tagLabel } from "./tagZh";
import { toAccentCircle } from "./accentCircle";
import type { LookupResult, ContentNode } from "./types";

const CARD_CLASS = "nihong-ai-dict-popup";
type State = "loading" | "result" | "error" | "empty";

export class DictionaryPopup {
	private el: HTMLDivElement | null = null;
	/** 隐藏监听（scroll/mousedown）当前挂在哪个窗口的 document 上 */
	private listenedDoc: Document | null = null;
	private scrollHandler = (e: Event): void => {
		// 只在卡片所属窗口的主文档滚动时隐藏卡片；忽略子容器（如卡片内部、日志面板、设置页）的滚动，
		// 否则日志面板追加日志自动滚动会触发 document scroll capture 导致卡片误关。
		const doc = this.listenedDoc;
		if (!doc) {
			return;
		}
		const target = e.target;
		if (target === doc || target === doc.documentElement || target === doc.body) {
			this.hide();
		}
	};
	private externalClickHandler: ((e: MouseEvent) => void) | null = null;
	private copyHandler = (e: ClipboardEvent): void => {
		this.sanitizeCopy(e);
	};
	private clickHandler = (e: MouseEvent): void => {
		this.handleLinkClick(e);
	};

	constructor(
		private onNavigate?: (query: string) => void,
		private getFontSize?: () => number,
		private getAccents?: (expression: string, reading: string) => number[],
	) {}

	showLoading(rect: DOMRect): void {
		this.ensureEl();
		this.render("loading", "正在查词典…");
		this.position(rect);
		this.attachHideListeners();
	}

	showResult(terms: LookupResult[], rect: DOMRect): void {
		this.ensureEl();
		if (terms.length === 0) {
			this.render("empty", "未查到该词");
		} else {
			this.renderTerms(terms);
		}
		this.position(rect);
		this.attachHideListeners();
	}

	showError(message: string, rect: DOMRect): void {
		this.ensureEl();
		this.render("error", message);
		this.position(rect);
		this.attachHideListeners();
	}

	/** 获取卡片当前 bounding rect，供交叉引用重查复用 */
	getRect(): DOMRect | null {
		if (!this.el || this.el.style.display === "none") {
			return null;
		}
		return this.el.getBoundingClientRect();
	}

	hide(): void {
		if (this.el) {
			this.el.removeEventListener("copy", this.copyHandler);
			this.el.removeEventListener("click", this.clickHandler);
			this.el.remove();
			this.el = null;
		}
		if (this.listenedDoc) {
			this.listenedDoc.removeEventListener("scroll", this.scrollHandler, true);
			if (this.externalClickHandler) {
				this.listenedDoc.removeEventListener("mousedown", this.externalClickHandler);
			}
			this.externalClickHandler = null;
			this.listenedDoc = null;
		}
	}

	private ensureEl(): void {
		// 卡片挂在活动窗口；若已存在的卡片挂在别的窗口（跨窗口重查），丢弃重建
		if (this.el && this.el.ownerDocument !== getActiveDocument()) {
			this.hide();
		}
		if (this.el) {
			return;
		}
		const div = getActiveDocument().body.createDiv({ cls: CARD_CLASS });
		const fs = this.getFontSize?.() ?? 0;
		if (fs > 0) {
			div.setCssProps({ "--nihong-ai-dict-fs": `${fs}px` });
		}
		div.setCssStyles({ display: "none" });
		const close = div.createEl("button", { cls: "nihong-ai-dict-close" });
		close.textContent = "×";
		close.title = "关闭";
		close.addEventListener("click", (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.hide();
		});
		div.createDiv({ cls: "nihong-ai-dict-body" });
		this.el = div;
	}

	private render(state: State, content: string): void {
		if (!this.el) {
			return;
		}
		const body = this.el.querySelector(".nihong-ai-dict-body");
		if (!body) {
			return;
		}
		body.empty();
		this.el.dataset.state = state;
		if (state === "loading") {
			body.createDiv({ cls: "nihong-ai-spinner" });
			const label = body.createSpan();
			label.textContent = content;
		} else {
			const msg = body.createDiv({ cls: "nihong-ai-dict-message" });
			msg.textContent = content;
		}
	}

	private renderTerms(terms: LookupResult[]): void {
		if (!this.el) {
			return;
		}
		const body = this.el.querySelector(".nihong-ai-dict-body");
		if (!body) {
			return;
		}
		body.empty();
		this.el.dataset.state = "result";

		// 排序：expression === reading 的（纯假名词）排前，再按 score 降序
		const sorted = [...terms].sort((a, b) => {
			const aIsKana = a.expression === a.reading ? 0 : 1;
			const bIsKana = b.expression === b.reading ? 0 : 1;
			if (aIsKana !== bIsKana) {
				return aIsKana - bIsKana;
			}
			return b.score - a.score;
		});

		// 按 expression|reading 分组
		const groups = new Map<string, LookupResult[]>();
		for (const t of sorted) {
			const key = `${t.expression}|${t.reading}`;
			if (!groups.has(key)) {
				groups.set(key, []);
			}
			groups.get(key)!.push(t);
		}

		for (const [key, groupTerms] of groups) {
			const [expression, reading] = key.split("|");
			const entryDiv = body.createDiv({ cls: "nihong-ai-dict-entry" });

			// JMnedict 人名词典风格：reading 为空、glossary 存读音列表。
			// 不能以 reading === "" 判定——Jitendex 纯假名词头（如「何ごともなく」）reading 也为空，
			// 会把结构化释义当读音列表全部过滤掉导致整卡空白；以 lookup 注入的 source 字段为准。
			// 组内全部词条来自人名词典才按人名词典风格渲染 header（混合组走 Jitendex 渲染）。
			const isNamesDict = groupTerms.every((t) => t.source === "names");

			// 振假名 header
			const header = entryDiv.createDiv({ cls: "nihong-ai-dict-header" });
			if (!isNamesDict && reading !== "" && expression !== reading) {
				const segments = getFuriganaSegments(expression, reading);
				const wrapper = header.createSpan({ cls: "nihong-ai-dict-furigana" });
				// 每个 segment 用独立 <ruby> 包裹：base 文本 + <rt>（有 reading 时）。
				// 单 <ruby> 多 segment 时，<rt> 会注在其前所有 base 上方（错位），
				// 故每 segment 独立 <ruby> 保证 base 与假名一一配对对齐。
				for (const seg of segments) {
					const ruby = wrapper.createEl("ruby");
					ruby.appendText(seg.text);
					const rt = ruby.createEl("rt");
					rt.textContent = seg.reading;
				}
			} else {
				const span = header.createSpan({ cls: "nihong-ai-dict-furigana" });
				span.textContent = expression;
			}

			// 变形原因
			const first = groupTerms[0];
			if (first.deinflectionReasons && first.deinflectionReasons.length > 0) {
				const reason = header.createSpan({ cls: "nihong-ai-dict-reason" });
				reason.textContent = ` ← ${first.deinflectionReasons.join(" ← ")}`;
			}

			// 声调（pitch accent）：圆圈数字标记，多个候选用逗号分隔
			if (!isNamesDict) {
				const accents = this.getAccents?.(expression, reading);
				if (accents && accents.length > 0) {
					const accentSpan = header.createSpan({ cls: "nihong-ai-dict-accent" });
					accentSpan.textContent = accents
						.map((p) => toAccentCircle(p))
						.join(",");
					accentSpan.title = "声调（数字为声调核位置）";
				}
			}

			// 释义列表：普通词典用 <ol>（有序号）；names dict 用 div（无序号，更像读音表）
			const listEl = isNamesDict
				? entryDiv.createDiv({ cls: "nihong-ai-dict-senses nihong-ai-dict-senses-names" })
				: entryDiv.createEl("ol", { cls: "nihong-ai-dict-senses" });
			for (const term of groupTerms) {
				// 每 term 独立判定：混合组（人名词典 + Jitendex 同词头）各自按来源风格渲染
				const termIsNames = term.source === "names";
				const li = termIsNames
					? listEl.createDiv({ cls: "nihong-ai-dict-sense" })
					: listEl.createEl("li", { cls: "nihong-ai-dict-sense" });

				// 词性标签：names dict 显示中文释义（tag_bank notes 为空），Jitendex 保持原 tag 不映射
				if (term.tags.length > 0) {
					const tagSpan = li.createSpan({ cls: "nihong-ai-dict-tags" });
					for (const t of term.tags) {
						if (!t) {
							continue;
						}
						const tag = tagSpan.createSpan({ cls: "nihong-ai-dict-tag" });
						tag.textContent = termIsNames ? tagLabel(t) : t;
					}
				}

				// 释义内容
				const glossDiv = li.createDiv({ cls: "nihong-ai-dict-glossary" });
				if (termIsNames) {
					// JMnedict：glossary 是读音列表，作为读音显示（顿号分隔）
					const readings = term.glossary.filter((g): g is string => typeof g === "string");
					glossDiv.createSpan({ text: readings.join("、") });
				} else {
					for (const g of term.glossary) {
						this.renderContentNode(glossDiv, g as ContentNode);
					}
				}
			}
		}
	}

	private renderContentNode(container: HTMLElement, node: ContentNode): void {
		if (node == null) {
			return;
		}
		if (typeof node === "string") {
			const span = container.createSpan();
			span.textContent = node;
			return;
		}
		if (Array.isArray(node)) {
			for (const child of node) {
				this.renderContentNode(container, child);
			}
			return;
		}
		if (typeof node !== "object") {
			container.append(String(node));
			return;
		}
		if ("tag" in node) {
			const content = node;
			// createEl 的 tag 参数需 keyof HTMLElementTagNameMap；Yomitan 结构化内容的 tag
			// 是运行时 string，强转后由 createEl 创建并附加到 container（无需再 appendChild）
			const el = container.createEl(content.tag as keyof HTMLElementTagNameMap);
			if (content.data) {
				for (const [k, v] of Object.entries(content.data)) {
					if (k === "class") {
						el.className = `nihong-ai-dict-${v}`;
					} else {
						el.setAttribute(k, v);
					}
				}
			}
			if (content.href) {
				el.setAttribute("href", content.href);
			}
			if (content.title) {
				el.title = content.title;
			}
			if (content.lang) {
				el.lang = content.lang;
			}
			if (content.content !== undefined) {
				this.renderContentNode(el, content.content);
			}
			return;
		}
		if (!("type" in node)) {
			return;
		}
		const t = node;
		switch (t.type) {
			case "text": {
				const span = container.createSpan();
				span.textContent = t.text;
				break;
			}
			case "structured":
			case "structured-content": {
				this.renderContentNode(container, t.content);
				break;
			}
			case "link": {
				const a = container.createEl("a");
				if (t.href) {
					a.setAttribute("href", t.href);
				}
				if (t.text) {
					a.textContent = t.text;
				}
				if (t.content !== undefined) {
					this.renderContentNode(a, t.content);
				}
				break;
			}
			case "image": {
				const img = container.createEl("img");
				img.alt = t.title ?? "";
				img.title = t.title ?? "";
				if (t.width) {
					img.width = t.width;
				}
				if (t.height) {
					img.height = t.height;
				}
				img.loading = "lazy";
				break;
			}
			case "audio":
				break;
			case "quote": {
				const q = container.createEl("blockquote", { cls: "nihong-ai-dict-quote" });
				if (t.content !== undefined) {
					this.renderContentNode(q, t.content);
				}
				break;
			}
			case "footnote": {
				const fn = container.createEl("aside", { cls: "nihong-ai-dict-footnote" });
				if (t.reference) {
					fn.createSpan({
						cls: "nihong-ai-dict-footnote-ref",
						text: t.reference,
					});
				}
				if (t.content !== undefined) {
					this.renderContentNode(fn, t.content);
				}
				break;
			}
			case "deinflection": {
				if (t.variant) {
					container.createSpan({
						cls: "nihong-ai-dict-deinflection",
						text: t.variant,
					});
				}
				break;
			}
			case "example": {
				if (t.content !== undefined) {
					this.renderContentNode(container, t.content);
				}
				break;
			}
			default:
				break;
		}
	}

	private position(rect: DOMRect): void {
		if (!this.el) {
			return;
		}
		const { top, left } = positionCard(this.el, rect);
		this.el.setCssStyles({ top: `${top}px`, left: `${left}px` });
	}

	private attachHideListeners(): void {
		// 先卸载旧监听（可能挂在上一个窗口的 document 上），避免 lookupInPopup 重查时累积重复绑定
		const oldDoc = this.listenedDoc;
		if (oldDoc) {
			oldDoc.removeEventListener("scroll", this.scrollHandler, true);
			if (this.externalClickHandler) {
				oldDoc.removeEventListener("mousedown", this.externalClickHandler);
			}
		}
		if (this.el) {
			this.el.removeEventListener("copy", this.copyHandler);
			this.el.removeEventListener("click", this.clickHandler);
		}
		// 隐藏监听挂到卡片所属窗口的 document 上（pop-out 新窗口里滚动/点击都发生在那个窗口）
		const doc = this.el?.ownerDocument ?? getActiveDocument();
		doc.addEventListener("scroll", this.scrollHandler, true);
		this.externalClickHandler = (e: MouseEvent): void => {
			if (e.target instanceof Element && e.target.closest(`.${CARD_CLASS}`)) {
				return;
			}
			this.hide();
		};
		doc.addEventListener("mousedown", this.externalClickHandler);
		this.listenedDoc = doc;
		if (this.el) {
			this.el.addEventListener("copy", this.copyHandler);
			this.el.addEventListener("click", this.clickHandler);
		}
	}

	/** 拦截交叉引用/外链点击，防止 Obsidian 把 ?query= 当 vault 文件路径解析导致崩溃 */
	private handleLinkClick(e: MouseEvent): void {
		const target = e.target;
		if (!(target instanceof Element)) {
			return;
		}
		const anchor = target.closest("a");
		if (!anchor) {
			return;
		}
		e.preventDefault();
		e.stopPropagation();
		const href = anchor.getAttribute("href") ?? "";
		if (href.startsWith("?")) {
			// Yomitan 内部交叉引用：?query=WORD&wildcards=off&...
			const params = new URLSearchParams(href.slice(1));
			const query = params.get("query");
			if (query && this.onNavigate) {
				this.onNavigate(decodeURIComponent(query));
			}
			return;
		}
		if (/^https?:\/\//i.test(href)) {
			window.open(href, "_blank", "noopener,noreferrer");
			return;
		}
		// 其他不识别的链接不导航
	}

	/** 复制时剥离振假名 <rt>，只留汉字本体 */
	private sanitizeCopy(e: ClipboardEvent): void {
		const selection = (this.el?.ownerDocument ?? document).getSelection();
		if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
			return;
		}
		const range = selection.getRangeAt(0);
		// 只处理选区与本卡片有交集的情况
		if (!this.el || !this.el.contains(range.commonAncestorContainer) && !range.intersectsNode(this.el)) {
			return;
		}
		const fragment = range.cloneContents();
		// 移除所有 <rt>（振假名注音）——保留 <ruby> 的 base text
		fragment.querySelectorAll("rt").forEach((rt) => rt.remove());
		const text = this.fragmentToText(fragment);
		const plain = text.replace(/\n{3,}/g, "\n\n").trim();
		if (e.clipboardData) {
			e.clipboardData.setData("text/plain", plain);
			e.preventDefault();
		}
	}

	private fragmentToText(fragment: DocumentFragment): string {
		// 用 innerText 取视觉换行（尊重 block 元素），fallback 到 textContent
		const div = createDiv();
		div.appendChild(fragment);
		return div.innerText || div.textContent || "";
	}
}
