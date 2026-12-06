/**
 * 活动文档跟踪：Obsidian「新窗口打开」是独立 BrowserWindow，各有自己的
 * document/window；主窗口代码裸用 document/window 只能看到主窗口。
 *
 * SelectionPill 在事件回调里把选区发生的文档记录为活动文档，
 * 词典/翻译卡片挂载与选区读取统一走这里，保证悬浮窗与选区同窗口。
 */

let activeDoc: Document = document;

/** 记录选区/交互发生在哪个文档（事件回调里调用） */
export function setActiveDocument(doc: Document | null | undefined): void {
	if (doc) {
		activeDoc = doc;
	}
}

/** 当前活动文档（最近一次有效选区/交互发生的窗口） */
export function getActiveDocument(): Document {
	return activeDoc;
}

/** 活动文档所属窗口 */
export function getActiveWindow(): Window {
	return activeDoc.defaultView ?? window;
}

/** 文档所属窗口被关闭时回落主窗口 */
export function clearActiveDocument(doc: Document): void {
	if (activeDoc === doc) {
		activeDoc = document;
	}
}
