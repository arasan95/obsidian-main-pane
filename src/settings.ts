export interface MainPaneSettings {
	/**
	 * Redirect file opens (links, File Explorer, Search, Backlinks, Graph,
	 * Quick Switcher, Command Palette, and other plugins' opens) to the main
	 * pane. Obsidian does not expose which surface triggered an open, so all
	 * of these share this single switch.
	 */
	redirectOpensInMainPane: boolean;
	/** Redirect newly created notes to the main pane. */
	openNewlyCreatedFilesInMainPane: boolean;

	/** Show a colored outline around the main pane. */
	showPaneOutline: boolean;
	/** Show the "◉ Main Pane" badge inside the pane. */
	showPaneBadge: boolean;
	/** Show the ◉ icon in the status bar (also toggles redirect mode). */
	showStatusBarIcon: boolean;
	/** When the main pane is closed, automatically promote the most recent leaf. */
	autoSelectNewMainPane: boolean;
	/** Follow the designated main pane in Related.base and non-sidebar outlines. */
	followRelatedViews: boolean;
	/** Optional vault-relative canonical Related.base path. */
	relatedBasePath: string;
	/** Show the right split click/drag handle. */
	showRightSplitButton: boolean;

	/** Persisted identifier of the current main leaf (restored on reload when possible). */
	mainLeafId: string | null;
	/**
	 * Persisted identifier of the main PANE's tab strip (`WorkspaceTabs`).
	 * More stable than the leaf id across reloads when the layout is
	 * unchanged, so the main-pane designation survives restarts.
	 */
	mainPaneStripId: string | null;
	/**
	 * Persisted identifiers of the tabs in the main PANE (tab strip). The
	 * designation is bound to the PANE, not the note: closing the main note
	 * must not clear it as long as any other tab of the same pane survives.
	 */
	mainPaneLeafIds: string[];
}

export const DEFAULT_SETTINGS: MainPaneSettings = {
	redirectOpensInMainPane: true,
	openNewlyCreatedFilesInMainPane: true,
	showPaneOutline: true,
	showPaneBadge: true,
	showStatusBarIcon: true,
	autoSelectNewMainPane: false,
	followRelatedViews: true,
	relatedBasePath: "",
	showRightSplitButton: true,
	mainLeafId: null,
	mainPaneStripId: null,
	mainPaneLeafIds: [],
};

/**
 * Pre-1.1 setting keys: six per-surface link toggles that all behaved
 * identically (Obsidian does not expose the trigger surface).
 */
const LEGACY_LINK_TOGGLES = [
	"openInternalLinksInMainPane",
	"openFilesFromFileExplorerInMainPane",
	"openFilesFromSearchInMainPane",
	"openFilesFromBacklinksInMainPane",
	"openFilesFromGraphInMainPane",
	"openFilesFromQuickSwitcherInMainPane",
] as const;

/**
 * Map pre-1.1 settings onto the single redirect toggle and drop the legacy
 * keys. Returns `changed: false` when no migration is needed.
 */
export function migrateSettings(
	data: unknown,
): { settings: Record<string, unknown>; changed: boolean } {
	if (!data || typeof data !== "object") {
		return { settings: {}, changed: false };
	}
	const raw = data as Record<string, unknown>;
	const hasLegacy = LEGACY_LINK_TOGGLES.some((key) => key in raw);
	let changed = false;
	const settings: Record<string, unknown> = { ...raw };
	// Legacy indicator toggle → three finer-grained toggles.
	if ("showIndicator" in settings && !("showPaneOutline" in settings)) {
		const show = settings.showIndicator === true;
		settings.showPaneOutline = show;
		settings.showPaneBadge = show;
		settings.showStatusBarIcon = show;
		delete settings.showIndicator;
		changed = true;
	}
	if (!hasLegacy) {
		return { settings, changed };
	}
	const anyLegacyOn = LEGACY_LINK_TOGGLES.some((key) => raw[key] === true);
	const existing =
		typeof settings.redirectOpensInMainPane === "boolean"
			? settings.redirectOpensInMainPane
			: anyLegacyOn;
	settings.redirectOpensInMainPane = existing || anyLegacyOn;
	for (const key of LEGACY_LINK_TOGGLES) {
		delete settings[key];
	}
	return { settings, changed: true };
}
