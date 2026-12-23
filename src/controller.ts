import {
	App,
	Component,
	Notice,
	OpenViewState,
	PaneType,
	SplitDirection,
	TAbstractFile,
	TFile,
	Workspace,
	WorkspaceLeaf,
} from "obsidian";
import { MainPaneSettings } from "./settings";
import type MainPanePlugin from "./main";

const NEW_FILE_WINDOW_MS = 10_000;

/** How long a split/pop-out request keeps its "native open" tag. */
const NATIVE_OPEN_TAG_MS = 2_000;

/** `containerEl` exists at runtime but is not in the typings. */
type LeafWithEl = WorkspaceLeaf & { containerEl: HTMLElement };

type OpenFileFn = (
	file: TFile,
	openState?: OpenViewState,
) => Promise<void>;

type OpenLinkTextFn = (
	this: Workspace,
	linktext: string,
	sourcePath: string,
	newLeaf?: PaneType | boolean,
	openState?: OpenViewState,
) => Promise<void>;

type GetLeafFn = (
	newLeaf?: PaneType | boolean,
	direction?: SplitDirection,
) => WorkspaceLeaf;

type GetMostRecentLeafFn = (
	this: Workspace,
	container?: unknown,
) => WorkspaceLeaf | null;

type DetachFn = (this: WorkspaceLeaf) => void;

type HandleDropFn = (this: WorkspaceLeaf, ...args: unknown[]) => unknown;

/**
 * Tracks the "main pane" (one tab strip) and routes file opens into it.
 *
 * Obsidian 1.13+ funnels every file-open surface (links, File Explorer,
 * Search, Backlinks, Graph, Quick Switcher, new notes, other plugins)
 * through `WorkspaceLeaf.openFile`. That method is wrapped: when Obsidian
 * is about to navigate a leaf OUTSIDE the main pane, the file is instead
 * opened in a NEW tab of the main pane, preserving `state`/`eState`. New
 * tabs are placed in the main pane by temporarily marking the main leaf as
 * the most recent one before `Workspace.getLeaf("tab")` runs. Explicit
 * split / pop-out opens (`getLeaf("split"|"window")`) are tagged and stay
 * native. No internal Obsidian state is rewritten.
 */
export class MainPaneController extends Component {
	private mainLeaf: WorkspaceLeaf | null = null;
	private recentCreations = new Set<string>();
	private recentCreationTimers = new Map<string, number>();

	/** Leaves created for split/pop-out requests; their next open is native. */
	private nativeOpenLeaves = new WeakMap<WorkspaceLeaf, number>();
	/** Leaves that received a drag-and-drop; their next open stays native. */
	private dropTargetLeaves = new WeakMap<WorkspaceLeaf, number>();
	/** Tab strips (`.workspace-tabs`) that received a drag-and-drop. */
	private dropTargetPanes = new WeakMap<HTMLElement, number>();
	/** Timestamp of the most recent document-level drop event. */
	private lastDropAt = 0;
	private dropHandler: ((e: DragEvent) => void) | null = null;
	/**
	 * Empty leaves Obsidian created for a plain (non-Cmd) open while a
	 * sidebar view (Backlinks, Search, Graph, …) was active. They are
	 * detached again after the open has been routed to the main pane.
	 */
	private transientLeaves = new WeakSet<WorkspaceLeaf>();

	private originalOpenFile: OpenFileFn | null = null;
	private originalOpenLinkText: OpenLinkTextFn | null = null;
	private originalGetLeaf: GetLeafFn | null = null;
	private originalGetMostRecentLeaf: GetMostRecentLeafFn | null = null;
	private originalDetach: DetachFn | null = null;
	private originalHandleDrop: HandleDropFn | null = null;

	/** Nesting depth for operations that should prefer the main pane. */
	private redirectingOpenDepth = 0;

	constructor(
		private plugin: MainPanePlugin,
		private app: App,
		private getSettings: () => MainPaneSettings,
		private persist: () => Promise<void>,
	) {
		super();
	}

