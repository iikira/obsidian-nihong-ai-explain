import {
	MarkdownView,
	Notice,
	Plugin,
	TFile,
} from "obsidian";
import {
	DEFAULT_SETTINGS,
	type ModelGroup,
	NihongAIExplainSettings,
	NihongAIExplainSettingTab,
} from "./settings";
import { getActiveWindow, setActiveDocument } from "./activeDoc";
import { SelectionPill, type PillAction } from "./pill";
import { TranslateService } from "./translate/service";
import { LRUTranslateCache } from "./translate/cache";
import { ExplainService } from "./explain/service";
import { GrammarService } from "./grammar/service";
import { LookupService } from "./dictionary/lookupService";
import { ConverterService } from "./converter/service";
import { EPUB_VIEW_TYPE, EpubView } from "./converter/view";
import { LOG_VIEW_TYPE, LogPanelView } from "./log/view";
import { logError, errMsg } from "./log";
import { DictionaryManager } from "./dictionary/manager";
import { getSelectionRect } from "./utils";
import { cleanSelectionText, selectionToCleanText } from "./utils/rubyText";
import {
	speakText,
	stopSpeak,
	setTTSConfig,
	initTTSCache,
	closeTTSCache,
} from "./tts";



export default class NihongAIExplainPlugin extends Plugin {
	settings!: NihongAIExplainSettings;
	private pill: SelectionPill | null = null;
	private translateService: TranslateService | null = null;
	private explainService: ExplainService | null = null;
	private grammarService: GrammarService | null = null;
	private lookupService: LookupService | null = null;
	private converterService: ConverterService | null = null;
	dictionaryManager: DictionaryManager | null = null;

	/** 暴露翻译缓存供设置页读取（显示条数 / 清空） */
	get translateCache(): LRUTranslateCache | null {
		return this.translateService?.cache ?? null;
	}

