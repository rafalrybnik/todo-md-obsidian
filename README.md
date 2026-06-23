# todo.md Tasks (Obsidian plugin)

A lightweight side panel for the **todo.md** format — todo.txt with a GFM
checkbox state marker (`- [ ]` / `- [x]`). It answers "where was I supposed to
do this?": open any note and the panel shows the tasks of that note's folder,
read from the nearest `todo.md` up the tree.

The parser is a 1:1 port of the [tuxemdo](https://github.com/rafalrybnik/tuxedo)
/ [todo.md](https://github.com/rafalrybnik/todo.md) grammar, so files round-trip
cleanly between this plugin, `tuxemdo`, and `todomd`.

## Format

```
- [ ] (A) 2026-04-30 Call Mom +Family @phone due:2026-05-01
- [x] 2026-05-20 2026-04-30 Call Mom +Family @phone pri:A
```

- `- [ ]` open / `- [x]` done, with optional leading indentation (nested items).
- priority `(A)`–`(Z)` right after the checkbox.
- dates `YYYY-MM-DD`: for `- [x]`, completion date then creation date.
- `+project`, `@context`, `key:value` (incl. `due:`, `t:`, `rec:`, `pri:`) anywhere.

## MVP features

- **Folder-scoped panel**: nearest `todo.md` from the active note's folder up to
  the vault root; friendly placeholder + "Create todo.md" when none exists.
- **Render**: native checkbox, priority badge, `+project`/`@context` chips,
  overdue/today `due:` highlighting, clickable `[[wikilinks]]`.
- **Sort**: open above done; open by priority → due → creation date.
- **Toggle "Show completed" / "Show deferred"** (`t:` in the future is hidden by
  default).
- **Toggle done** writes back inline: stamps completion date and moves a
  priority to `pri:` (and restores it on un-completing). Writes are atomic
  (`Vault.process`) and refuse to overwrite a line that changed externally.
- **Quick-add**: Enter appends a new `- [ ]`, stamps today's date, and adds
  `+<folder>` when no project was typed (full syntax accepted).

## Build & install (dev, via symlink)

```sh
npm install
npm run build        # type-check + bundle main.js
npm test             # parser unit tests (vitest)

VAULT_PLUGINS="/path/to/Vault/.obsidian/plugins"
ln -s "$(pwd)" "$VAULT_PLUGINS/todo-md-tasks"
```

Then enable **todo.md Tasks** in Settings → Community plugins and open the panel
from the ribbon (checkmark) or the command "Open todo.md panel".

## Stretch (not yet built)

Bubble-up parent folders, a vault-wide GTD view filtered by `@context` /
`+project`, and a settings tab (colors, auto-date, auto-project, default
toggles, filename). Completed tasks stay inline in `todo.md` (no `done.md` move).

## Layout

- `src/parser.ts` — format engine (no Obsidian deps): parse / serialize /
  toggle / quick-add. `src/parser.test.ts` — unit tests.
- `main.ts` — plugin: the `ItemView` panel, file resolution, rendering, writes.
- `styles.css`, `manifest.json`, `esbuild.config.mjs`.
