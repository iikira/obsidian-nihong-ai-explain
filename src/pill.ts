import { setIcon, Platform } from "obsidian";
import { selectionToCleanText } from "./utils/rubyText";
import { logInfo } from "./log";
import {
	setActiveDocument,
	clearActiveDocument,
} from "./activeDoc";

const FALLBACK_PILL_ID = "nihong-ai-pill";
const LEXIS_PILL_SELECTOR = ".lexis-sel-pill";
const ACTION_ATTR = "data-nihong-action";

const SELECTOR_HOSTS = [
	".markdown-source-view",
	".markdown-reading-view",
	".markdown-preview-view",
	".markdown-preview-sizer",
];

const FALLBACK_DELAY_MS = 150;
const SELECTION_DEBOUNCE_MS = 300;

function inHost(node: Node | null): boolean {
	if (!node) {
		return false;
	}
	let el: Element | null;
	if (node.nodeType === Node.ELEMENT_NODE) {
		el = node as Element;
	} else if (node.nodeType === Node.TEXT_NODE) {
		el = node.parentElement;
	} else {
		return false;
	}
	if (!el) {
		return false;
	}
	return SELECTOR_HOSTS.some((sel) => el.closest(sel) != null);
}

export interface PillAction {
	id: string;
	label: string;
	icon?: string;
	handler: (text: string) => Promise<void> | void;
}

/**
 * 单个文档（窗口）的绑定状态：监听、Lexis observer、fallback pill、计时器。
 * Obsidian「新窗口打开」是独立 BrowserWindow，每个窗口都有自己的 document，
 * 事件/选区/悬浮元素都按文档隔离（Lexis 的 WorkspaceDocuments 同款模式）。
 */
interface DocBinding {
	doc: Document;
	win: Window;
	/** 解绑该文档全部监听的清理函数 */
	detachListeners: () => void;
	observer: MutationObserver;
	fallbackEl: HTMLDivElement | null;
	/** mouseup/selectionchange 后等 Lexis 的 fallback 计时 */
	pendingFallbackTimer: number | null;
	/** selectionchange 去抖计时 */
	pendingSelectionDebounce: number | null;
}

/**
 * 选区浮动按钮控制器。
 *
 * 优先策略：检测 lexis 的 .lexis-sel-pill 出现后，把自己的按钮
 * 注入进去（与「加入词库」并排显示），避免双 pill 冲突。
 *
 * Fallback：若 lexis 未安装/未启用/选区被 lexis 拒绝（如 >60 字符），
 * 在 mouseup 后 FALLBACK_DELAY_MS 内未观察到 lexis pill，则弹我们自己的
 * .nihong-ai-pill（与 lexis 不冲突，且 z-index 同层）。
 *
 * 多窗口：attach() 绑主窗口；main.ts 在 workspace window-open/window-close
 * 时调 attachWindow/detachWindow，每个窗口（pop-out）独立一份监听与 fallback pill。
 */
export class SelectionPill {
	private actions: PillAction[];
	/** 文档 → 绑定状态（主窗口 + 各 pop-out 窗口） */
	private bindings = new Map<Document, DocBinding>();
	private currentSelection = "";
	/** 禁用 Lexis 悬浮窗（开关打开后 true）：不注入 Lexis pill，强制走自家 fallback */
	private disabledLexis = false;
	/** 移动端悬浮窗是否固定在底部居中（true=固定，false=跟随选区）；仅移动端生效 */
	private mobileFixed = true;
	/** 移动端悬浮窗固定时距底端的距离（px） */
	private mobileFixedBottom = 100;

	constructor(actions: PillAction[]) {
		this.actions = actions;
	}

	/** 绑定主窗口文档 */
	attach(): void {
		this.attachWindow(document);
	}

