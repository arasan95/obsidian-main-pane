import { Plugin } from "obsidian";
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
			callback: () => this.controller.setCurrentAsMain(),
		});

		this.addCommand({
			id: "main-pane:clear",
			name: "Clear Main Pane",
			callback: () => this.controller.clearMain(),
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

		this.addSettingTab(new MainPaneSettingTab(this.app, this, this.controller));
	}

	onunload(): void {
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
