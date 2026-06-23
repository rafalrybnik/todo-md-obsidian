import {
  App,
  ItemView,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  TFolder,
  WorkspaceLeaf,
} from "obsidian";
import {
  buildNewTaskLine,
  isIsoDate,
  parseFile,
  serialize,
  Task,
  toggleDone,
} from "./src/parser";

const FOLDER_VIEW = "todo-md-tasks-view";
const GTD_VIEW = "todo-md-gtd-view";
const TODO_FILENAME = "todo.md";

const PRIORITY_CLASS: Record<string, string> = {
  A: "tmt-pri-a",
  B: "tmt-pri-b",
  C: "tmt-pri-c",
};

type Scope = "folder" | "inherited";

interface TodoMdSettings {
  scope: Scope;
}

const DEFAULT_SETTINGS: TodoMdSettings = { scope: "folder" };

interface Source {
  folder: TFolder;
  file: TFile;
}

/** A task with the file it came from — the unit both views render and edit. */
interface Located {
  file: TFile;
  task: Task;
}

// --- pure helpers -----------------------------------------------------------

function todayIso(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function folderLabel(folder: TFolder): string {
  return folder.isRoot() ? folder.vault.getName() : folder.name;
}

function folderSlug(folder: TFolder): string {
  return folderLabel(folder).trim().replace(/\s+/g, "-") || "inbox";
}

function todoPathFor(folder: TFolder): string {
  return folder.isRoot() ? TODO_FILENAME : `${folder.path}/${TODO_FILENAME}`;
}

function fileFolderLabel(file: TFile): string {
  return file.parent ? folderLabel(file.parent) : file.vault.getName();
}

function priRank(p: string | null): number {
  return p ? p.charCodeAt(0) - 65 : 99;
}

function isDeferred(t: Task, today: string): boolean {
  const th = t.kv["t"];
  return !!th && isIsoDate(th) && th > today;
}

function compareTasks(a: Task, b: Task): number {
  if (a.done !== b.done) return a.done ? 1 : -1;
  if (a.done && b.done) {
    return (b.completedDate ?? "").localeCompare(a.completedDate ?? "");
  }
  const pr = priRank(a.priority) - priRank(b.priority);
  if (pr !== 0) return pr;
  const ad = a.kv["due"] ?? "9999-99-99";
  const bd = b.kv["due"] ?? "9999-99-99";
  if (ad !== bd) return ad < bd ? -1 : 1;
  return (a.createdDate ?? "9999-99-99").localeCompare(b.createdDate ?? "9999-99-99");
}

function sortedDistinct(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase()),
  );
}

// --- shared rendering / writing --------------------------------------------

function renderDescription(app: App, el: HTMLElement, file: TFile, text: string) {
  const re = /\[\[([^\]]+)\]\]/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) el.appendText(text.slice(last, m.index));
    const [target, alias] = m[1].split("|");
    const link = el.createSpan({ cls: "tmt-wikilink", text: alias ?? target });
    link.addEventListener("click", (e) => {
      e.stopPropagation();
      app.workspace.openLinkText(target, file.path, false);
    });
    last = m.index + m[0].length;
  }
  if (last < text.length) el.appendText(text.slice(last));
}