	/** 绑定一个窗口的文档（幂等）：监听 + Lexis observer + 记入 bindings */
	attachWindow(doc: Document): void {
		if (this.bindings.has(doc)) {
			return;
		}
		const win = doc.defaultView;
		if (!win) {
			return;
		}
		const detachFns: (() => void)[] = [];
		const listen = (
			type: string,
			listener: EventListenerOrEventListenerObject,
			options?: boolean | AddEventListenerOptions,
		): void => {
			doc.addEventListener(type, listener, options);
			detachFns.push(() => doc.removeEventListener(type, listener, options));
		};

		listen("mouseup", (e) => this.onMouseUp(doc, e as MouseEvent));
		listen("selectionchange", () => this.onSelectionChange(doc));
		listen("scroll", (e) => this.onScroll(doc, e), true);
		listen("keydown", (e) => this.onKeyDown(doc, e as KeyboardEvent));

		// 窗口获得焦点时更新活动文档（快捷键命令读活动窗口选区——
		// focus 跟踪保证"活动窗口 = 当前聚焦窗口"，而非"最近选过词的窗口"）
		const onFocus = () => setActiveDocument(doc);
		win.addEventListener("focus", onFocus);
		detachFns.push(() => win.removeEventListener("focus", onFocus));

		const observer = new MutationObserver((mutations) => {
			for (const m of mutations) {
				m.addedNodes.forEach((node) => {
					if (node.nodeType !== Node.ELEMENT_NODE) {
						return;
					}
					const el = node as Element;
					if (el.matches?.(LEXIS_PILL_SELECTOR)) {
						if (this.disabledLexis) {
							// 禁用 Lexis：立即移除 Lexis 自身的 pill，
							// 让其悬浮窗完全不弹出
							el.remove();
							return;
						}
						this.injectInto(el);
					}
				});
			}
		});
		observer.observe(doc.body, { childList: true, subtree: false });

		logInfo("main", `pill 绑定窗口（${doc === document ? "主窗口" : "新窗口"}）`);
		this.bindings.set(doc, {
			doc,
			win,
			detachListeners: () => {
				for (const fn of detachFns) {
					fn();
				}
			},
			observer,
			fallbackEl: null,
			pendingFallbackTimer: null,
			pendingSelectionDebounce: null,
		});
	}

	/** 解绑一个窗口的文档：移除监听/observer/fallback pill/计时器 */
	detachWindow(doc: Document): void {
		const binding = this.bindings.get(doc);
		if (!binding) {
			return;
		}
		binding.detachListeners();
		binding.observer.disconnect();
		this.clearFallbackTimer(binding);
		this.clearSelectionDebounce(binding);
		binding.fallbackEl?.remove();
		binding.fallbackEl = null;
		this.bindings.delete(doc);
		logInfo("main", `pill 解绑窗口（${doc === document ? "主窗口" : "新窗口"}）`);
		clearActiveDocument(doc);
	}

	/** 解绑全部窗口（插件卸载） */
	detach(): void {
		for (const doc of [...this.bindings.keys()]) {
			this.detachWindow(doc);
		}
	}

	/**
	 * 切换「禁用 Lexis 悬浮窗」开关。
	 * - true：完全阻止 Lexis 自身悬浮窗弹出——检测到 .lexis-sel-pill 加入 DOM
	 *   即立即移除；同时移除当前已存在的 Lexis pill。选区悬浮窗改用本插件
	 *   自家 fallback pill。
	 * - false：恢复 Lexis pill 注入逻辑。
	 */
	setDisabledLexis(disabled: boolean): void {
		this.disabledLexis = disabled;
		if (disabled) {
			// 立即移除各窗口当前已存在的 Lexis pill
			for (const binding of this.bindings.values()) {
				const existing = binding.doc.querySelector(LEXIS_PILL_SELECTOR);
				if (existing instanceof HTMLElement) {
					existing.remove();
				}
			}
		} else {
			// 恢复注入：对各窗口已显示的 Lexis pill 重新注入
			this.refreshVisiblePill();
		}
	}

	/** 设置移动端悬浮窗固定模式 + 距底端距离；立即重定位已显示的 pill */
	setMobileFixed(fixed: boolean, bottom: number): void {
		this.mobileFixed = fixed;
		this.mobileFixedBottom = bottom;
		this.refreshVisiblePill();
	}

	private refreshVisiblePill(): void {
		for (const binding of this.bindings.values()) {
			// 禁用 Lexis 时：Lexis pill 已被 observer/setDisabledLexis 移除，
			// 此处仅刷新自家 fallback（若在显示中）
			if (this.disabledLexis) {
				if (binding.fallbackEl) {
					this.hideFallback(binding);
					this.showFallback(binding);
				}
				continue;
			}
			const lexisPill = binding.doc.querySelector(LEXIS_PILL_SELECTOR);
			if (lexisPill instanceof HTMLElement) {
				this.clearInjectedButtons(lexisPill);
				this.injectInto(lexisPill);
				continue;
			}
			if (binding.fallbackEl) {
				this.hideFallback(binding);
				this.showFallback(binding);
			}
		}
	}

