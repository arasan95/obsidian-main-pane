import type { WorkspaceLeaf, TFile } from "obsidian";

type BaseController = { updateCurrentFile: (...args: unknown[]) => unknown };
type ViewWithFile = { getViewType?: () => string; file?: TFile; controller?: BaseController };
type Patch = { original: BaseController["updateCurrentFile"]; wrapper: BaseController["updateCurrentFile"]; lastPath: string | null };

export interface RelatedFollowHost {
    leaves(): WorkspaceLeaf[];
    active(): WorkspaceLeaf | null;
    isMain(leaf: WorkspaceLeaf): boolean;
    isSidebar(leaf: WorkspaceLeaf): boolean;
    basePath(): string;
    baseExists(path: string): boolean;
    legacyActive(): boolean;
}

/** Follow the selected main pane, without stealing focus or leaving patched methods behind. */
export class RelatedFollower {
    private enabled = false;
    private disposed = false;
    private lastMainFile: TFile | null = null;
    private patches = new Map<BaseController, Patch>();
    private pinnedByUs = new Set<WorkspaceLeaf>();
    private pending = new Set<WorkspaceLeaf>();
    private migrationAttempt = new WeakMap<WorkspaceLeaf, string>();
    private timer: ReturnType<typeof setTimeout> | null = null;
    constructor(private host: RelatedFollowHost) {}

    setEnabled(value: boolean): void {
        if (this.disposed) return;
        this.enabled = value;
        if (!value) this.reset();
        else this.refresh();
    }

    refresh(): void {
        if (!this.enabled || this.disposed || this.timer !== null) return;
        this.timer = setTimeout(() => { this.timer = null; this.sync(); }, 0);
    }

    dispose(): void {
        this.disposed = true;
        this.enabled = false;
        this.reset();
    }

    private reset(): void {
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
        this.lastMainFile = null;
        this.migrationAttempt = new WeakMap();
        for (const [controller, patch] of this.patches) this.restore(controller, patch);
        this.patches.clear();
        for (const leaf of this.pinnedByUs) this.unpin(leaf);
        this.pinnedByUs.clear();
    }

    private restore(controller: BaseController, patch: Patch): void {
        // Do not clobber a wrapper put there by another plugin.
        if (controller.updateCurrentFile === patch.wrapper) controller.updateCurrentFile = patch.original;
    }

    private pin(leaf: WorkspaceLeaf): void {
        try {
            if (!(leaf as WorkspaceLeaf & { pinned?: boolean }).pinned && typeof leaf.setPinned === "function") {
                leaf.setPinned(true);
                this.pinnedByUs.add(leaf);
            }
        } catch (e) { console.warn("[main-pane] pin follow view failed", e); }
    }
    private unpin(leaf: WorkspaceLeaf): void {
        try { if ((leaf as WorkspaceLeaf & { pinned?: boolean }).pinned) leaf.setPinned(false); }
        catch (e) { console.warn("[main-pane] restore follow pin failed", e); }
    }
    private view(leaf: WorkspaceLeaf): ViewWithFile { return leaf.view as unknown as ViewWithFile; }
    private file(leaf: WorkspaceLeaf | null): TFile | null {
        const file = leaf && this.view(leaf).file;
        return file && typeof file.path === "string" ? file : null;
    }
    private markdown(leaf: WorkspaceLeaf | null): TFile | null {
        const file = this.file(leaf);
        return file?.extension === "md" ? file : null;
    }

    private selectMain(leaves: WorkspaceLeaf[]): TFile | null {
        const active = this.host.active();
        if (active && this.host.isMain(active)) {
            const file = this.markdown(active);
            if (file) return file;
        }
        const candidates = leaves.filter(leaf => this.host.isMain(leaf) && this.markdown(leaf));
        if (this.lastMainFile && candidates.some(leaf => this.file(leaf)?.path === this.lastMainFile?.path)) return this.lastMainFile;
        candidates.sort((a, b) =>
            ((b as unknown as { activeTime?: number }).activeTime ?? 0) -
            ((a as unknown as { activeTime?: number }).activeTime ?? 0));
        return this.markdown(candidates[0] ?? null);
    }

