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

const VIEW_TYPE = "todo-md-tasks-view";
const TODO_FILENAME = "todo.md";

const PRIORITY_CLASS: Record<string, string> = {
  A: "tmt-pri-a",
  B: "tmt-pri-b",
  C: "tmt-pri-c",
};

type Scope = "folder" | "inherited";

interface TodoMdSettings {
  /** "folder": only the current folder's todo.md. "inherited": that file plus
   *  every ancestor folder's todo.md up to the vault root. */
  scope: Scope;
}

const DEFAULT_SETTINGS: TodoMdSettings = {
  scope: "folder",
};

/** A todo.md file shown in the panel, tagged with its owning folder. */
interface Source {
  folder: TFolder;
  file: TFile;
}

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

function priRank(p: string | null): number {
  return p ? p.charCodeAt(0) - 65 : 99;
}

export default class TodoMdPlugin extends Plugin {
  settings: TodoMdSettings = DEFAULT_SETTINGS;

  async onload() {
    await this.loadSettings();

    this.registerView(VIEW_TYPE, (leaf) => new TodoMdView(leaf, this));

    this.addRibbonIcon("checkmark", "todo.md Tasks", () => this.activateView());
    this.addCommand({
      id: "open-todo-md-panel",
      name: "Open todo.md panel",
      callback: () => this.activateView(),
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
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.refreshViews();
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
  /** The active note's folder; quick-add always targets ITS todo.md. */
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

  refresh() {
    const active = this.app.workspace.getActiveFile();
    this.folder = active?.parent ?? this.app.vault.getRoot();
    void this.render();
  }

  /** The todo.md files to display, nearest folder first. */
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

    // Read everything up front (async), THEN clear + rebuild synchronously so
    // overlapping refreshes can't interleave and duplicate the panel.
    const datas = await Promise.all(
      sources.map((s) => this.app.vault.cachedRead(s.file)),
    );

    const root = this.contentEl;
    root.empty();
    root.addClass("tmt-root");

    this.renderHeader(root, folder);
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
      }
      if (tasks.length === 0 && !multi) {
        listWrap.createDiv({ cls: "tmt-empty", text: "Nothing to show" });
        return;
      }
      for (const task of tasks) {
        this.renderTask(listWrap, src.file, task, today);
      }
    });
  }

  private visibleTasks(tasks: Task[], today: string): Task[] {
    const visible = tasks.filter((t) => {
      if (t.done && !this.showCompleted) return false;
      if (!t.done && !this.showDeferred && this.isDeferred(t, today)) return false;
      return true;
    });
    visible.sort((a, b) => this.compareTasks(a, b));
    return visible;
  }

  private renderHeader(root: HTMLElement, folder: TFolder) {
    const header = root.createDiv({ cls: "tmt-header" });
    const title = header.createDiv({ cls: "tmt-title" });
    title.setText(folderLabel(folder) || "Vault");

    const toggles = header.createDiv({ cls: "tmt-toggles" });
    this.toggleButton(toggles, "Show completed", this.showCompleted, () => {
      this.showCompleted = !this.showCompleted;
      void this.render();
    });
    this.toggleButton(toggles, "Show deferred", this.showDeferred, () => {
      this.showDeferred = !this.showDeferred;
      void this.render();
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

  private isDeferred(t: Task, today: string): boolean {
    const th = t.kv["t"];
    return !!th && isIsoDate(th) && th > today;
  }

  private compareTasks(a: Task, b: Task): number {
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

  private renderTask(list: HTMLElement, file: TFile, task: Task, today: string) {
    const row = list.createDiv({ cls: "tmt-task" + (task.done ? " is-done" : "") });

    const checkbox = row.createEl("input", { type: "checkbox", cls: "tmt-check" });
    checkbox.checked = task.done;
    checkbox.addEventListener("click", (e) => {
      e.preventDefault();
      void this.toggleTask(file, task);
    });

    const main = row.createDiv({ cls: "tmt-task-main" });

    if (task.priority) {
      const cls = PRIORITY_CLASS[task.priority] ?? "tmt-pri-other";
      main.createSpan({ cls: `tmt-badge ${cls}`, text: task.priority });
    }

    const desc = main.createSpan({ cls: "tmt-desc" });
    this.renderDescription(desc, file, task.description || "(empty)");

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

  private renderDescription(el: HTMLElement, file: TFile, text: string) {
    const re = /\[\[([^\]]+)\]\]/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) el.appendText(text.slice(last, m.index));
      const [target, alias] = m[1].split("|");
      const link = el.createSpan({ cls: "tmt-wikilink", text: alias ?? target });
      link.addEventListener("click", (e) => {
        e.stopPropagation();
        this.app.workspace.openLinkText(target, file.path, false);
      });
      last = m.index + m[0].length;
    }
    if (last < text.length) el.appendText(text.slice(last));
  }

  // --- writes ---

  private async toggleTask(file: TFile, task: Task) {
    const newLine = serialize(toggleDone(task, todayIso()));
    let applied = false;
    await this.app.vault.process(file, (data) => {
      const lines = data.split("\n");
      const idx = lines.indexOf(task.raw);
      if (idx === -1) return data; // changed externally — don't overwrite
      lines[idx] = newLine;
      applied = true;
      return lines.join("\n");
    });
    if (!applied) new Notice("todo.md changed externally — reloading");
    this.refresh();
  }

  /** Always append to the active folder's own todo.md (create it if missing). */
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
      const heading = folderLabel(folder);
      try {
        await this.app.vault.create(path, `# TODO — ${heading}\n\n${line}\n`);
      } catch (e) {
        new Notice(`Could not create ${path}: ${e}`);
        return;
      }
    }
    this.refresh();
  }
}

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
      .setDesc(
        "Which todo.md files the panel shows for the active note's folder.",
      )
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