function renderTaskRow(
  app: App,
  list: HTMLElement,
  file: TFile,
  task: Task,
  today: string,
  onToggle: () => void,
  sourceLabel?: string,
) {
  const row = list.createDiv({ cls: "tmt-task" + (task.done ? " is-done" : "") });

  const checkbox = row.createEl("input", { type: "checkbox", cls: "tmt-check" });
  checkbox.checked = task.done;
  checkbox.addEventListener("click", (e) => {
    e.preventDefault();
    onToggle();
  });

  const main = row.createDiv({ cls: "tmt-task-main" });

  if (task.priority) {
    const cls = PRIORITY_CLASS[task.priority] ?? "tmt-pri-other";
    main.createSpan({ cls: `tmt-badge ${cls}`, text: task.priority });
  }

  const desc = main.createSpan({ cls: "tmt-desc" });
  renderDescription(app, desc, file, task.description || "(empty)");

  const meta = main.createDiv({ cls: "tmt-meta" });
  if (sourceLabel) {
    meta.createSpan({ cls: "tmt-chip tmt-src-chip", text: sourceLabel });
  }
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

/** Atomically flip a task's state in `file`, matching the exact raw line so a
 *  concurrent external edit is never overwritten. Returns true if applied. */
async function toggleTaskIn(app: App, file: TFile, task: Task): Promise<boolean> {
  const newLine = serialize(toggleDone(task, todayIso()));
  let applied = false;
  await app.vault.process(file, (data) => {
    const lines = data.split("\n");
    const idx = lines.indexOf(task.raw);
    if (idx === -1) return data;
    lines[idx] = newLine;
    applied = true;
    return lines.join("\n");
  });
  if (!applied) new Notice("todo.md changed externally — reloading");
  return applied;
}

function toggleButton(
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

// --- plugin -----------------------------------------------------------------

export default class TodoMdPlugin extends Plugin {
  settings: TodoMdSettings = DEFAULT_SETTINGS;
  /** Last file/folder clicked in the file explorer; the folder panel falls
   *  back to it when no note is open. */
  lastExplorerPath: string | null = null;

  async onload() {
    await this.loadSettings();

    this.registerView(FOLDER_VIEW, (leaf) => new TodoMdView(leaf, this));
    this.registerView(GTD_VIEW, (leaf) => new GtdView(leaf, this));

    this.addRibbonIcon("checkmark", "todo.md Tasks (folder)", () =>
      this.activateView(FOLDER_VIEW),
    );
    this.addRibbonIcon("list-checks", "todo.md Tasks (all)", () =>
      this.activateView(GTD_VIEW),
    );
    this.addCommand({
      id: "open-todo-md-panel",
      name: "Open todo.md panel (current folder)",
      callback: () => this.activateView(FOLDER_VIEW),
    });
    this.addCommand({
      id: "open-todo-md-gtd",
      name: "Open todo.md global tasks (GTD)",
      callback: () => this.activateView(GTD_VIEW),
    });

    this.addSettingTab(new TodoMdSettingTab(this.app, this));

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => this.refreshViews()),
    );
    this.registerEvent(
      this.app.workspace.on("file-open", () => this.refreshViews()),
    );
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile && file.name === TODO_FILENAME) {
          this.refreshViews();
        }
      }),
    );
    // The global view's task set also changes when todo.md files are created,
    // deleted or renamed.
    this.registerEvent(this.app.vault.on("create", () => this.refreshGtd()));
    this.registerEvent(this.app.vault.on("delete", () => this.refreshGtd()));
    this.registerEvent(this.app.vault.on("rename", () => this.refreshGtd()));

    // Track file-explorer selection (clicking a file or folder) so the folder
    // panel can follow it when no note is open. Items carry a `data-path`.
    this.registerDomEvent(document, "click", (evt) => {
      const target = evt.target as HTMLElement | null;
      const nav = target?.closest<HTMLElement>(
        ".nav-file-title, .nav-folder-title",
      );
      const path = nav?.getAttribute("data-path");
      if (path != null) {
        this.lastExplorerPath = path;
        this.refreshViews();
      }
    });
  }

  /** Folder of the last file-explorer selection (folder → itself, file →
   *  parent), or null if nothing usable was clicked. */
  explorerFolder(): TFolder | null {
    if (!this.lastExplorerPath) return null;
    const f = this.app.vault.getAbstractFileByPath(this.lastExplorerPath);
    if (f instanceof TFolder) return f;
    if (f instanceof TFile) return f.parent;
    return null;
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.refreshViews();
  }

  refreshViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(FOLDER_VIEW)) {
      (leaf.view as TodoMdView).refresh();
    }
    this.refreshGtd();
  }

  refreshGtd() {
    for (const leaf of this.app.workspace.getLeavesOfType(GTD_VIEW)) {
      (leaf.view as GtdView).refresh();
    }
  }

  async activateView(type: string) {
    const existing = this.app.workspace.getLeavesOfType(type);
    if (existing.length > 0) {
      this.app.workspace.revealLeaf(existing[0]);
      return;
    }
    const leaf = this.app.workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type, active: true });
    this.app.workspace.revealLeaf(leaf);
  }
}

// --- folder-scoped view -----------------------------------------------------