    private sync(): void {
        if (!this.enabled || this.disposed) return;
        // The standalone predecessor did not restore its wrapper on unload.
        // Never install a second wrapper while that legacy instance is running.
        if (this.host.legacyActive()) { this.reset(); return; }
        const leaves = this.host.leaves();
        this.lastMainFile = this.selectMain(leaves);
        if (!this.lastMainFile) { this.reset(); return; }
        const path = this.host.basePath().trim().replace(/^\/+/, "");
        const explicit = !!path;
        const existing = explicit && this.host.baseExists(path);
        const relatedName = explicit ? path.split("/").pop()! : "Related.base";
        const liveControllers = new Set<BaseController>();
        const livePins = new Set<WorkspaceLeaf>();
        for (const leaf of leaves) {
            try {
                const view = this.view(leaf);
                const type = view.getViewType?.();
                if (type === "bases") {
                    const file = this.file(leaf);
                    if (!file) continue;
                    const same = file.path === path;
                    const named = file.name === relatedName || file.path.split("/").pop() === relatedName;
                    if (explicit && !same) {
                        if (existing && named) this.migrate(leaf, path);
                        continue;
                    }
                    if (!explicit && !named) continue;
                    const controller = view.controller;
                    if (!controller || typeof controller.updateCurrentFile !== "function") continue;
                    if (!this.patches.has(controller) && /original\s*\(\s*plugin\.lastMainFile\s*\)/.test(Function.prototype.toString.call(controller.updateCurrentFile))) continue;
                    liveControllers.add(controller);
                    livePins.add(leaf);
                    this.pin(leaf);
                    this.syncBase(controller);
                } else if (type === "outline" && !this.host.isSidebar(leaf) && !this.host.isMain(leaf)) {
                    livePins.add(leaf);
                    this.pin(leaf);
                    this.syncOutline(leaf);
                }
            } catch (e) { console.warn("[main-pane] related follow failed", e); }
        }
        for (const [controller, patch] of this.patches) {
            if (!liveControllers.has(controller)) {
                this.restore(controller, patch);
                this.patches.delete(controller);
            }
        }
        for (const leaf of this.pinnedByUs) {
            if (!livePins.has(leaf)) { this.unpin(leaf); this.pinnedByUs.delete(leaf); }
        }
    }

    private syncBase(controller: BaseController): void {
        let patch = this.patches.get(controller);
        if (!patch) {
            const original = controller.updateCurrentFile;
            const follower = this;
            const wrapper: BaseController["updateCurrentFile"] = function(this: BaseController, ...args: unknown[]) {
                if (follower.enabled && follower.lastMainFile && !follower.host.legacyActive()) {
                    return original.call(this, follower.lastMainFile, ...args.slice(1));
                }
                return original.apply(this, args);
            };
            patch = { original, wrapper, lastPath: null };
            controller.updateCurrentFile = wrapper;
            this.patches.set(controller, patch);
        }
        const file = this.lastMainFile;
        if (file && patch.lastPath !== file.path) {
            controller.updateCurrentFile(file);
            patch.lastPath = file.path;
        }
    }

    private syncOutline(leaf: WorkspaceLeaf): void {
        const file = this.lastMainFile;
        if (!file || this.file(leaf)?.path === file.path || this.pending.has(leaf)) return;
        this.pending.add(leaf);
        Promise.resolve().then(() => {
            if (this.enabled && !this.disposed && !this.host.legacyActive()) return leaf.setViewState({ type: "outline", state: {file: file.path}, active: false });
        })
            .catch(e => console.warn("[main-pane] outline follow failed", e))
            .finally(() => {
                this.pending.delete(leaf);
                if (this.lastMainFile?.path !== file.path) this.refresh();
            });
    }

    private migrate(leaf: WorkspaceLeaf, path: string): void {
        const key = (this.file(leaf)?.path ?? "") + "\u0000" + path;
        if (this.pending.has(leaf) || this.migrationAttempt.get(leaf) === key) return;
        this.migrationAttempt.set(leaf, key);
        this.pending.add(leaf);
        Promise.resolve().then(() => {
            if (this.enabled && !this.disposed && !this.host.legacyActive()) return leaf.setViewState({ type: "bases", state: {file: path, viewName: "Related"}, active: false });
        })
            .then(() => this.refresh())
            .catch(e => console.warn("[main-pane] related base switch failed", e))
            .finally(() => this.pending.delete(leaf));
    }
}
