import { App, PluginSettingTab, Setting } from "obsidian";
import type MainPanePlugin from "./main";
import { MainPaneController } from "./controller";

export class MainPaneSettingTab extends PluginSettingTab {
	private plugin: MainPanePlugin;
	private controller: MainPaneController;

	constructor(app: App, plugin: MainPanePlugin, controller: MainPaneController) {
		super(app, plugin);
		this.plugin = plugin;
		this.controller = controller;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl).setName("Main Pane").setHeading();

		new Setting(containerEl)
			.setName("Current Main Pane")
			.setDesc(
				"Main Pane is bound to the PANE (the tab strip), not to any note. Switching, moving, or deleting notes inside it does not move the designation; when the last note tab is closed, the pane stays alive with an empty tab. Currently: " +
					this.controller.getMainPaneDescription(),
			)
			.addButton((btn) =>
				btn
					.setButtonText("Set Active Pane as Main Pane")
					.setCta()
					.onClick(() => {
						this.controller.setCurrentAsMain();
						this.display();
					}),
			)
			.addButton((btn) =>
				btn.setButtonText("Clear Main Pane").onClick(() => {
					this.controller.clearMain();
					this.display();
				}),
			);

		new Setting(containerEl).setName("Open behavior").setHeading();

		new Setting(containerEl)
			.setName("Redirect opens to Main Pane")
			.setDesc(
				"Open internal links and files from the File Explorer, Search, Backlinks, Graph, Quick Switcher, Command Palette, and other plugins in the Main Pane. Obsidian does not expose which surface triggered an open, so all of these share this single switch. Toggle quickly from the status bar (click ◉) or the command \"Toggle Redirect to Main Pane\". Split and pop-out opens (Alt / Cmd+Shift+Alt click) stay native.",
			)
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.redirectOpensInMainPane)
					.onChange(async (value) => {
						this.plugin.settings.redirectOpensInMainPane = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Open newly created files in Main Pane")
			.setDesc(
				"Open notes created by the \"New note\" command, Templater, QuickAdd, Dataview, Tasks, and similar plugins in the Main Pane.",
			)
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.openNewlyCreatedFilesInMainPane)
					.onChange(async (value) => {
						this.plugin.settings.openNewlyCreatedFilesInMainPane = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl).setName("Indicator").setHeading();

		new Setting(containerEl)
			.setName("Show pane outline")
			.setDesc("Draw a colored outline around the Main Pane so you can see where opens will go.")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.showPaneOutline)
					.onChange(async (value) => {
						this.plugin.settings.showPaneOutline = value;
						await this.plugin.saveSettings();
						this.controller.renderIndicator();
					}),
			);

		new Setting(containerEl)
			.setName("Show pane badge")
			.setDesc("Show the small “◉ Main Pane” badge inside the pane.")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.showPaneBadge)
					.onChange(async (value) => {
						this.plugin.settings.showPaneBadge = value;
						await this.plugin.saveSettings();
						this.controller.renderIndicator();
					}),
			);

		new Setting(containerEl)
			.setName("Show status bar icon")
			.setDesc("Show the ◉ icon in the status bar. Clicking it still toggles redirect mode.")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.showStatusBarIcon)
					.onChange(async (value) => {
						this.plugin.settings.showStatusBarIcon = value;
						await this.plugin.saveSettings();
						this.controller.renderIndicator();
					}),
			);

		new Setting(containerEl).setName("When the Main Pane closes").setHeading();

		new Setting(containerEl)
			.setName("Automatically select a new Main Pane")
			.setDesc(
				"Clear the Main Pane silently, or automatically promote the most recently used pane when the current Main Pane is closed.",
			)
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.autoSelectNewMainPane)
					.onChange(async (value) => {
						this.plugin.settings.autoSelectNewMainPane = value;
						await this.plugin.saveSettings();
					}),
			);
	}
}
