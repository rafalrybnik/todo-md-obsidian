import {
  ItemView,
  Notice,
  Plugin,
  TFile,
  TFolder,
  WorkspaceLeaf,
  setIcon,
} from "obsidian";
import {
  buildNewTaskLine,
  isIsoDate,
  parseFile,
  serialize,
  Task,
  toggleDone,
} from "./src/parser";

const VIEW_TYPE = "todo-md-tasks-view";
const TODO_FILENAME = "todo.md";

const PRIORITY_CLASS: Record<string, string> = {
  A: "tmt-pri-a",
  B: "tmt-pri-b",
  C: "tmt-pri-c",
};

function todayIso(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Slug used for the auto-added `+project` on quick-add. */
function folderSlug(folder: TFolder): string {
  const name = folder.isRoot() ? folder.vault.getName() : folder.name;
  return name.trim().replace(/\s+/g, "-") || "inbox";
}

function todoPathFor(folder: TFolder): string {
  return folder.isRoot() ? TODO_FILENAME : `${folder.path}/${TODO_FILENAME}`;
}

/** Priority rank for sorting: A=0 … Z=25, none=99. */
function priRank(p: string | null): number {
  return p ? p.charCodeAt(0) - 65 : 99;
}

export default class TodoMdPlugin extends Plugin {
  async onload() {
    this.registerView(VIEW_TYPE, (leaf) => new TodoMdView(leaf, this));

    this.addRibbonIcon("checkmark", "todo.md Tasks", () => this.activateView());
    this.addCommand({
      id: "open-todo-md-panel",
      name: "Open todo.md panel",
      callback: () => this.activateView(),
    });

    // Re-scope the panel as the user moves between notes.
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => this.refreshViews()),
    );
    this.registerEvent(
      this.app.workspace.on("file-open", () => this.refreshViews()),
    );
    // Reflect external edits (e.g. tuxemdo writing the same file).
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile && file.name === TODO_FILENAME) {
          this.refreshViews();
        }
      }),
    );
  }

  refreshViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      (leaf.view as TodoMdView).refresh();
    }
  }

  async activateView() {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE);
    if (existing.length > 0) {
      this.app.workspace.revealLeaf(existing[0]);
      return;
    }
    const leaf = this.app.workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    this.app.workspace.revealLeaf(leaf);
  }
}

