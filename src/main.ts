import { Notice, Plugin, Platform, WorkspaceLeaf } from "obsidian";
import { RightSplitController } from "./right-split";
import { RelatedFollower } from "./related-follow";
import { MainPaneController } from "./controller";
import {
	DEFAULT_SETTINGS,
	MainPaneSettings,
	migrateSettings,
} from "./settings";
import { MainPaneSettingTab } from "./settings-tab";

export default class MainPanePlugin extends Plugin {
	settings: MainPaneSettings = DEFAULT_SETTINGS;
	controller: MainPaneController;
	private rightSplit: RightSplitController | null = null;
	private relatedFollow: RelatedFollower | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();

		this.controller = new MainPaneController(
			this,
			this.app,
			() => this.settings,
			() => this.saveSettings(),
		);
		this.addChild(this.controller);
		this.controller.load();

		this.addCommand({
			id: "main-pane:set-current",
			name: "Set Current Pane as Main Pane",
			callback: () => { this.controller.setCurrentAsMain(); this.refreshRelatedViews(); },
		});

		this.addCommand({
			id: "main-pane:clear",
			name: "Clear Main Pane",
			callback: () => { this.controller.clearMain(); this.refreshRelatedViews(); },
		});

		this.addCommand({
			id: "main-pane:open-in-main",
			name: "Open Current File in Main Pane",
			callback: () => this.controller.reopenActiveFileInMainPane(),
		});

		this.addCommand({
			id: "main-pane:toggle-redirect",
			name: "Toggle Redirect to Main Pane",
			callback: () => this.controller.toggleRedirect(),
		});

		const workspace = this.app.workspace;
		const pluginManager = (this.app as unknown as { plugins?: { getPlugin?: (id: string) => unknown } }).plugins;
		this.relatedFollow = new RelatedFollower({
			leaves: () => {
				const result: WorkspaceLeaf[] = [];
				workspace.iterateAllLeaves(leaf => result.push(leaf));
				return result;
			},
			active: () => workspace.activeLeaf,
			isMain: leaf => this.controller.isMainPaneLeaf(leaf),
			isSidebar: leaf => {
				const ws = workspace as unknown as { isInSidebar?: (leaf: WorkspaceLeaf) => boolean };
				if (typeof ws.isInSidebar === "function") return ws.isInSidebar(leaf);
				const el = (leaf as WorkspaceLeaf & { containerEl?: HTMLElement }).containerEl;
				return !!el?.closest(".mod-left-split, .mod-right-split");
			},
			basePath: () => this.settings.relatedBasePath,
			baseExists: path => this.app.vault.getAbstractFileByPath(path) !== null,
			legacyActive: () => !!pluginManager?.getPlugin?.("related-base-follow-main"),
		});
		this.registerEvent(workspace.on("active-leaf-change", () => this.refreshRelatedViews()));
		this.registerEvent(workspace.on("file-open", () => this.refreshRelatedViews()));
		this.registerEvent(workspace.on("layout-change", () => this.refreshRelatedViews()));
		workspace.onLayoutReady(() => this.refreshRelatedViews());
		this.relatedFollow.setEnabled(this.settings.followRelatedViews);

		// Desktop only; mobile file routing remains unchanged.
		if (Platform.isDesktop) {
			const workspace = this.app.workspace;
			const leafEl = (leaf: WorkspaceLeaf | null | undefined) =>
				(leaf as (WorkspaceLeaf & { containerEl?: HTMLElement }) | null)?.containerEl ?? null;
			this.rightSplit = new RightSplitController({
				getRoot: () => {
					const root = (workspace.rootSplit as unknown as { containerEl?: HTMLElement } | undefined)?.containerEl;
					return root ?? workspace.containerEl.querySelector<HTMLElement>(".workspace-split.mod-root");
				},
				focusLeftIfNeeded: (left, right) => {
					const current = leafEl(workspace.activeLeaf);
					if (!current || !right.some(el => el.contains(current))) return;
					let candidate: WorkspaceLeaf | null = null;
					workspace.iterateAllLeaves(leaf => {
						const el = leafEl(leaf);
						if (el && left.contains(el) && el.getClientRects().length > 0 && !candidate) candidate = leaf;
					});
					if (candidate) workspace.setActiveLeaf(candidate, { focus: true });
				},
				onUnavailable: () => new Notice("左右分割されたメイン画面で使用できます。"),
			});
			this.rightSplit.setButtonVisible(this.settings.showRightSplitButton);
			this.registerEvent(workspace.on("layout-change", () => this.rightSplit?.refresh()));
			this.registerEvent(workspace.on("active-leaf-change", leaf => this.rightSplit?.revealIfHidden(leafEl(leaf))));
			workspace.onLayoutReady(() => this.rightSplit?.refresh());
			this.addCommand({
				id: "main-pane:toggle-right-split",
				name: "Toggle Right Split (右側の表示切替)",
				callback: () => this.rightSplit?.toggle(),
			});
		}

		this.addSettingTab(new MainPaneSettingTab(this.app, this, this.controller));
	}

	refreshRelatedViews(): void { this.relatedFollow?.refresh(); }

	applyFollowSettings(): void { this.relatedFollow?.setEnabled(this.settings.followRelatedViews); }

	applyRightSplitButton(): void { this.rightSplit?.setButtonVisible(this.settings.showRightSplitButton); }

	onunload(): void {
		this.relatedFollow?.dispose();
		this.relatedFollow = null;
		this.rightSplit?.dispose();
		this.rightSplit = null;
		// Children (the controller) are unloaded automatically by Obsidian.
	}

	async loadSettings(): Promise<void> {
		const raw = await this.loadData();
		const { settings, changed } = migrateSettings(raw);
		this.settings = Object.assign({}, DEFAULT_SETTINGS, settings);
		if (changed) {
			await this.saveSettings();
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}
}