	onload(): void {
		this.restoreMainLeaf();

		this.registerEvent(
			this.app.workspace.on("layout-change", () => {
				this.revalidateMainLeaf();
				this.renderIndicator();
			}),
		);

		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => {
				this.revalidateMainLeaf();
			}),
		);

		this.registerEvent(
			this.app.workspace.on("file-open", () => {
				this.renderIndicator();
			}),
		);

		this.registerEvent(
			this.app.vault.on("create", (file: TAbstractFile) => {
				if (file instanceof TFile) {
					this.markRecentCreation(file.path);
				}
			}),
		);

		this.installHooks();
		this.installDomDropDetection();
		this.renderIndicator();
	}

	onunload(): void {
		this.removeIndicator();
		this.restoreHooks();
	}

	// ------------------------------------------------------------------
	// Drag & drop
	// ------------------------------------------------------------------

	/**
	 * Observe drag-and-drop at the document level (capture phase). Obsidian
	 * opens dropped files through the drop target's `openFile`/`openLinkText`
	 * (a leaf's `handleDrop`, or a tab strip's `handleDrop` which creates a
	 * new leaf then calls `openLinkText`). Recording the drop target here
	 * lets the open hook keep the open in that pane instead of redirecting
	 * it to the main pane.
	 */
	private installDomDropDetection(): void {
		this.dropHandler = (e: DragEvent) => {
			this.onDropCapture(e);
		};
		document.addEventListener("drop", this.dropHandler, true);
		this.register(() => {
			if (this.dropHandler) {
				document.removeEventListener(
					"drop",
					this.dropHandler as EventListener,
					true,
				);
				this.dropHandler = null;
			}
		});
	}

	private onDropCapture(e: DragEvent): void {
		try {
			this.lastDropAt = Date.now();
			const target = e.target as HTMLElement | null;
			if (!target?.closest) {
				return;
			}
			// Dropped directly onto a leaf.
			const leafEl = target.closest(".workspace-leaf") as HTMLElement | null;
			if (leafEl) {
				const leaf = this.findLeafByEl(leafEl);
				if (leaf) {
					this.dropTargetLeaves.set(leaf, Date.now());
				}
			}
			// Dropped onto a tab strip (a new leaf may be created there).
			const tabsEl = target.closest(".workspace-tabs") as HTMLElement | null;
			if (tabsEl) {
				this.dropTargetPanes.set(tabsEl, Date.now());
				this.app.workspace.iterateAllLeaves((leaf) => {
					try {
						const container = this.getLeafContainer(leaf);
						if (container && tabsEl.contains(container)) {
							this.dropTargetLeaves.set(leaf, Date.now());
						}
					} catch {
						/* ignore */
					}
				});
			}
		} catch (e) {
			console.warn("[main-pane] drop detection failed", e);
		}
	}

	private findLeafByEl(el: HTMLElement): WorkspaceLeaf | null {
		let found: WorkspaceLeaf | null = null;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (found) {
				return;
			}
			try {
				if (this.getLeafContainer(leaf) === el) {
					found = leaf;
				}
			} catch {
				/* ignore */
			}
		});
		return found;
	}

	/**
	 * True when `leaf` is the target of a recent drag-and-drop (or was
	 * created by one), so its open must stay where the user dropped it.
	 */
	private isDropOpen(leaf: WorkspaceLeaf): boolean {
		if (this.consumeDropTargetTag(leaf)) {
			return true;
		}
		// A drop just happened: the following open is the drop's own open.
		if (Date.now() - this.lastDropAt < NATIVE_OPEN_TAG_MS) {
			return true;
		}
		// A new leaf created inside a tab strip that received the drop.
		try {
			const parent = leaf.parent as unknown as { containerEl?: HTMLElement } | null;
			if (parent?.containerEl) {
				const at = this.dropTargetPanes.get(parent.containerEl);
				if (at !== undefined && Date.now() - at < NATIVE_OPEN_TAG_MS) {
					return true;
				}
			}
		} catch {
			/* ignore */
		}
		return false;
	}

	// ------------------------------------------------------------------
	// Hooks
	// ------------------------------------------------------------------

	private installHooks(): void {
		const self = this;
		const leafProto = WorkspaceLeaf.prototype as unknown as Record<string, unknown>;
		const wsProto = Workspace.prototype as unknown as Record<string, unknown>;

		const rawOpenFile = leafProto.openFile;
		if (typeof rawOpenFile === "function") {
			const original = rawOpenFile as OpenFileFn;
			this.originalOpenFile = original;
			leafProto.openFile = function (
				this: WorkspaceLeaf,
				file: TFile,
				openState?: OpenViewState,
			): Promise<void> {
				return self.handleOpenFile(this, file, openState, original);
			};
		}

		const rawOpenLinkText = wsProto.openLinkText;
		if (typeof rawOpenLinkText === "function") {
			const original = rawOpenLinkText as OpenLinkTextFn;
			this.originalOpenLinkText = original;
			wsProto.openLinkText = function (
				this: Workspace,
				linktext: string,
				sourcePath: string,
				newLeaf?: PaneType | boolean,
				openState?: OpenViewState,
			): Promise<void> {
				return self.handleOpenLinkText(
					this,
					linktext,
					sourcePath,
					newLeaf,
					openState,
					original,
				);
			};
		}

		const rawGetLeaf = wsProto.getLeaf;
		if (typeof rawGetLeaf === "function") {
			const original = rawGetLeaf as GetLeafFn;
			this.originalGetLeaf = original;
			wsProto.getLeaf = function (
				this: Workspace,
				newLeaf?: PaneType | boolean,
				direction?: SplitDirection,
			): WorkspaceLeaf {
				return self.handleGetLeaf(this, newLeaf, direction, original);
			};
		}

		const rawGetMostRecentLeaf = wsProto.getMostRecentLeaf;
		if (typeof rawGetMostRecentLeaf === "function") {
			const original = rawGetMostRecentLeaf as GetMostRecentLeafFn;
			this.originalGetMostRecentLeaf = original;
			wsProto.getMostRecentLeaf = function (
				this: Workspace,
				container?: unknown,
			): WorkspaceLeaf | null {
				return self.handleGetMostRecentLeaf(this, container, original);
			};
		}

		const rawDetach = leafProto.detach;
		if (typeof rawDetach === "function") {
			const original = rawDetach as DetachFn;
			this.originalDetach = original;
			leafProto.detach = function (this: WorkspaceLeaf): void {
				return self.handleDetach(this, original);
			};
		}

		const rawHandleDrop = leafProto.handleDrop;
		if (typeof rawHandleDrop === "function") {
			const original = rawHandleDrop as HandleDropFn;
			this.originalHandleDrop = original;
			leafProto.handleDrop = function (
				this: WorkspaceLeaf,
				...args: unknown[]
			): unknown {
				return self.handleDrop(this, args, original);
			};
		}
	}

	private restoreHooks(): void {
		const leafProto = WorkspaceLeaf.prototype as unknown as Record<string, unknown>;
		if (this.originalOpenFile) {
			leafProto.openFile = this.originalOpenFile;
		}
		const wsProto = Workspace.prototype as unknown as Record<string, unknown>;
		if (this.originalOpenLinkText) {
			wsProto.openLinkText = this.originalOpenLinkText;
		}
		if (this.originalGetLeaf) {
			wsProto.getLeaf = this.originalGetLeaf;
		}
		if (this.originalGetMostRecentLeaf) {
			wsProto.getMostRecentLeaf = this.originalGetMostRecentLeaf;
		}
		if (this.originalDetach) {
			leafProto.detach = this.originalDetach;
		}
		if (this.originalHandleDrop) {
			leafProto.handleDrop = this.originalHandleDrop;
		}
		this.originalOpenFile = null;
		this.originalOpenLinkText = null;
		this.originalGetLeaf = null;
		this.originalGetMostRecentLeaf = null;
		this.originalDetach = null;
		this.originalHandleDrop = null;
	}

	/**
	 * Record that a drag-and-drop targeted `leaf`. The open that follows
	 * (via `openFile` / `openLinkText`) must stay in the drop target rather
	 * than being redirected to the main pane.
	 */
	private handleDrop(
		leaf: WorkspaceLeaf,
		args: unknown[],
		original: HandleDropFn,
	): unknown {
		try {
			this.dropTargetLeaves.set(leaf, Date.now());
			return original.apply(leaf, args);
		} catch (e) {
			console.warn("[main-pane] handleDrop interception failed", e);
			return original.apply(leaf, args);
		}
	}

	private consumeDropTargetTag(leaf: WorkspaceLeaf): boolean {
		const taggedAt = this.dropTargetLeaves.get(leaf);
		if (taggedAt === undefined) {
			return false;
		}
		this.dropTargetLeaves.delete(leaf);
		return Date.now() - taggedAt < NATIVE_OPEN_TAG_MS;
	}

	/**
	 * Route `Workspace.getLeaf` so that new tabs are created inside the main
	 * pane instead of the currently active sub-pane. Open Tab Settings (and
	 * Obsidian itself) place "new tab" leaves next to the most recent active
	 * leaf, which is the sub-pane when a sidebar view is focused; creating
	 * the tab directly in the main pane avoids a stray tab appearing there.
	 * Explicit split / pop-out requests stay native and are tagged so their
	 * open is not redirected.
	 */
	private handleGetLeaf(
		ws: Workspace,
		newLeaf: PaneType | boolean | undefined,
		direction: SplitDirection | undefined,
		original: GetLeafFn,
	): WorkspaceLeaf {
		try {
			const main = this.getMainLeaf();
			const settings = this.getSettings();
			if (!main) {
				return original.call(ws, newLeaf, direction);
			}
			const mainLeaf = main;
			if (!settings.redirectOpensInMainPane) {
				// Redirect is OFF. Open Tab Settings (and Obsidian) create
				// new tabs next to the most recently active navigable leaf,
				// which can still be the main pane. When a sidebar view is
				// active, create the new tab in the sidebar's own tab strip
				// so opens stay where the user is working.
				const active = ws.activeLeaf;
				const canNavigate = !!(
					active &&
					(active as unknown as { canNavigate?: () => boolean }).canNavigate?.()
				);
				if (active && !this.isSamePane(active, mainLeaf) && !canNavigate) {
					// The active view is a sidebar (non-navigable): create the
					// new tab in the sidebar's own tab strip so the open
					// stays where the user is working.
					try {
						const wsCast = ws as unknown as {
							createLeafInTabGroup?: (group: unknown) => WorkspaceLeaf;
						};
						if (
							typeof wsCast.createLeafInTabGroup === "function" &&
							active.parent
						) {
							const created = wsCast.createLeafInTabGroup(active.parent);
							if (created) {
								return created;
							}
						}
					} catch (e) {
						console.warn("[main-pane] OFF-mode tab creation failed", e);
					}
				}
				return original.call(ws, newLeaf, direction);
			}
			const kind = this.normalizePaneType(newLeaf);
			if (kind === "split" || kind === "window") {
				const leaf = original.call(ws, newLeaf, direction);
				if (leaf) {
					this.nativeOpenLeaves.set(leaf, Date.now());
				}
				return leaf;
			}

			// Let Obsidian / Open Tab Settings pick the leaf, but first make
			// the main leaf the most recent one. Open Tab Settings chooses
			// the target tab group from getMostRecentLeaf(), so this makes it
			// create the new tab directly in the main pane instead of a
			// visible empty tab in the currently active sub-pane. The actual
			// routing still happens in handleOpenFile: if the picked leaf is
			// outside the main pane, the open is redirected there, and any
			// freshly created empty leaf is cleaned up as a fallback.
			const withTime = mainLeaf as unknown as { activeTime?: number };
			const previousActiveTime = withTime.activeTime;
			withTime.activeTime = Date.now() + 1000;
			this.redirectingOpenDepth++;
			try {
				const before = this.snapshotLeafIds(ws);
				const leaf = original.call(ws, newLeaf, direction);
				if (leaf && this.isStrayEmptyLeaf(before, leaf, mainLeaf)) {
					this.transientLeaves.add(leaf);
				}
				return leaf;
			} catch (e) {
				console.warn("[main-pane] getLeaf failed", e);
				return original.call(ws, newLeaf, direction);
			} finally {
				this.redirectingOpenDepth--;
				withTime.activeTime = previousActiveTime;
			}
		} catch (e) {
			console.warn("[main-pane] getLeaf interception failed", e);
		}
		return original.call(ws, newLeaf, direction);
	}

	/**
	 * While Main Pane is routing an open, make `getMostRecentLeaf()` return
	 * a leaf in the main pane. Open Tab Settings uses this method to decide
	 * which tab group receives a new tab, so this is more deterministic than
	 * relying on `activeTime` alone.
	 */
	private handleGetMostRecentLeaf(
		ws: Workspace,
		container: unknown,
		original: GetMostRecentLeafFn,
	): WorkspaceLeaf | null {
		if (this.redirectingOpenDepth > 0 && container === undefined) {
			const main = this.getMainLeaf();
			if (main && this.getSettings().redirectOpensInMainPane) {
				return main;
			}
		}
		return original.call(ws, container);
	}

	/**
	 * Bias the main leaf to be Obsidian's most recent leaf while the link
	 * open resolves. Open Tab Settings selects its target tab group from
	 * `getMostRecentLeaf()`, so this keeps the new tab out of the active
	 * sub-pane before `openFile` redirects the actual note to the main pane.
	 */
	private async handleOpenLinkText(
		ws: Workspace,
		linktext: string,
		sourcePath: string,
		newLeaf: PaneType | boolean | undefined,
		openState: OpenViewState | undefined,
		original: OpenLinkTextFn,
	): Promise<void> {
		const main = this.getMainLeaf();
		const settings = this.getSettings();
		if (!main || !settings.redirectOpensInMainPane) {
			return original.call(ws, linktext, sourcePath, newLeaf, openState);
		}
		const kind = this.normalizePaneType(newLeaf);
		if (kind === "split" || kind === "window") {
			return original.call(ws, linktext, sourcePath, newLeaf, openState);
		}

		const withTime = main as unknown as { activeTime?: number };
		const previousActiveTime = withTime.activeTime;
		withTime.activeTime = Date.now() + 1000;
		this.redirectingOpenDepth++;
		try {
			return await original.call(
				ws,
				linktext,
				sourcePath,
				newLeaf,
				openState,
			);
		} finally {
			this.redirectingOpenDepth--;
			withTime.activeTime = previousActiveTime;
		}
	}

	/**
	 * Normalize the pane argument. Obsidian uses `"tab" | "split" |
	 * "window" | true | false | undefined`; Open Tab Settings additionally
	 * passes strings like `"tab:{...}"` / `"false:{...}"`.
	 */
	private normalizePaneType(
		newLeaf: PaneType | boolean | undefined,
	): "tab" | "split" | "window" | "plain" {
		if (typeof newLeaf === "string") {
			const base = newLeaf.split(":")[0];
			if (base === "tab" || base === "split" || base === "window") {
				return base;
			}
			return "plain";
		}
		if (newLeaf === true) {
			return "tab";
		}
		return "plain";
	}

	private snapshotLeafIds(ws: Workspace): Set<string> {
		const ids = new Set<string>();
		ws.iterateAllLeaves((leaf) => ids.add(this.leafId(leaf)));
		return ids;
	}

	/** True for a brand-new empty leaf created outside the main pane. */
	private isStrayEmptyLeaf(
		before: Set<string>,
		leaf: WorkspaceLeaf,
		main: WorkspaceLeaf,
	): boolean {
		try {
			if (this.isSamePane(leaf, main)) {
				return false;
			}
			if (before.has(this.leafId(leaf))) {
				return false;
			}
			return leaf.getViewState().type === "empty";
		} catch {
			return false;
		}
	}

	/**
	 * Route `WorkspaceLeaf.openFile` calls: if Obsidian would navigate a leaf
	 * outside the main pane, open the file in a new tab of the main pane
	 * instead. Everything else (routing off, leaf already in the main pane,
	 * in-note anchor navigation, tagged split/pop-out opens) passes through.
	 */
	private async handleOpenFile(
		leaf: WorkspaceLeaf,
		file: TFile,
		openState: OpenViewState | undefined,
		original: OpenFileFn,
	): Promise<void> {
		try {
			if (!(file instanceof TFile)) {
				await original.call(leaf, file, openState);
				return;
			}
			const main = this.getMainLeaf();
			if (!main || !this.shouldRoute(file, this.getSettings())) {
				await original.call(leaf, file, openState);
				return;
			}
			if (this.consumeNativeOpenTag(leaf)) {
				await original.call(leaf, file, openState);
				return;
			}
			// A drag-and-drop explicitly targets a leaf or tab strip: open
			// there, even if that target is outside the main pane.
			if (this.isDropOpen(leaf)) {
				await original.call(leaf, file, openState);
				return;
			}
			if (this.isSamePane(leaf, main)) {
				// The target leaf is already inside the main pane. If the file
				// is already open in another main-pane tab, switch to that
				// tab instead of leaving the duplicate (the current leaf was
				// freshly created empty by getLeaf).
				const existing = this.findFileLeafInPane(file.path, main);
				if (existing && existing !== leaf) {
					this.activateLeaf(existing);
					this.ensureActiveLeaf(existing);
					if (this.isEmptyLeaf(leaf)) {
						this.detachTransientLater(leaf);
					}
					return;
				}
				// Obsidian only sets `active` when the leaf is the active
				// one; force it so the view actually switches.
				const forced = { ...(openState ?? {}), active: true };
				await original.call(leaf, file, forced);
				this.ensureActiveLeaf(leaf);
				return;
			}
			// `[[#heading]]` inside the note this leaf already shows stays put.
			if (this.isAnchorNavigation(leaf, file, openState)) {
				await original.call(leaf, file, openState);
				return;
			}

			const wasTransient = this.transientLeaves.delete(leaf);
			const opened = await this.openInMainPane(file, openState);
			if (opened) {
				if (wasTransient || this.isForeignEmptyLeaf(leaf, main)) {
					this.detachTransientLater(leaf);
				}
				// Obsidian may restore the active leaf after the original
				// open settles; make sure the view ends up on the main pane.
				this.ensureActiveLeaf(opened);
				return;
			}
			await original.call(leaf, file, openState);
		} catch (e) {
			console.warn("[main-pane] openFile redirect failed", e);
			await original.call(leaf, file, openState);
		}
	}

	private consumeNativeOpenTag(leaf: WorkspaceLeaf): boolean {
		const taggedAt = this.nativeOpenLeaves.get(leaf);
		if (taggedAt === undefined) {
			return false;
		}
		this.nativeOpenLeaves.delete(leaf);
		return Date.now() - taggedAt < NATIVE_OPEN_TAG_MS;
	}

	/**
	 * True when `leaf` is an empty tab outside the main pane. Such a leaf is
	 * almost always Obsidian/Open Tab Settings preparing a tab for an open
	 * that we redirected; it should not survive the open.
	 */
	private isForeignEmptyLeaf(leaf: WorkspaceLeaf, main: WorkspaceLeaf): boolean {
		try {
			return !this.isSamePane(leaf, main) && leaf.getViewState().type === "empty";
		} catch {
			return false;
		}
	}

	/**
	 * Detach a stray empty tab after Obsidian's own async open work settles,
	 * so plugins that patch `openFile` cannot race the cleanup.
	 */
	private detachTransientLater(leaf: WorkspaceLeaf): void {
		window.setTimeout(() => {
			try {
				if (this.isEmptyLeaf(leaf) && this.workspaceHasLeaf(leaf)) {
					leaf.detach();
				}
			} catch {
				/* ignore */
			}
		}, 150);
	}

	/** Open `file` in a NEW tab of the main pane; returns the leaf used. */
	private async openInMainPane(
		file: TFile,
		openState?: OpenViewState,
	): Promise<WorkspaceLeaf | null> {
		const main = this.getMainLeaf();
		if (!main) {
			return null;
		}
		// If the file is already open in a tab of the main pane, switch to
		// that tab instead of piling up duplicates.
		const existing = this.findFileLeafInPane(file.path, main);
		if (existing) {
			this.activateLeaf(existing);
			this.ensureActiveLeaf(existing);
			return existing;
		}
		const newLeaf = this.createTabInMainPane(main);
		if (newLeaf) {
			try {
				await this.openFileDirect(newLeaf, file, openState);
				this.activateLeaf(newLeaf);
				return newLeaf;
			} catch (e) {
				console.warn("[main-pane] open in main pane failed", e);
				return null;
			}
		}
		// Last resort: navigate the main leaf itself so the open still lands
		// in the main pane.
		try {
			await this.openFileDirect(main, file, openState);
			this.activateLeaf(main);
			return main;
		} catch (e) {
			console.warn("[main-pane] main-leaf fallback failed", e);
			return null;
		}
	}

	/** True when the leaf's current view state points at `path`. */
	private showsFile(leaf: WorkspaceLeaf, path: string): boolean {
		try {
			const f = (leaf.getViewState().state as { file?: unknown } | null)?.file;
			return typeof f === "string" && f === path;
		} catch {
			return false;
		}
	}

	/** First leaf inside `pane` (tab strip) that currently shows `path`. */
	private findFileLeafInPane(
		path: string,
		pane: WorkspaceLeaf,
	): WorkspaceLeaf | null {
		let found: WorkspaceLeaf | null = null;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (found) {
				return;
			}
			try {
				if (this.showsFile(leaf, path) && this.isSamePane(leaf, pane)) {
					found = leaf;
				}
			} catch {
				/* ignore */
			}
		});
		return found;
	}

	/** Bring the view to the given leaf so the opened file is visible. */
	private activateLeaf(leaf: WorkspaceLeaf): void {
		try {
			this.app.workspace.setActiveLeaf(leaf, { focus: true });
		} catch (e) {
			console.warn("[main-pane] activate leaf failed", e);
		}
	}

	/** Re-activate `leaf` a few times after the open settles. */
	private ensureActiveLeaf(leaf: WorkspaceLeaf): void {
		const tryActivate = (): void => {
			try {
				if (this.workspaceHasLeaf(leaf)) {
					this.app.workspace.setActiveLeaf(leaf, { focus: true });
				}
			} catch {
				/* ignore */
			}
		};
		tryActivate();
		window.setTimeout(tryActivate, 80);
		window.setTimeout(tryActivate, 250);
	}

	/**
	 * Open a file in a leaf directly via `setViewState`, bypassing other
	 * plugins' `openFile` patches (e.g. Open Tab Settings' deduplicate /
	 * preview-tab logic) so the file reliably lands in the main pane.
	 */
	private async openFileDirect(
		leaf: WorkspaceLeaf,
		file: TFile,
		openState?: OpenViewState,
	): Promise<void> {
		const app = this.app as unknown as {
			viewRegistry?: { getTypeByExtension?: (ext: string) => string };
		};
		const type =
			app.viewRegistry?.getTypeByExtension?.(file.extension) ?? "markdown";
		await leaf.setViewState(
			{
				type,
				state: { ...(openState?.state ?? {}), file: file.path },
				active: true,
			},
			openState?.eState,
		);
	}

	private createTabInMainPane(main: WorkspaceLeaf): WorkspaceLeaf | null {
		// Preferred: insert the leaf directly into the main tab strip,
		// independent of which leaf is currently the most recent / visible.
		try {
			const ws = this.app.workspace as unknown as {
				createLeafInTabGroup?: (group: unknown) => WorkspaceLeaf;
			};
			if (typeof ws.createLeafInTabGroup === "function" && main.parent) {
				const leaf = ws.createLeafInTabGroup(main.parent);
				if (leaf && this.isSamePane(leaf, main)) {
					return leaf;
				}
			}
		} catch (e) {
			console.warn("[main-pane] direct tab insert failed", e);
		}
		// Fallback: bump the main leaf's recency so `getLeaf("tab")` targets
		// its tab strip.
		try {
			const withTime = main as unknown as { activeTime?: number };
			const previous = withTime.activeTime;
			withTime.activeTime = Date.now();
			try {
				const leaf = this.originalGetLeaf
					? this.originalGetLeaf.call(this.app.workspace, "tab")
					: this.app.workspace.getLeaf("tab");
				return leaf && this.isSamePane(leaf, main) ? leaf : null;
			} finally {
				withTime.activeTime = previous;
			}
		} catch (e) {
			console.warn("[main-pane] new tab in main pane failed", e);
			return null;
		}
	}

	/**
	 * Keep the main pane alive when its last real tab is closed: Obsidian
	 * destroys a tab strip as soon as it becomes empty, which would silently
	 * clear the main-pane designation. Opening an empty placeholder tab
	 * first keeps the same pane (and its position) alive. Closing the
	 * placeholder itself still closes the pane (and clears the designation),
	 * and Auto-select bypasses this entirely.
	 */
	private handleDetach(leaf: WorkspaceLeaf, original: DetachFn): void {
		try {
			const main = this.getMainLeaf();
			const settings = this.getSettings();
			if (
				!main ||
				!settings.redirectOpensInMainPane ||
				settings.autoSelectNewMainPane ||
				!this.isSamePane(leaf, main)
			) {
				original.call(leaf);
				return;
			}
			if (this.isEmptyLeaf(leaf)) {
				original.call(leaf);
				return;
			}
			if (this.collectPaneLeafIds(main).length <= 1) {
				this.ensurePlaceholderInMainPane(main);
			}
			original.call(leaf);
		} catch (e) {
			console.warn("[main-pane] detach interception failed", e);
			original.call(leaf);
		}
	}

	private ensurePlaceholderInMainPane(main: WorkspaceLeaf): void {
		try {
			this.createTabInMainPane(main);
		} catch (e) {
			console.warn("[main-pane] placeholder tab failed", e);
		}
	}

	private isEmptyLeaf(leaf: WorkspaceLeaf): boolean {
		try {
			return leaf.getViewState().type === "empty";
		} catch {
			return false;
		}
	}

	private isAnchorNavigation(
		leaf: WorkspaceLeaf,
		file: TFile,
		openState?: OpenViewState,
	): boolean {
		try {
			const current = (leaf.getViewState().state as { file?: unknown } | null)
				?.file;
			if (typeof current !== "string" || current !== file.path) {
				return false;
			}
			const eState = openState?.eState as { subpath?: unknown } | undefined;
			return typeof eState?.subpath === "string" && eState.subpath.length > 0;
		} catch {
			return false;
		}
	}

	private shouldRoute(file: TFile, settings: MainPaneSettings): boolean {
		if (
			settings.openNewlyCreatedFilesInMainPane &&
			this.recentCreations.has(file.path)
		) {
			return true;
		}
		return settings.redirectOpensInMainPane;
	}

	// ------------------------------------------------------------------
	// Public API (used by commands and the settings tab)
	// ------------------------------------------------------------------

	/** Designate the currently active pane as the main pane. */
	setCurrentAsMain(): void {
		try {
			const leaf =
				this.app.workspace.activeLeaf ??
				this.app.workspace.getMostRecentLeaf();
			if (!leaf) {
				new Notice("Main Pane: no pane is focused right now.");
				return;
			}
			this.setMainLeaf(leaf);
			new Notice("Main Pane: set to the current pane ✓");
		} catch (e) {
			console.error("[main-pane] failed to set main pane", e);
			new Notice(`Main Pane: error — ${String(e)}`);
		}
	}

	/** Remove the main-pane designation. */
	clearMain(): void {
		try {
			this.mainLeaf = null;
			this.getSettings().mainLeafId = null;
			this.getSettings().mainPaneStripId = null;
			this.getSettings().mainPaneLeafIds = [];
			void this.persist();
			this.renderIndicator();
			new Notice("Main Pane: cleared");
		} catch (e) {
			console.error("[main-pane] failed to clear main pane", e);
			new Notice(`Main Pane: error — ${String(e)}`);
		}
	}

	/**
	 * Toggle whether opens are redirected to the main pane. Exposed as a
	 * command and by clicking the status-bar indicator.
	 */
	toggleRedirect(): void {
		try {
			const s = this.getSettings();
			s.redirectOpensInMainPane = !s.redirectOpensInMainPane;
			void this.persist();
			this.renderIndicator();
			new Notice(
				s.redirectOpensInMainPane
					? "Main Pane: redirect ON"
					: "Main Pane: redirect OFF (opens stay where they are)",
			);
		} catch (e) {
			console.error("[main-pane] failed to toggle redirect", e);
		}
	}

	/** Human-readable description of the current main pane. */
	getMainPaneDescription(): string {
		const leaf = this.getMainLeaf();
		if (!leaf) {
			return "Not set";
		}
		const active = this.app.workspace.activeLeaf;
		const shown = active && this.isSamePane(active, leaf) ? active : leaf;
		const stateFile = shown.getViewState().state as { file?: unknown } | undefined;
		const display =
			typeof stateFile?.file === "string"
				? stateFile.file
				: shown.view.getDisplayText();
		return `The pane whose active tab is “${display || "empty"}”`;
	}

	/** Re-open the active file in the main pane (manual fallback command). */
	async reopenActiveFileInMainPane(): Promise<void> {
		const file = this.app.workspace.getActiveFile();
		if (!file) {
			return;
		}
		await this.openInMainPane(file, { active: true });
	}

	/** (Re)draw every indicator. Public: called by the settings tab on toggle. */
	renderIndicator(): void {
		this.applyStatusBarIndicator();
		this.applyLeafIndicator();
	}

	// ------------------------------------------------------------------
	// Main pane lifecycle
	// ------------------------------------------------------------------

	private setMainLeaf(leaf: WorkspaceLeaf): void {
		this.mainLeaf = leaf;
		const id = (leaf as unknown as { id?: unknown }).id;
		this.getSettings().mainLeafId = typeof id === "string" ? id : null;
		this.getSettings().mainPaneStripId = this.stripId(leaf);
		this.getSettings().mainPaneLeafIds = this.collectPaneLeafIds(leaf);
		window.setTimeout(() => {
			void this.persist();
		}, 0);
		try {
			this.renderIndicator();
		} catch (e) {
			console.warn("[main-pane] indicator render failed", e);
		}
	}

	private restoreMainLeaf(): void {
		const leaf = this.getMainLeaf();
		if (leaf) {
			this.mainLeaf = leaf;
			this.renderIndicator();
			return;
		}
		this.getSettings().mainLeafId = null;
		this.getSettings().mainPaneLeafIds = [];
		void this.persist();
	}

	/** Leaf ids of every tab currently in the same pane as `pane`. */
	private collectPaneLeafIds(pane: WorkspaceLeaf): string[] {
		const ids: string[] = [];
		this.app.workspace.iterateAllLeaves((leaf) => {
			try {
				if (this.isSamePane(leaf, pane)) {
					ids.push(this.leafId(leaf));
				}
			} catch {
				/* ignore */
			}
		});
		return ids;
	}

	/**
	 * Resolve the live main leaf. The designation is bound to the PANE (tab
	 * strip): when the note that was active in the main pane is closed, any
	 * surviving tab of that same pane re-becomes the main leaf. Only when the
	 * whole pane is gone does the designation fall back to auto-promote/clear.
	 */
	isMainPaneLeaf(leaf: WorkspaceLeaf): boolean {
		const main = this.getMainLeaf();
		return !!main && this.isSamePane(leaf, main);
	}

	private getMainLeaf(): WorkspaceLeaf | null {
		if (this.mainLeaf && this.workspaceHasLeaf(this.mainLeaf)) {
			this.syncPaneMembers(this.mainLeaf);
			return this.mainLeaf;
		}
		this.mainLeaf = null;

		// The pane survives if its tab strip still exists. The strip id is
		// more stable across reloads than the leaf ids, so try it first.
		const stripId = this.getSettings().mainPaneStripId;
		if (stripId) {
			let found: WorkspaceLeaf | null = null;
			this.app.workspace.iterateAllLeaves((leaf) => {
				if (!found && this.stripId(leaf) === stripId) {
					found = leaf;
				}
			});
			if (found) {
				this.mainLeaf = found;
				this.syncPaneMembers(found);
				const lid = this.leafId(found);
				if (lid !== this.getSettings().mainLeafId) {
					this.getSettings().mainLeafId = lid;
					void this.persist();
				}
				return found;
			}
		}

		// The pane survives if at least one of its recorded tabs still exists.
		const recorded = this.getSettings().mainPaneLeafIds;
		if (recorded && recorded.length > 0) {
			let survivor: WorkspaceLeaf | null = null;
			this.app.workspace.iterateAllLeaves((leaf) => {
				if (survivor) {
					return;
				}
				if (recorded.includes(this.leafId(leaf))) {
					survivor = leaf;
				}
			});
			if (survivor) {
				this.mainLeaf = survivor;
				this.syncPaneMembers(survivor);
				const lid = (survivor as unknown as { id?: unknown }).id;
				if (typeof lid === "string" && lid !== this.getSettings().mainLeafId) {
					this.getSettings().mainLeafId = lid;
					void this.persist();
				}
				return survivor;
			}
			this.getSettings().mainPaneLeafIds = [];
		}

		// Backward compatibility: the plain leaf id.
		const id = this.getSettings().mainLeafId;
		if (id) {
			const leaf = this.app.workspace.getLeafById(id);
			if (leaf) {
				this.mainLeaf = leaf;
				this.syncPaneMembers(leaf);
				return leaf;
			}
			this.getSettings().mainLeafId = null;
		}
		return null;
	}

	/** Keep the persisted pane membership in sync with the live pane. */
	private syncPaneMembers(pane: WorkspaceLeaf): void {
		try {
			const live = this.collectPaneLeafIds(pane);
			const saved = this.getSettings().mainPaneLeafIds;
			if (live.length !== saved.length || live.some((id) => !saved.includes(id))) {
				this.getSettings().mainPaneLeafIds = live;
				void this.persist();
			}
		} catch {
			/* ignore */
		}
	}

	private workspaceHasLeaf(leaf: WorkspaceLeaf): boolean {
		const el = this.getLeafContainer(leaf);
		return !!el && el.isConnected;
	}

	/**
	 * Best-effort resolution of the DOM element representing the whole pane
	 * (`.workspace-leaf`) so indicators can be attached reliably.
	 */
	private getLeafContainer(leaf: WorkspaceLeaf): HTMLElement | null {
		try {
			const viewEl = (leaf.view as unknown as { containerEl?: HTMLElement })
				.containerEl;
			if (viewEl) {
				const pane = viewEl.closest(".workspace-leaf");
				if (pane) {
					return pane as HTMLElement;
				}
			}
		} catch {
			/* fall through */
		}
		try {
			return (leaf as LeafWithEl).containerEl ?? null;
		} catch {
			return null;
		}
	}

	/**
	 * Called whenever the layout or active leaf changes. If the main pane is
	 * gone (closed / dragged away / window closed), clear it or auto-promote.
	 */
	private revalidateMainLeaf(): void {
		if (this.getMainLeaf()) {
			return;
		}
		if (this.getSettings().autoSelectNewMainPane) {
			const candidate =
				this.app.workspace.getMostRecentLeaf() ?? this.app.workspace.activeLeaf;
			if (candidate) {
				this.setMainLeaf(candidate);
				return;
			}
		}
		if (this.mainLeaf) {
			this.mainLeaf = null;
			this.getSettings().mainLeafId = null;
			this.getSettings().mainPaneStripId = null;
			this.getSettings().mainPaneLeafIds = [];
			void this.persist();
			this.renderIndicator();
		}
	}

	// ------------------------------------------------------------------
	// Pane ("tab strip") identity
	// ------------------------------------------------------------------

	/** A "pane" is an Obsidian tab strip — the parent of a WorkspaceLeaf. */
	private getMiniPaneRoot(leaf: WorkspaceLeaf): unknown {
		try {
			const p = leaf.parent;
			// On desktop a leaf always lives inside a WorkspaceTabs component.
			return p ?? leaf;
		} catch {
			return leaf;
		}
	}

	/** True when both leaves belong to the same pane (tab strip). */
	private isSamePane(a: WorkspaceLeaf, b: WorkspaceLeaf): boolean {
		if (a === b) {
			return true;
		}
		try {
			return this.getMiniPaneRoot(a) === this.getMiniPaneRoot(b);
		} catch {
			return false;
		}
	}

	/** Runtime leaf id (not part of the public typings). */
	private leafId(leaf: WorkspaceLeaf): string {
		try {
			return String((leaf as unknown as { id?: unknown }).id ?? "");
		} catch {
			return "";
		}
	}

	/** Id of the tab strip (`.workspace-tabs` parent) a leaf lives in. */
	private stripId(leaf: WorkspaceLeaf): string | null {
		try {
			const id = (leaf.parent as unknown as { id?: unknown } | null)?.id;
			return typeof id === "string" ? id : null;
		} catch {
			return null;
		}
	}

	// ------------------------------------------------------------------
	// Newly created files
	// ------------------------------------------------------------------

	private markRecentCreation(path: string): void {
		this.recentCreations.add(path);
		const existing = this.recentCreationTimers.get(path);
		if (existing) {
			window.clearTimeout(existing);
		}
		const timer = window.setTimeout(() => {
			this.recentCreations.delete(path);
			this.recentCreationTimers.delete(path);
		}, NEW_FILE_WINDOW_MS);
		this.recentCreationTimers.set(path, timer);
	}

	// ------------------------------------------------------------------
	// Indicator
	// ------------------------------------------------------------------

	private indicatorEl: HTMLElement | null = null;

	private applyStatusBarIndicator(): void {
		this.removeStatusBarIndicator();
		const leaf = this.getMainLeaf();
		const s = this.getSettings();
		if (!s.showStatusBarIcon || !leaf) {
			return;
		}
		try {
			this.indicatorEl = this.plugin.addStatusBarItem();
			this.indicatorEl.setText("◉");
			this.indicatorEl.addClass("main-pane-indicator");
			this.indicatorEl.toggleClass(
				"is-disabled",
				!s.redirectOpensInMainPane,
			);
			this.indicatorEl.setAttribute(
				"aria-label",
				s.redirectOpensInMainPane
					? "Main Pane is set. Click to stop redirecting opens."
					: "Main Pane is set, but redirect is OFF. Click to redirect opens.",
			);
			this.indicatorEl.onClickEvent(() => {
				this.toggleRedirect();
			});
		} catch (e) {
			console.warn("[main-pane] status bar item unavailable", e);
			this.indicatorEl = null;
		}
	}

	private removeStatusBarIndicator(): void {
		if (this.indicatorEl) {
			this.indicatorEl.remove();
			this.indicatorEl = null;
		}
	}

	private applyLeafIndicator(): void {
		document
			.querySelectorAll(".is-main-pane")
			.forEach((el) => el.removeClass("is-main-pane"));
		document
			.querySelectorAll(".has-main-pane-badge")
			.forEach((el) => el.removeClass("has-main-pane-badge"));
		document
			.querySelectorAll(".main-pane-frame")
			.forEach((el) => el.remove());
		const leaf = this.getMainLeaf();
		const s = this.getSettings();
		if (!leaf || (!s.showPaneOutline && !s.showPaneBadge)) {
			return;
		}
		const paneEl = this.getPaneContainer(leaf);
		if (!paneEl) {
			return;
		}
		paneEl.toggleClass("is-main-pane", s.showPaneOutline);
		if (s.showPaneBadge) {
			paneEl.addClass("has-main-pane-badge");
			const frame = paneEl.createDiv({ cls: "main-pane-frame" });
			frame.setText("◉ Main Pane");
		}
	}

	private removeIndicator(): void {
		this.removeStatusBarIndicator();
		document
			.querySelectorAll(".is-main-pane")
			.forEach((el) => el.removeClass("is-main-pane"));
		document
			.querySelectorAll(".has-main-pane-badge")
			.forEach((el) => el.removeClass("has-main-pane-badge"));
		document
			.querySelectorAll(".main-pane-frame")
			.forEach((el) => el.remove());
	}

	/**
	 * A pane is an Obsidian TAB STRIP (`.workspace-tabs`). Each tab inside it
	 * is a separate `.workspace-leaf`. Indicators belong on the tab strip so
	 * they stay fixed when notes/tabs change inside the pane.
	 */
	private getPaneContainer(leaf: WorkspaceLeaf): HTMLElement | null {
		try {
			const parent = leaf.parent as unknown as { containerEl?: HTMLElement };
			if (
				parent.containerEl &&
				parent.containerEl.classList.contains("workspace-tabs")
			) {
				return parent.containerEl;
			}
		} catch {
			/* fall through */
		}
		return this.getLeafContainer(leaf);
	}
}