class TodoMdView extends ItemView {
  private plugin: TodoMdPlugin;
  private showCompleted = false;
  private showDeferred = false;
  /** The todo.md the panel is currently bound to (nearest to the active file). */
  private file: TFile | null = null;
  /** The folder the panel is scoped to (active file's folder, or root). */
  private folder: TFolder | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: TodoMdPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE;
  }
  getDisplayText(): string {
    return "todo.md Tasks";
  }
  getIcon(): string {
    return "checkmark";
  }

  async onOpen() {
    this.refresh();
  }

  /** Resolve the scope folder and nearest todo.md, then re-render. */
  refresh() {
    const active = this.app.workspace.getActiveFile();
    this.folder = active?.parent ?? this.app.vault.getRoot();
    this.file = this.findNearestTodo(this.folder);
    this.render();
  }

  /** Walk up from `folder` to the vault root, returning the first todo.md. */
  private findNearestTodo(folder: TFolder | null): TFile | null {
    let cur: TFolder | null = folder;
    while (cur) {
      const f = this.app.vault.getAbstractFileByPath(todoPathFor(cur));
      if (f instanceof TFile) return f;
      cur = cur.parent;
    }
    return null;
  }

  private async render() {
    // Read first (async), THEN clear and rebuild synchronously. Clearing
    // before an await leaves a window where overlapping renders (active-leaf
    // / file-open / vault-modify all fire) interleave and duplicate the panel.
    const text = this.file ? await this.app.vault.cachedRead(this.file) : "";

    const root = this.contentEl;
    root.empty();
    root.addClass("tmt-root");
    this.renderHeader(root);

    if (!this.file) {
      this.renderPlaceholder(root);
      return;
    }

    const tasks = parseFile(text);
    this.renderQuickAdd(root);
    this.renderTasks(root, tasks);
  }

  private renderHeader(root: HTMLElement) {
    const header = root.createDiv({ cls: "tmt-header" });
    const title = header.createDiv({ cls: "tmt-title" });
    const folderName = this.folder
      ? this.folder.isRoot()
        ? this.folder.vault.getName()
        : this.folder.name
      : "";
    title.setText(folderName || "Vault");
    title.setAttr("aria-label", this.file?.path ?? "no todo.md");

    const toggles = header.createDiv({ cls: "tmt-toggles" });
    this.toggleButton(toggles, "Show completed", this.showCompleted, () => {
      this.showCompleted = !this.showCompleted;
      this.render();
    });
    this.toggleButton(toggles, "Show deferred", this.showDeferred, () => {
      this.showDeferred = !this.showDeferred;
      this.render();
    });
  }

  private toggleButton(
    parent: HTMLElement,
    label: string,
    on: boolean,
    onClick: () => void,
  ) {
    const btn = parent.createEl("button", {
      cls: "tmt-toggle" + (on ? " is-on" : ""),
      text: label,
    });
    btn.addEventListener("click", onClick);
  }

  private renderPlaceholder(root: HTMLElement) {
    const box = root.createDiv({ cls: "tmt-placeholder" });
    box.createDiv({ text: "No todo.md here", cls: "tmt-placeholder-title" });
    const folder = this.folder;
    if (!folder) return;
    const label = folder.isRoot() ? "vault root" : folder.name;
    const btn = box.createEl("button", {
      text: `Create todo.md in ${label}`,
      cls: "tmt-create",
    });
    btn.addEventListener("click", () => this.createTodo(folder));
  }

  private renderQuickAdd(root: HTMLElement) {
    const form = root.createDiv({ cls: "tmt-quickadd" });
    const input = form.createEl("input", {
      type: "text",
      placeholder: "Add a task… (Enter)",
      cls: "tmt-quickadd-input",
    });
    input.addEventListener("keydown", async (e) => {
      if (e.key !== "Enter") return;
      const value = input.value.trim();
      if (!value) return;
      input.value = "";
      await this.addTask(value);
    });
  }

  private renderTasks(root: HTMLElement, tasks: Task[]) {
    const today = todayIso();
    const visible = tasks.filter((t) => {
      if (t.done && !this.showCompleted) return false;
      if (!t.done && !this.showDeferred && this.isDeferred(t, today)) return false;
      return true;
    });

    visible.sort((a, b) => this.compareTasks(a, b));

    const list = root.createDiv({ cls: "tmt-list" });
    if (visible.length === 0) {
      list.createDiv({ cls: "tmt-empty", text: "Nothing to show" });
      return;
    }
    for (const task of visible) {
      this.renderTask(list, task, today);
    }
  }

  private isDeferred(t: Task, today: string): boolean {
    const th = t.kv["t"];
    return !!th && isIsoDate(th) && th > today;
  }

  private compareTasks(a: Task, b: Task): number {
    if (a.done !== b.done) return a.done ? 1 : -1; // open before done
    if (a.done && b.done) {
      // Most recently completed first.
      return (b.completedDate ?? "").localeCompare(a.completedDate ?? "");
    }
    const pr = priRank(a.priority) - priRank(b.priority);
    if (pr !== 0) return pr;
    const ad = a.kv["due"] ?? "9999-99-99";
    const bd = b.kv["due"] ?? "9999-99-99";
    if (ad !== bd) return ad < bd ? -1 : 1;
    return (a.createdDate ?? "9999-99-99").localeCompare(b.createdDate ?? "9999-99-99");
  }

  private renderTask(list: HTMLElement, task: Task, today: string) {
    const row = list.createDiv({ cls: "tmt-task" + (task.done ? " is-done" : "") });

    const checkbox = row.createEl("input", { type: "checkbox", cls: "tmt-check" });
    checkbox.checked = task.done;
    checkbox.addEventListener("click", (e) => {
      e.preventDefault();
      this.toggleTask(task);
    });

    const main = row.createDiv({ cls: "tmt-task-main" });

    if (task.priority) {
      const cls = PRIORITY_CLASS[task.priority] ?? "tmt-pri-other";
      main.createSpan({ cls: `tmt-badge ${cls}`, text: task.priority });
    }

    const desc = main.createSpan({ cls: "tmt-desc" });
    this.renderDescription(desc, task.description || "(empty)");

    const meta = main.createDiv({ cls: "tmt-meta" });
    for (const p of task.projects) {
      meta.createSpan({ cls: "tmt-chip tmt-project", text: `+${p}` });
    }
    for (const c of task.contexts) {
      meta.createSpan({ cls: "tmt-chip tmt-context", text: `@${c}` });
    }
    const due = task.kv["due"];
    if (due) {
      let cls = "tmt-chip tmt-due";
      if (isIsoDate(due)) {
        if (due < today) cls += " is-overdue";
        else if (due === today) cls += " is-today";
      }
      meta.createSpan({ cls, text: `due ${due}` });
    }
  }

  /** Render text with clickable `[[wikilinks]]`. */
  private renderDescription(el: HTMLElement, text: string) {
    const re = /\[\[([^\]]+)\]\]/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) el.appendText(text.slice(last, m.index));
      const [target, alias] = m[1].split("|");
      const link = el.createSpan({ cls: "tmt-wikilink", text: alias ?? target });
      link.addEventListener("click", (e) => {
        e.stopPropagation();
        this.app.workspace.openLinkText(target, this.file?.path ?? "", false);
      });
      last = m.index + m[0].length;
    }
    if (last < text.length) el.appendText(text.slice(last));
  }

  // --- writes ---

  private async toggleTask(task: Task) {
    if (!this.file) return;
    const newLine = serialize(toggleDone(task, todayIso()));
    let applied = false;
    await this.app.vault.process(this.file, (data) => {
      const lines = data.split("\n");
      const idx = lines.indexOf(task.raw);
      if (idx === -1) return data; // line changed externally — don't overwrite
      lines[idx] = newLine;
      applied = true;
      return lines.join("\n");
    });
    if (!applied) {
      new Notice("todo.md changed externally — reloading");
    }
    this.refresh();
  }

  private async addTask(value: string) {
    const folder = this.folder;
    if (!folder) return;
    const line = buildNewTaskLine(value, folderSlug(folder), todayIso());

    if (!this.file) {
      await this.createTodo(folder, line);
      return;
    }
    await this.app.vault.process(this.file, (data) => {
      const base = data.length === 0 || data.endsWith("\n") ? data : data + "\n";
      return base + line + "\n";
    });
    this.refresh();
  }

  private async createTodo(folder: TFolder, firstLine?: string) {
    const path = todoPathFor(folder);
    const heading = folder.isRoot() ? folder.vault.getName() : folder.name;
    const body = `# TODO — ${heading}\n\n${firstLine ? firstLine + "\n" : ""}`;
    try {
      await this.app.vault.create(path, body);
    } catch (e) {
      new Notice(`Could not create ${path}: ${e}`);
      return;
    }
    this.refresh();
  }
}