	private clearInjectedButtons(host: HTMLElement): void {
		const btns = host.querySelectorAll(`[${ACTION_ATTR}]`);
		btns.forEach((b) => b.remove());
	}

	private onMouseUp(doc: Document, e: MouseEvent): void {
		const binding = this.bindings.get(doc);
		if (!binding) {
			return;
		}
		if (e.button !== 0) {
			return;
		}
		// 点击在自家 fallback pill 上：交给按钮自身处理
		if (
			e.target instanceof Element &&
			e.target.closest(`#${FALLBACK_PILL_ID}`)
		) {
			return;
		}
		// 点击在 lexis pill 上（含我们注入的按钮）：交给按钮处理
		if (
			e.target instanceof Element &&
			e.target.closest(LEXIS_PILL_SELECTOR)
		) {
			return;
		}
		const sel = this.readSelection(doc);
		if (sel == null) {
			this.hideFallback(binding);
			this.currentSelection = "";
			return;
		}
		setActiveDocument(doc);
		this.currentSelection = sel;
		// 选区变化：复位 fallback 按钮视觉（实际可点性由 main 层 tryStartTask 兜底）
		this.resetFallbackButtons(binding);
		this.scheduleShowAfterSelection(binding);
	}

	/**
	 * 选区确定后启动 fallback 计时：等 FALLBACK_DELAY_MS 看 lexis 是否弹 pill，
	 * 未弹则自己 fallback。mouseup（桌面）与 selectionchange 去抖（移动）共用此逻辑。
	 */
	private scheduleShowAfterSelection(binding: DocBinding): void {
		this.clearFallbackTimer(binding);
		binding.pendingFallbackTimer = binding.win.setTimeout(() => {
			binding.pendingFallbackTimer = null;
			// lexis 未弹 pill（或选区被其规则拒绝），自己弹
			// 再校验一次选区仍有效
			if (this.readSelection(binding.doc) != null) {
				this.showFallback(binding);
			}
		}, FALLBACK_DELAY_MS);
	}

	private onSelectionChange(doc: Document): void {
		const binding = this.bindings.get(doc);
		if (!binding) {
			return;
		}
		const sel = this.readSelection(doc);
		if (sel == null) {
			this.clearSelectionDebounce(binding);
			this.hideFallback(binding);
			this.currentSelection = "";
			return;
		}
		setActiveDocument(doc);
		// 移动端选区确定后 mouseup 不一定触发，用 selectionchange 兜底。
		// 去抖 SELECTION_DEBOUNCE_MS 避免拖选过程中频繁触发，且让选区稳定。
		this.clearSelectionDebounce(binding);
		binding.pendingSelectionDebounce = binding.win.setTimeout(() => {
			binding.pendingSelectionDebounce = null;
			// 去抖结束后再次校验选区仍有效（用户可能中途清空了）
			const cur = this.readSelection(doc);
			if (cur == null) {
				this.hideFallback(binding);
				this.currentSelection = "";
				return;
			}
			this.currentSelection = cur;
			// 选区变化：复位 fallback 按钮视觉（实际可点性由 main 层 tryStartTask 兜底）
			this.resetFallbackButtons(binding);
			// 复用 mouseup 的"等 lexis / fallback"逻辑
			this.scheduleShowAfterSelection(binding);
		}, SELECTION_DEBOUNCE_MS);
	}

	private onScroll(doc: Document, e: Event): void {
		const binding = this.bindings.get(doc);
		if (!binding) {
			return;
		}
		// 只在主文档滚动时隐藏悬浮窗；忽略子容器（如日志面板、设置页内部）的滚动，
		// 否则日志面板追加日志自动滚动会触发 document scroll capture 导致悬浮窗误关。
		const target = e.target;
		if (target === doc || target === doc.documentElement || target === doc.body) {
			this.hideFallback(binding);
		}
	}

	private onKeyDown(doc: Document, e: KeyboardEvent): void {
		if (e.key !== "Escape") {
			return;
		}
		const binding = this.bindings.get(doc);
		if (!binding) {
			return;
		}
		this.hideFallback(binding);
	}

