/** Hide right root branches without detaching tabs or changing saved sizes. */
const ROOT = "main-pane-right-collapsed";
const LEFT = "main-pane-split-left";
const RIGHT = "main-pane-split-right";
const THRESHOLD = 44;

export interface RightSplitHost {
    getRoot(): HTMLElement | null;
    focusLeftIfNeeded(left: HTMLElement, right: HTMLElement[]): void;
    onUnavailable(): void;
}
interface Split { root: HTMLElement; left: HTMLElement; right: HTMLElement[] }
function findSplit(root: HTMLElement | null): Split | null {
    if (!root?.isConnected || !root.classList.contains("mod-vertical")) return null;
    const branches = Array.from(root.children).filter((el): el is HTMLElement =>
        el instanceof HTMLElement && (el.classList.contains("workspace-tabs") ||
        el.classList.contains("workspace-split") || el.classList.contains("workspace-leaf")));
    if (branches.length < 2) return null;
    return { root, left: branches[0], right: branches.slice(1) };
}
function sameSplit(a: Split | null, b: Split | null): boolean {
    return !!a && !!b && a.root === b.root && a.left === b.left
        && a.right.length === b.right.length && a.right.every((el, i) => el === b.right[i]);
}
export class RightSplitController {
    private split: Split | null = null;
    private collapsed = false;
    private buttonVisible = true;
    private handle: HTMLButtonElement;
    private guide: HTMLDivElement;
    private observer: ResizeObserver | null = null;
    private raf = 0;
    private drag: { id: number; start: number } | null = null;
    private suppressClick = false;
    private disposed = false;
    constructor(private host: RightSplitHost, private doc: Document = document) {
        this.handle = doc.createElement("button");
        this.handle.type = "button";
        this.handle.className = "main-pane-right-toggle";
        this.handle.hidden = true;
        this.handle.setAttribute("aria-pressed", "false");
        this.guide = doc.createElement("div");
        this.guide.className = "main-pane-right-drag-guide";
        this.guide.hidden = true;
        // Outside the workspace hierarchy: no extra split children to serialize.
        doc.body.append(this.handle, this.guide);
        this.handle.addEventListener("click", this.onClick);
        this.handle.addEventListener("pointerdown", this.onPointerDown);
        this.handle.addEventListener("pointermove", this.onPointerMove);
        this.handle.addEventListener("pointerup", this.onPointerUp);
        this.handle.addEventListener("pointercancel", this.onPointerCancel);
        this.handle.addEventListener("lostpointercapture", this.onPointerCancel);
        doc.defaultView?.addEventListener("resize", this.schedule);
        this.refresh();
    }
    get isCollapsed(): boolean { return this.collapsed; }
    setButtonVisible(visible: boolean): void {
        if (this.buttonVisible === visible) return;
        this.buttonVisible = visible;
        if (!visible) {
            this.drag = null;
            this.guide.hidden = true;
            // Never leave a collapsed pane without an obvious restore control.
            if (this.collapsed) this.toggle();
        }
        this.updateButton();
        this.schedule();
    }
    refresh(): void {
        if (this.disposed) return;
        const next = findSplit(this.host.getRoot());
        if (!sameSplit(this.split, next)) {
            this.clearClasses();
            this.collapsed = false;
            this.drag = null;
            this.guide.hidden = true;
            this.observer?.disconnect();
            this.split = next;
            if (next && typeof ResizeObserver !== "undefined") {
                this.observer = new ResizeObserver(this.schedule);
                this.observer.observe(next.root);
                this.observer.observe(next.left);
            }
        }
        this.updateButton();
        this.schedule();
    }
    toggle(): boolean {
        this.refresh();
        if (!this.split) { this.host.onUnavailable(); return false; }
        if (this.collapsed) {
            this.clearClasses();
            this.collapsed = false;
        } else {
            const {root, left, right} = this.split;
            this.host.focusLeftIfNeeded(left, right);
            if (!sameSplit(this.split, findSplit(this.host.getRoot()))) { this.refresh(); return false; }
            this.collapsed = true;
            left.classList.add(LEFT);
            right.forEach(el => el.classList.add(RIGHT));
            root.classList.add(ROOT);
        }
        this.updateButton();
        this.schedule();
        return true;
    }
    // Explicit keyboard navigation to a hidden pane should reveal it.
    revealIfHidden(target: HTMLElement | null): void {
        if (this.collapsed && target && this.split?.right.some(el => el.contains(target))) this.toggle();
    }
    dispose(): void {
        this.disposed = true;
        this.clearClasses();
        this.collapsed = false;
        this.observer?.disconnect();
        const win = this.doc.defaultView;
        if (this.raf) win?.cancelAnimationFrame(this.raf);
        win?.removeEventListener("resize", this.schedule);
        this.handle.remove();
        this.guide.remove();
        this.split = null;
    }
    private clearClasses(): void {
        if (!this.split) return;
        this.split.root.classList.remove(ROOT);
        this.split.left.classList.remove(LEFT);
        this.split.right.forEach(el => el.classList.remove(RIGHT));
    }
    private updateButton(): void {
        const label = this.collapsed ? "右側を表示 · 左へドラッグ" : "右側を隠す · 右へドラッグ";
        this.handle.textContent = this.collapsed ? "‹" : "›";
        this.handle.title = label;
        this.handle.setAttribute("aria-label", label);
        this.handle.setAttribute("aria-pressed", String(this.collapsed));
        this.handle.classList.toggle("is-collapsed", this.collapsed);
        this.handle.hidden = !this.split || !this.buttonVisible;
    }
    private schedule = (): void => {
        const win = this.doc.defaultView;
        if (!win || this.raf || this.disposed) return;
        this.raf = win.requestAnimationFrame(() => { this.raf = 0; this.position(); });
    };
    private position(): void {
        if (!this.buttonVisible || !this.split || !this.split.root.isConnected) { this.handle.hidden = true; return; }
        const root = this.split.root.getBoundingClientRect();
        const left = this.split.left.getBoundingClientRect();
        if (!root.width || !root.height || !left.width) { this.handle.hidden = true; return; }
        this.handle.hidden = false;
        const x = this.collapsed ? root.right - 10 : Math.min(root.right - 10, left.right);
        this.handle.style.left = x + "px";
        this.handle.style.top = (root.top + root.height / 2) + "px";
    }
    private onClick = (event: MouseEvent): void => {
        if (this.suppressClick && event.detail !== 0) { this.suppressClick = false; return; }
        this.suppressClick = false;
        this.toggle();
    };
    private onPointerDown = (event: PointerEvent): void => {
        if (event.button !== 0 || !this.split) return;
        this.suppressClick = false;
        this.drag = { id: event.pointerId, start: event.clientX };
        try { this.handle.setPointerCapture(event.pointerId); } catch { /* synthetic or canceled input */ }
    };
    private onPointerMove = (event: PointerEvent): void => {
        if (!this.drag || this.drag.id !== event.pointerId || !this.split) return;
        if (Math.abs(event.clientX - this.drag.start) <= 5) return;
        this.suppressClick = true;
        const root = this.split.root.getBoundingClientRect();
        this.guide.style.left = Math.max(root.left + 5, Math.min(root.right - 5, event.clientX)) + "px";
        this.guide.style.top = root.top + "px";
        this.guide.style.height = root.height + "px";
        this.guide.hidden = false;
    };
    private onPointerUp = (event: PointerEvent): void => {
        if (!this.drag || this.drag.id !== event.pointerId) return;
        const delta = event.clientX - this.drag.start;
        const moved = Math.abs(delta) > 5 || this.suppressClick;
        this.drag = null;
        this.guide.hidden = true;
        this.suppressClick = moved;
        if (this.handle.hasPointerCapture(event.pointerId)) this.handle.releasePointerCapture(event.pointerId);
        if (moved && (this.collapsed ? delta <= -THRESHOLD : delta >= THRESHOLD)) this.toggle();
    };
    private onPointerCancel = (): void => {
        if (!this.drag) return;
        this.drag = null;
        this.guide.hidden = true;
        this.suppressClick = true;
    };
}
