import { getActiveWindow } from "./activeDoc";

const MARGIN = 4;
const GAP = 8;

/**
 * 计算浮动卡片在选区附近的位置（视口坐标，用于 position: absolute 的卡片）。
 * 默认放选区下方，下方溢出则放上方，仍溢出则贴底/贴顶。
 * 视口尺寸与滚动量取自卡片所属窗口（pop-out 新窗口里卡片挂在那个窗口的 body 上）。
 */
export function positionCard(
	cardEl: HTMLElement,
	rect: DOMRect
): { top: number; left: number } {
	// 视口/滚动量取自卡片所属窗口：pop-out 新窗口里卡片挂在那个窗口的 body 上，
	// 主窗口裸 window 看不到新窗口的视口
	const win = cardEl.ownerDocument.defaultView ?? window;
	// 先显示以测量尺寸
	cardEl.setCssStyles({ display: "block" });
	const cardRect = cardEl.getBoundingClientRect();
	const cardW = cardRect.width;
	const cardH = cardRect.height;

	let top = rect.bottom + GAP + win.scrollY;
	let left = rect.left + win.scrollX + (rect.width - cardW) / 2;
	if (left < MARGIN + win.scrollX) {
		left = MARGIN + win.scrollX;
	}
	const maxLeft = win.innerWidth - cardW - MARGIN + win.scrollX;
	if (left > maxLeft) {
		left = maxLeft;
	}
	// 下方溢出则放上方
	const viewportBottom = win.innerHeight + win.scrollY;
	if (top + cardH > viewportBottom - MARGIN) {
		const aboveTop = rect.top - GAP - cardH + win.scrollY;
		if (aboveTop > MARGIN + win.scrollY) {
			top = aboveTop;
		} else {
			// 都放不下，贴近底部
			top = viewportBottom - cardH - MARGIN;
		}
	}
	return { top, left };
}

/** 在视口中央生成一个 fallback rect（用于选区已失效时），按活动窗口取视口 */
export function centerRect(): DOMRect {
	const win = getActiveWindow();
	return new DOMRect(
		win.innerWidth / 2 - 150,
		win.innerHeight / 2 - 60,
		300,
		40
	);
}