class TodoMdView extends ItemView {
  private plugin: TodoMdPlugin;
  private showCompleted = false;
  private showDeferred = false;
  private folder: TFolder | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: TodoMdPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() {
    return FOLDER_VIEW;
  }
  getDisplayText() {
    return "todo.md Tasks";
  }
  getIcon() {
    return "checkmark";
  }

  async onOpen() {
    this.refresh();
  }

  refresh() {
    // The open note's folder drives the panel; with no note open, fall back to
    // the file/folder selected in the file explorer, then the vault root.
    const active = this.app.workspace.getActiveFile();
    this.folder =
      active?.parent ?? this.plugin.explorerFolder() ?? this.app.vault.getRoot();
    void this.render();
  }

  private resolveSources(folder: TFolder): Source[] {
    const sources: Source[] = [];
    const add = (f: TFolder) => {
      const file = this.app.vault.getAbstractFileByPath(todoPathFor(f));
      if (file instanceof TFile) sources.push({ folder: f, file });
    };
    if (this.plugin.settings.scope === "inherited") {
      let cur: TFolder | null = folder;
      while (cur) {
        add(cur);
        cur = cur.parent;
      }
    } else {
      add(folder);
    }
    return sources;
  }

  private async render() {
    const folder = this.folder ?? this.app.vault.getRoot();
    const sources = this.resolveSources(folder);
    const datas = await Promise.all(
      sources.map((s) => this.app.vault.cachedRead(s.file)),
    );

    const root = this.contentEl;
    root.empty();
    root.addClass("tmt-root");

    const header = root.createDiv({ cls: "tmt-header" });
    header.createDiv({ cls: "tmt-title", text: folderLabel(folder) || "Vault" });
    const toggles = header.createDiv({ cls: "tmt-toggles" });
    toggleButton(toggles, "Show completed", this.showCompleted, () => {
      this.showCompleted = !this.showCompleted;
      void this.render();
    });
    toggleButton(toggles, "Show deferred", this.showDeferred, () => {
      this.showDeferred = !this.showDeferred;
      void this.render();
    });

    this.renderQuickAdd(root);

    if (sources.length === 0) {
      root.createDiv({
        cls: "tmt-empty",
        text: "No todo.md here yet — add a task above to create one.",
      });
      return;
    }

    const today = todayIso();
    const multi = this.plugin.settings.scope === "inherited" && sources.length > 1;
    const listWrap = root.createDiv({ cls: "tmt-list" });

    sources.forEach((src, i) => {
      const tasks = this.visibleTasks(parseFile(datas[i]), today);
      if (multi) {
        if (tasks.length === 0) return;
        listWrap.createDiv({ cls: "tmt-source", text: folderLabel(src.folder) });
      } else if (tasks.length === 0) {
        listWrap.createDiv({ cls: "tmt-empty", text: "Nothing to show" });
        return;
      }
      for (const task of tasks) {
        renderTaskRow(this.app, listWrap, src.file, task, today, () =>
          this.onToggle(src.file, task),
        );
      }
    });
  }

  private visibleTasks(tasks: Task[], today: string): Task[] {
    return tasks
      .filter((t) => {
        if (t.done && !this.showCompleted) return false;
        if (!t.done && !this.showDeferred && isDeferred(t, today)) return false;
        return true;
      })
      .sort(compareTasks);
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

  private async onToggle(file: TFile, task: Task) {
    await toggleTaskIn(this.app, file, task);
    this.refresh();
  }

  private async addTask(value: string) {
    const folder = this.folder;
    if (!folder) return;
    const line = buildNewTaskLine(value, folderSlug(folder), todayIso());
    const path = todoPathFor(folder);
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      await this.app.vault.process(existing, (data) => {
        const base = data.length === 0 || data.endsWith("\n") ? data : data + "\n";
        return base + line + "\n";
      });
    } else {
      try {
        await this.app.vault.create(path, `# TODO — ${folderLabel(folder)}\n\n${line}\n`);
      } catch (e) {
        new Notice(`Could not create ${path}: ${e}`);
        return;
      }
    }
    this.refresh();
  }
}

// --- global GTD view --------------------------------------------------------

