import { getActiveDocument } from "../activeDoc";
import { positionCard } from "../popupUtils";

const CARD_CLASS = "nihong-ai-translate-card";

type State = "loading" | "result" | "error";

/**
 * 在选区附近显示译文浮动卡片。
 * 调用方传入选区 rect（视口坐标），show*() 系列方法负责渲染并定位。
 * 卡片挂在活动窗口（pop-out 新窗口里选词，卡片也显示在那个窗口）。
 */
export class TranslateCard {
	private el: HTMLDivElement | null = null;
	/** scroll 隐藏监听当前挂在哪个窗口的 document 上 */
	private listenedDoc: Document | null = null;
	/** 点击卡片外部关闭的监听（挂在卡片所属 document 上，关闭时自摘除） */
	private docClickHandler: ((e: MouseEvent) => void) | null = null;
	private scrollHandler = (e: Event): void => {
		// 只在卡片所属窗口的主文档滚动时隐藏卡片；忽略子容器（如日志面板、设置页内部）的滚动，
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

	/** 在选区附近显示 loading 状态 */
	showLoading(rect: DOMRect): void {
		this.ensureEl();
		this.render("loading", "正在翻译…");
		this.position(rect);
		this.attachHideListeners();
	}

	/** 显示译文 */
	showResult(text: string, rect: DOMRect): void {
		this.ensureEl();
		this.render("result", text);
		this.position(rect);
	}

	/** 显示错误 */
	showError(message: string, rect: DOMRect): void {
		this.ensureEl();
		this.render("error", message);
		this.position(rect);
	}

	hide(): void {
		if (this.el) {
			this.el.setCssStyles({ display: "none" });
			this.el.remove();
			this.el = null;
		}
		// 摘除挂在卡片所属 document 上的监听（scroll + 点击外部关闭）
		const doc = this.listenedDoc;
		if (doc) {
			doc.removeEventListener("scroll", this.scrollHandler, true);
			if (this.docClickHandler) {
				doc.removeEventListener("mousedown", this.docClickHandler);
			}
		}
		this.listenedDoc = null;
		this.docClickHandler = null;
	}

	private ensureEl(): void {
		// 卡片挂在活动窗口；若已存在的卡片挂在别的窗口（跨窗口重译），丢弃重建
		if (this.el && this.el.ownerDocument !== getActiveDocument()) {
			this.hide();
		}
		if (this.el) {
			return;
		}
		const div = getActiveDocument().body.createDiv({ cls: CARD_CLASS });
		div.setCssStyles({ display: "none" });
		const close = div.createEl("button", { cls: "nihong-ai-translate-close" });
		close.textContent = "×";
		close.title = "关闭";
		close.addEventListener("click", (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.hide();
		});
		div.createDiv({ cls: "nihong-ai-translate-body" });
		// 点击卡片外部关闭（挂在卡片所属 document 上）
		const doc = div.ownerDocument;
		this.docClickHandler = (e: MouseEvent): void => {
			if (e.target instanceof Element && e.target.closest(`.${CARD_CLASS}`)) {
				return;
			}
			this.hide();
		};
		doc.addEventListener("mousedown", this.docClickHandler);
		// 记录监听所挂的 document（hide() 从同一 document 摘除）
		this.listenedDoc = doc;
		this.el = div;
	}

	private render(state: State, content: string): void {
		if (!this.el) {
			return;
		}
		const body = this.el.querySelector(".nihong-ai-translate-body");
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
			const pre = body.createDiv({ cls: "nihong-ai-translate-text" });
			pre.textContent = content;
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
		// scroll 隐藏监听挂到卡片所属窗口的 document 上
		const doc = this.el?.ownerDocument ?? getActiveDocument();
		doc.addEventListener("scroll", this.scrollHandler, true);
		this.listenedDoc = doc;
	}
}