	async onload(): Promise<void> {
		await this.loadSettings();
		setTTSConfig({
			engine: this.settings.ttsEngine,
			voice: this.settings.ttsEngine === "windows"
				? this.settings.ttsWindowsVoice
				: "",
			rate: this.settings.ttsRate,
			googleDomain: this.settings.ttsGoogleDomain,
		});
		// 初始化 TTS 持久化缓存：从 IndexedDB 加载字节、重建 blobUrl（加载前缓存空）
		// 库名按 vault 隔离：所有 vault 共享同一 origin，需在库名层面区分
		void initTTSCache(this.app.vault.getName());
		this.addSettingTab(new NihongAIExplainSettingTab(this.app, this));

		this.translateService = new TranslateService({
			settings: () => this.settings,
			getModelGroup: () => this.getTranslateModelGroup(),
			tryStartTask: (a, t) => this.tryStartTask(a, t),
			finishTask: (a, t) => this.finishTask(a, t),
			getSelectionRect: () => getSelectionRect(),
			getApp: () => this.app,
		});
		this.dictionaryManager = new DictionaryManager();
		this.dictionaryManager.setApp(this.app);
		if (this.manifest.dir) {
			this.dictionaryManager.setPluginDir(this.manifest.dir);
		}
		await this.dictionaryManager.init();
		this.explainService = new ExplainService({
			settings: () => this.settings,
			getModelGroup: () => this.getExplainModelGroup(),
			tryStartTask: (a, t) => this.tryStartTask(a, t),
			finishTask: (a, t) => this.finishTask(a, t),
			vault: () => this.app.vault,
			lookup: (text) =>
				this.dictionaryManager ? this.dictionaryManager.lookup(text) : Promise.resolve([]),
			isDictionaryReady: () => {
				const m = this.dictionaryManager;
				return !!m && m.isReady;
			},
			getAccents: (expression, reading) =>
				this.dictionaryManager?.getAccents(expression, reading) ?? [],
		});
		this.grammarService = new GrammarService({
			settings: () => this.settings,
			getModelGroup: () => this.getGrammarModelGroup(),
			tryStartTask: (a, t) => this.tryStartTask(a, t),
			finishTask: (a, t) => this.finishTask(a, t),
			vault: () => this.app.vault,
		});
		this.lookupService = new LookupService({
			getManager: () => this.dictionaryManager,
			getDictFontSize: () => this.settings.dictFontSize,
			tryStartTask: (a, t) => this.tryStartTask(a, t),
			finishTask: (a, t) => this.finishTask(a, t),
			getSelectionRect: () => getSelectionRect(),
		});
		this.converterService = new ConverterService({
			getVault: () => this.app.vault,
			getSettings: () => this.settings,
			tryStartTask: (a, k) => this.tryStartTask(a, k),
			finishTask: (a, k) => this.finishTask(a, k),
		});
		this.registerEpubView();
		this.registerLogView();

		this.pill = new SelectionPill(this.buildPillActions());
		this.pill.attach();
		// pop-out 新窗口（独立 BrowserWindow，各有自己的 document）打开/关闭时，
		// 给 pill 增/删该窗口的事件绑定，选词悬浮窗才能在新窗口里工作
		this.registerEvent(
			this.app.workspace.on("window-open", (ww) => {
				this.pill?.attachWindow(ww.win.document);
			}),
		);
		this.registerEvent(
			this.app.workspace.on("window-close", (ww) => {
				this.pill?.detachWindow(ww.win.document);
			}),
		);
		// 懒绑定兜底（Lexis WorkspaceDocuments 同款）：active leaf 跟随焦点跨窗口，
		// 聚焦到未绑定窗口的叶子时补绑（attachWindow 幂等）。
		// 关键盲区：插件加载时 active leaf 可能已经落在 pop-out 里（重启恢复 / 插件重载时
		// 焦点在新窗口）——之后直接操作该窗口不触发 active-leaf-change，永不被绑定。
		// 故加载时主动绑一次「最近使用的叶子」所在窗口（Lexis start() 同款）；
		// 启动时布局尚未恢复（getMostRecentLeaf 为 null），onLayoutReady 再补一次。
		const bindRecentLeafDoc = () => {
			const doc = this.app.workspace.getMostRecentLeaf()?.view?.containerEl?.ownerDocument;
			if (doc) {
				this.pill?.attachWindow(doc);
			}
		};
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				const doc = leaf?.view?.containerEl?.ownerDocument;
				if (doc) {
					this.pill?.attachWindow(doc);
				}
			}),
		);
		bindRecentLeafDoc();
		this.app.workspace.onLayoutReady(bindRecentLeafDoc);
		this.applyLexisPillDisabled();
		this.applyMobileFixedPill();
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor, info) => {
				// 右键菜单在哪个窗口弹出，卡片/选区就读哪个窗口（编辑视图容器所属 document）
				setActiveDocument(
					info instanceof MarkdownView ? info.containerEl?.ownerDocument : null,
				);
				const sel = editor.getSelection().trim();
				if (!sel) {
					return;
				}
				menu.addItem((item) => {
					item
						.setTitle("AI 讲解此词")
						.setIcon("sparkles")
						.onClick(() => void this.explain(sel));
				});
				menu.addItem((item) => {
					item
						.setTitle("语法拆解此句")
						.setIcon("puzzle")
						.onClick(() => void this.grammar(sel));
				});
				menu.addItem((item) => {
					item
						.setTitle("翻译此段")
						.setIcon("languages")
						.onClick(() => void this.translate(sel));
				});
				menu.addItem((item) => {
					item
						.setTitle("查词典")
					.setIcon("book-open")
					.onClick(() => void this.lookup(sel));
			});
			menu.addItem((item) => {
				item
					.setTitle("朗读")
					.setIcon("volume-2")
					.onClick(() => void this.speakText(sel));
			});
		})
		);

		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (!(file instanceof TFile)) {
					return;
				}
				if (file.extension.toLowerCase() !== "epub") {
					return;
				}
				menu.addItem((item) => {
					item
						.setTitle("转换为 md")
						.setIcon("document")
						.onClick(() => void this.converterService?.convert(file));
				});
			})
		);

		this.addCommand({
			id: "explain-selection",
			name: "AI 讲解选中文字",
			callback: () => void this.withSelectionText((text) => void this.explain(text)),
		});

		this.addCommand({
			id: "translate-selection",
			name: "翻译选中文字",
			callback: () => void this.withSelectionText((text) => void this.translate(text)),
		});

		this.addCommand({
			id: "grammar-selection",
			name: "语法拆解选中文字",
			callback: () => void this.withSelectionText((text) => void this.grammar(text)),
		});

		this.addCommand({
			id: "lookup-selection",
			name: "查词典选中文字",
			callback: () => void this.withSelectionText((text) => void this.lookup(text)),
		});

		this.addCommand({
			id: "speak-selection",
			name: "朗读选中文字",
			callback: () => void this.withSelectionText((text) => this.speakText(text)),
		});

		this.addCommand({
			id: "stop-speak",
			name: "停止朗读",
			callback: () => {
				this.stopSpeak();
			},
		});

		this.addCommand({
			id: "open-log-panel",
			name: "打开日志面板",
			callback: () => {
				void this.openLogView();
			},
		});
	}

	onunload(): void {
		this.pill?.detach();
		this.pill = null;
		this.translateService?.onUnload();
		this.translateService = null;
		this.grammarService = null;
		this.lookupService?.onUnload();
		this.lookupService = null;
		this.converterService = null;
		this.dictionaryManager = null;
		stopSpeak();
		// 关闭 TTS 缓存 IndexedDB 连接，避免重载后升级被旧连接阻塞（Obsidian 热重载常见卡死点）
		void closeTTSCache();
	}

	async loadSettings(): Promise<void> {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			await this.loadData()
		) as NihongAIExplainSettings;
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	/**
	 * 注册 epub 视图与扩展名。
	 * 若 .epub 已被其他插件抢先注册，registerExtensions 会静默覆盖/被覆盖而不抛错；
	 * 仍用 try/catch 兜底任何意外，失败时仅提示用户，不影响插件其余功能。
	 */
	private registerEpubView(): void {
		try {
			this.registerView(
				EPUB_VIEW_TYPE,
				(leaf) =>
					new EpubView(leaf, {
						onConvert: (file) =>
							void this.converterService?.convert(file),
					}),
			);
			this.registerExtensions(["epub"], EPUB_VIEW_TYPE);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			new Notice(
				`epub 视图注册失败，epub 转换功能不可用（不影响其他功能）: ${msg}`,
				10000,
			);
			logError("main", `epub 视图注册失败: ${errMsg(e)}`);
		}
	}

	/**
	 * 注册日志页签视图 + ribbon 图标。	 * ribbon 图标点击在右栏打开日志页签；命令「打开日志面板」同样打开。
	 */
	private registerLogView(): void {
		this.registerView(LOG_VIEW_TYPE, (leaf) => new LogPanelView(leaf, this));
		this.addRibbonIcon("scroll-text", "Nihong AI 日志", () => {
			void this.openLogView();
		});
	}

	/** 在右栏打开日志页签（已打开则聚焦） */
	private async openLogView(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(LOG_VIEW_TYPE);
		if (existing.length > 0) {
			await this.app.workspace.revealLeaf(existing[0]);
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false);
		await leaf?.setViewState({ type: LOG_VIEW_TYPE });
		if (leaf) {
			await this.app.workspace.revealLeaf(leaf);
		}
	}


	/** 按 id 查找大模型分组；找不到或配置不全则抛错 */
	private getModelGroup(id: string, label: string): ModelGroup {
		const groups = this.settings.modelGroups ?? [];
		const g = groups.find((x) => x.id === id);
		if (!g) {
			throw new Error(`未配置${label}的大模型分组，请在设置中选择`);
		}
		if (!g.apiUrl || !g.modelId) {
			throw new Error(
				`${label}分组「${g.name || g.id}」未配置 API 地址或模型 id`,
			);
		}
		return g;
	}

	/** AI 讲解用的大模型分组 */
	private getExplainModelGroup(): ModelGroup {
		return this.getModelGroup(this.settings.explainModelGroupId, "AI 讲解");
	}

	/** 翻译用的大模型分组 */
	private getTranslateModelGroup(): ModelGroup {
		return this.getModelGroup(this.settings.translateModelGroupId, "翻译");
	}

	/** 语法拆解用的大模型分组 */
	private getGrammarModelGroup(): ModelGroup {
		return this.getModelGroup(this.settings.grammarModelGroupId, "语法拆解");
	}

	/**
	 * 读取活动窗口的选区文本并执行动作（快捷键命令用）。
	 * 选区从活动窗口读——pop-out 新窗口里的选区不在主 window 里，
	 * 裸 window.getSelection() 在新窗口里恒为空（会误报"请先选中一段文字"）。
	 * 无有效选区时提示并跳过。
	 */
	private withSelectionText(action: (text: string) => void): void {
		const sel = getActiveWindow().getSelection();
		const text = sel ? selectionToCleanText(sel).trim() : "";
		if (!text) {
			new Notice("请先选中一段文字");
			return;
		}
		action(text);
	}

	/** 朗读选区文本 */
	speakText(text: string): void {
		const clean = cleanSelectionText(text);
		if (!clean) {
			new Notice("选区为空");
			return;
		}
		if (!this.tryStartTask("tts", clean)) {
			new Notice(`「${clean}」正在朗读中`);
			return;
		}
		void speakText(clean).finally(() => this.finishTask("tts", clean));
	}

	/** 停止朗读 */
	stopSpeak(): void {
		stopSpeak();
	}

	/** 应用「禁用 Lexis 悬浮窗」开关到当前 pill */
	applyLexisPillDisabled(): void {
		this.pill?.setDisabledLexis(this.settings.disableLexisPill);
	}

	/** 应用「移动端悬浮窗固定底部」开关 + 距底端距离到当前 pill（仅移动端生效） */
	applyMobileFixedPill(): void {
		this.pill?.setMobileFixed(this.settings.mobileFixedPill, this.settings.mobileFixedPillBottom);
	}

	/** 进行中任务集合：key = `${actionId}::${text}`，防止同 action+同 text 重复触发 */
	private inFlightTasks = new Set<string>();

	/** 构造任务键 */
	private taskKey(actionId: string, text: string): string {
		return `${actionId}::${text.trim()}`;
	}

	/** 尝试占用任务槽；同 actionId+同 text 已在跑时返回 false */
	tryStartTask(actionId: string, text: string): boolean {
		const key = this.taskKey(actionId, text);
		if (this.inFlightTasks.has(key)) {
			return false;
		}
		this.inFlightTasks.add(key);
		return true;
	}

	/** 释放任务槽（任务结束调用） */
	finishTask(actionId: string, text: string): void {
		this.inFlightTasks.delete(this.taskKey(actionId, text));
	}

	/** 构造 pill actions（默认包含「朗读」按钮） */
	private buildPillActions(): PillAction[] {
		return [
			{
				id: "explain",
				label: "AI 讲解",
				icon: "sparkles",
				handler: (text) => this.explain(text),
			},
			{
				id: "grammar",
				label: "语法拆解",
				icon: "puzzle",
				handler: (text) => this.grammar(text),
			},
			{
				id: "translate",
				label: "翻译",
				icon: "languages",
				handler: (text) => this.translate(text),
			},
			{
				id: "lookup",
				label: "查词典",
				icon: "book-open",
				handler: (text) => this.lookup(text),
			},
			{
				id: "tts",
				label: "朗读",
				icon: "volume-2",
				handler: (text) => this.speakText(text),
			},
		];
	}


	async explain(word: string): Promise<void> {
		if (!this.explainService) {
			return;
		}
		return this.explainService.explain(cleanSelectionText(word));
	}

	async grammar(text: string): Promise<void> {
		if (!this.grammarService) {
			return;
		}
		return this.grammarService.explain(cleanSelectionText(text));
	}

	async translate(text: string): Promise<void> {
		if (!this.translateService) {
			return;
		}
		return this.translateService.translate(cleanSelectionText(text));
	}

	async lookup(text: string): Promise<void> {
		if (!this.lookupService) {
			return;
		}
		return this.lookupService.lookup(text);
	}
}