class GtdView extends ItemView {
  private plugin: TodoMdPlugin;
  private showCompleted = false;
  private showDeferred = false;
  private context: string | null = null;
  private project: string | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: TodoMdPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() {
    return GTD_VIEW;
  }
  getDisplayText() {
    return "All tasks (GTD)";
  }
  getIcon() {
    return "list-checks";
  }

  async onOpen() {
    this.refresh();
  }

  refresh() {
    void this.render();
  }

  private async render() {
    const files = this.app.vault
      .getMarkdownFiles()
      .filter((f) => f.name === TODO_FILENAME)
      .sort((a, b) => a.path.localeCompare(b.path));
    const datas = await Promise.all(files.map((f) => this.app.vault.cachedRead(f)));

    const all: Located[] = [];
    files.forEach((file, i) => {
      for (const task of parseFile(datas[i])) all.push({ file, task });
    });

    const contexts = sortedDistinct(all.flatMap((l) => l.task.contexts));
    const projects = sortedDistinct(all.flatMap((l) => l.task.projects));
    // Drop a stale selection if its value no longer exists anywhere.
    if (this.context && !contexts.includes(this.context)) this.context = null;
    if (this.project && !projects.includes(this.project)) this.project = null;

    const root = this.contentEl;
    root.empty();
    root.addClass("tmt-root");

    const header = root.createDiv({ cls: "tmt-header" });
    header.createDiv({ cls: "tmt-title", text: "All tasks" });
    const toggles = header.createDiv({ cls: "tmt-toggles" });
    toggleButton(toggles, "Show completed", this.showCompleted, () => {
      this.showCompleted = !this.showCompleted;
      void this.render();
    });
    toggleButton(toggles, "Show deferred", this.showDeferred, () => {
      this.showDeferred = !this.showDeferred;
      void this.render();
    });

    const filters = root.createDiv({ cls: "tmt-filters" });
    this.filterSelect(filters, "@", contexts, this.context, (v) => {
      this.context = v;
      void this.render();
    });
    this.filterSelect(filters, "+", projects, this.project, (v) => {
      this.project = v;
      void this.render();
    });

    const today = todayIso();
    const visible = all
      .filter((l) => {
        const t = l.task;
        if (t.done && !this.showCompleted) return false;
        if (!t.done && !this.showDeferred && isDeferred(t, today)) return false;
        if (this.context && !t.contexts.includes(this.context)) return false;
        if (this.project && !t.projects.includes(this.project)) return false;
        return true;
      })
      .sort((a, b) => compareTasks(a.task, b.task));

    const count = root.createDiv({ cls: "tmt-count" });
    count.setText(`${visible.length} task${visible.length === 1 ? "" : "s"}`);

    const list = root.createDiv({ cls: "tmt-list" });
    if (visible.length === 0) {
      list.createDiv({ cls: "tmt-empty", text: "No matching tasks" });
      return;
    }
    for (const { file, task } of visible) {
      renderTaskRow(this.app, list, file, task, today, () => this.onToggle(file, task), fileFolderLabel(file));
    }
  }

  private filterSelect(
    parent: HTMLElement,
    sigil: string,
    values: string[],
    selected: string | null,
    onChange: (value: string | null) => void,
  ) {
    const sel = parent.createEl("select", { cls: "tmt-filter-select dropdown" });
    const allOpt = sel.createEl("option", { text: `${sigil} all`, value: "" });
    if (!selected) allOpt.selected = true;
    for (const v of values) {
      const opt = sel.createEl("option", { text: `${sigil}${v}`, value: v });
      if (v === selected) opt.selected = true;
    }
    sel.addEventListener("change", () => onChange(sel.value || null));
  }

  private async onToggle(file: TFile, task: Task) {
    await toggleTaskIn(this.app, file, task);
    this.refresh();
  }
}

// --- settings ---------------------------------------------------------------

class TodoMdSettingTab extends PluginSettingTab {
  plugin: TodoMdPlugin;

  constructor(app: App, plugin: TodoMdPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Task scope")
      .setDesc("Which todo.md files the folder panel shows for the active note.")
      .addDropdown((dd) =>
        dd
          .addOption("folder", "This folder only")
          .addOption("inherited", "This folder and parent folders")
          .setValue(this.plugin.settings.scope)
          .onChange(async (value) => {
            this.plugin.settings.scope = value as Scope;
            await this.plugin.saveSettings();
          }),
      );
  }
}