	/** 读取指定文档所在窗口的选区（pop-out 窗口的选区不在主 window 里） */
	private readSelection(doc: Document): string | null {
		const sel = doc.getSelection();
		if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
			return null;
		}
		const range = sel.getRangeAt(0);
		if (!range) {
			return null;
		}
		if (!inHost(range.commonAncestorContainer) && !inHost(range.startContainer)) {
			return null;
		}
		const text = selectionToCleanText(sel).trim();
		if (!text) {
			return null;
		}
		return text;
	}

	/** 当 lexis pill 出现时，把自己的按钮注入进去（去重） */
	private injectInto(lePill: Element): void {
		// 禁用 Lexis 时：完全不注入
		if (this.disabledLexis) {
			return;
		}
		const doc = lePill.ownerDocument;
		const binding = this.bindings.get(doc);
		if (!binding) {
			return;
		}
		// 仅当存在有效选区时才注入（避免 lexis 在我们选区已失效后仍弹 pill）
		const sel = this.readSelection(doc);
		if (sel != null) {
			setActiveDocument(doc);
			this.currentSelection = sel;
		}
		// 取消 fallback 计时：lexis 已弹 pill
		this.clearFallbackTimer(binding);
		this.hideFallback(binding);

		for (const action of this.actions) {
			if (lePill.querySelector(`[${ACTION_ATTR}="${action.id}"]`)) {
				continue; // 已注入
			}
			const btn = lePill.createSpan({ cls: "lexis-sel-pill-btn" });
			btn.setAttribute(ACTION_ATTR, action.id);
			if (action.icon) {
				setIcon(btn, action.icon);
			} else {
				btn.textContent = action.label;
			}
			btn.title = action.label;
			btn.addEventListener("click", (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				if (btn.getAttribute("data-busy") === "true") {
					return;
				}
				const text = this.currentSelection || this.readSelection(doc) || "";
				if (!text) {
					return;
				}
				// 按钮所在窗口即活动窗口（卡片/弹窗要挂进同一窗口）
				setActiveDocument(doc);
				// 仅禁用被点击按钮自身；防重入由 main 的 tryStartTask 统一处理
				this.markBusy(btn, true);
				void Promise.resolve(action.handler(text)).finally(() => {
					this.markBusy(btn, false);
				});
			});
		}

		// 注入新按钮后 pill 变宽，lexis 用旧宽度算的 left 已失效，重新定位防出屏
		this.repositionPill(lePill);
	}

	/** 移动端把 pill 固定显示在距底端（mobileFixedBottom）px、水平居中的位置 */
	private positionFixedCenter(pill: HTMLElement): void {
		pill.setCssStyles({
			top: "",
			bottom: `${this.mobileFixedBottom}px`,
			left: "50%",
			transform: "translateX(-50%)",
		});
	}

	/** 重新定位 pill，确保不出视口；选区底部空间不足时弹到选区上方 */
	private repositionPill(pill: Element): void {
		const el = pill as HTMLElement;
		// 移动端：固定位置显示（距底端 mobileFixedBottom px 居中），不跟随选区
		if (Platform.isMobileApp && this.mobileFixed) {
			this.positionFixedCenter(el);
			return;
		}
		el.setCssStyles({ transform: "", bottom: "" });
		const win = el.ownerDocument.defaultView;
		if (!win) {
			return;
		}
		const sel = win.getSelection();
		if (!sel || sel.rangeCount === 0) {
			return;
		}
		const rect = sel.getRangeAt(0).getBoundingClientRect();
		if (!rect || (rect.width === 0 && rect.height === 0)) {
			return;
		}
		// 强制布局以拿真实尺寸
		const pw = el.offsetWidth;
		const ph = el.offsetHeight;
		if (pw === 0 || ph === 0) {
			// 尚未布局，下一帧再试
			win.requestAnimationFrame(() => this.repositionPill(pill));
			return;
		}
		const margin = 6;
		const vw = win.innerWidth;
		const vh = win.innerHeight;
		// 水平：默认贴选区左边缘，右溢出则左移，仍超宽则贴左 6px
		let left = Math.max(margin, Math.min(rect.left, vw - pw - margin));
		if (rect.left + pw > vw - margin) {
			// 右边放不下：尝试向左对齐选区右边缘
			left = Math.max(margin, rect.right - pw);
		}
		// 垂直：默认选区下方，下方不够则上方
		let top = rect.bottom + margin;
		if (top + ph > vh - margin) {
			const above = rect.top - ph - margin;
			if (above >= margin) {
				top = above;
			} else {
				// 上下都紧：贴底
				top = Math.max(margin, vh - ph - margin);
			}
		}
		el.setCssStyles({ top: `${top}px`, left: `${left}px` });
	}

	private markBusy(el: HTMLElement, busy: boolean): void {
		if (busy) {
			el.setAttribute("data-busy", "true");
			el.setCssStyles({ opacity: "0.5", pointerEvents: "none" });
		} else {
			el.removeAttribute("data-busy");
			el.setCssStyles({ opacity: "", pointerEvents: "" });
		}
	}

	/** 选区变化时复位 fallback pill 所有按钮的视觉状态（按钮实际可点性由 main 层 tryStartTask 兜底） */
	private resetFallbackButtons(binding: DocBinding): void {
		if (!binding.fallbackEl) {
			return;
		}
		const btns = binding.fallbackEl.querySelectorAll(".nihong-ai-pill-btn");
		btns.forEach((el) => {
			if (el.instanceOf(HTMLElement)) {
				this.markBusy(el, false);
			}
		});
	}

	// ====== Fallback pill（lexis 未弹时） ======

	private showFallback(binding: DocBinding): void {
		const { doc, win } = binding;
		// 双保险：未禁用 Lexis 时，若 lexis 已弹 pill 则不弹自家 fallback，避免重复
		// （禁用模式下 Lexis pill 已被移除，此处必为 false，照常弹自家 fallback）
		if (
			!this.disabledLexis &&
			doc.querySelector(LEXIS_PILL_SELECTOR)
		) {
			return;
		}
		const sel = win.getSelection();
		if (!sel || sel.rangeCount === 0) {
			return;
		}
		const rect = sel.getRangeAt(0).getBoundingClientRect();
		if (!rect || (rect.width === 0 && rect.height === 0)) {
			return;
		}
		this.ensureFallbackEl(binding);
		const el = binding.fallbackEl!;
		// 移动端：固定位置（距底端 mobileFixedBottom px 居中），不跟随选区
		if (Platform.isMobileApp && this.mobileFixed) {
			this.positionFixedCenter(el);
			el.setCssStyles({ display: "inline-flex" });
			return;
		}
		el.setCssStyles({ bottom: "", transform: "" });
		const gap = 6;
		const pillW = 28 + this.actions.length * 70;
		let top = rect.bottom + gap + win.scrollY;
		let left = rect.left + win.scrollX + (rect.width - pillW) / 2;
		if (left < 4) {
			left = 4;
		}
		const maxLeft = win.innerWidth - pillW - 4;
		if (left > maxLeft) {
			left = maxLeft;
		}
		el.setCssStyles({ top: `${top}px`, left: `${left}px`, display: "inline-flex" });
	}

	private ensureFallbackEl(binding: DocBinding): void {
		if (binding.fallbackEl) {
			return;
		}
		const doc = binding.doc;
		const div = doc.body.createDiv({
			cls: "nihong-ai-pill",
			attr: { id: FALLBACK_PILL_ID },
		});
		div.setCssStyles({ display: "none" });
		// 防止点击 pill 时选区收起
		div.addEventListener("mousedown", (ev) => ev.preventDefault());
		for (const action of this.actions) {
			const btn = div.createEl("button", { cls: "nihong-ai-pill-btn" });
			if (action.icon) {
				setIcon(btn, action.icon);
			} else {
				btn.textContent = action.label;
			}
			btn.title = action.label;
			btn.addEventListener("click", (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				if (btn.getAttribute("data-busy") === "true") {
					return;
				}
				const text = this.currentSelection;
				if (!text) {
					return;
				}
				// 按钮所在窗口即活动窗口（卡片/弹窗要挂进同一窗口）
				setActiveDocument(doc);
				// 仅禁用被点击按钮自身；防重入由 main 的 tryStartTask 统一处理
				// 不 hideFallback / currentSelection=""：保留 pill 供并行任务
				this.markBusy(btn, true);
				void Promise.resolve(action.handler(text)).finally(() => {
					this.markBusy(btn, false);
				});
			});
		}
		binding.fallbackEl = div;
	}

	private hideFallback(binding: DocBinding): void {
		if (binding.fallbackEl) {
			binding.fallbackEl.setCssStyles({ display: "none" });
		}
	}

	private clearFallbackTimer(binding: DocBinding): void {
		if (binding.pendingFallbackTimer != null) {
			binding.win.clearTimeout(binding.pendingFallbackTimer);
			binding.pendingFallbackTimer = null;
		}
	}

	private clearSelectionDebounce(binding: DocBinding): void {
		if (binding.pendingSelectionDebounce != null) {
			binding.win.clearTimeout(binding.pendingSelectionDebounce);
			binding.pendingSelectionDebounce = null;
		}
	}
}
