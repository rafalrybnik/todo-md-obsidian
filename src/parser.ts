/**
 * todo.md line parser — a faithful TypeScript port of the tuxemdo / todo.txt-cli
 * `todo.md` grammar. No Obsidian imports, so it runs in plain Node for tests.
 *
 * Grammar (everything after the checkbox is the todo.txt grammar, unchanged):
 *   <indent>- [ ] [(A) ] [created ] <description>
 *   <indent>- [x] [completed ] [created ] <description>
 * where description may contain, anywhere and repeatedly, `+project`,
 * `@context`, and `key:value` tokens (due/t/rec/pri and any other key).
 *
 * A line is a task ONLY if it begins (after optional indentation) with a GFM
 * checkbox `- [ ] ` / `- [x] `. Headings, prose and blank lines are not tasks
 * and are left untouched.
 */

export interface Task {
  /** The exact source line, including indentation. */
  raw: string;
  /** Leading whitespace (tabs/spaces) — the nesting indent. */
  indent: string;
  /** 0-based line index within the file. */
  lineNo: number;
  done: boolean;
  /** Uppercase 'A'..'Z', or null. */
  priority: string | null;
  /** `YYYY-MM-DD` or null. */
  createdDate: string | null;
  /** `YYYY-MM-DD` or null (only meaningful when done). */
  completedDate: string | null;
  /**
   * The text after the checkbox/priority/dates, verbatim and still containing
   * the inline `+project`/`@context`/`key:value` tokens. Used to re-serialize
   * losslessly.
   */
  body: string;
  /** Human description: `body` with project/context/kv tokens removed. */
  description: string;
  projects: string[];
  contexts: string[];
  /** All `key:value` pairs (first wins per key), e.g. due, t, rec, pri. */
  kv: Record<string, string>;
}

const TASK_RE = /^(\s*)- \[([ xX])\](?: (.*))?$/;
const KEY_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** True for a well-formed `YYYY-MM-DD` with month 01-12 and day 01-31. */
export function isIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const month = Number(s.slice(5, 7));
  const day = Number(s.slice(8, 10));
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

function trimStart(s: string): string {
  return s.replace(/^[ \t]+/, "");
}

/** Consume a leading `YYYY-MM-DD` token (followed by whitespace or EOL). */
function takeDate(s: string): { date: string; rest: string } | null {
  if (s.length < 10) return null;
  const cand = s.slice(0, 10);
  if (!isIsoDate(cand)) return null;
  if (s.length === 10) return { date: cand, rest: "" };
  const c = s[10];
  if (c === " " || c === "\t") return { date: cand, rest: trimStart(s.slice(11)) };
  return null;
}

/** Consume a leading `(A)` priority token (followed by whitespace). */
function takePriority(s: string): { char: string; rest: string } | null {
  const m = /^\(([A-Z])\)[ \t]/.exec(s);
  if (!m) return null;
  return { char: m[1], rest: trimStart(s.slice(m[0].length)) };
}

function isValidKey(k: string): boolean {
  return KEY_RE.test(k);
}

/** Whether a whitespace-delimited token is a `+project`/`@context`/`key:value`. */
function isMetaToken(tok: string): boolean {
  if (tok.startsWith("+") && tok.length > 1) return true;
  if (tok.startsWith("@") && tok.length > 1) return true;
  const i = tok.indexOf(":");
  if (i > 0) {
    const k = tok.slice(0, i);
    const v = tok.slice(i + 1);
    if (v.length > 0 && isValidKey(k)) return true;
  }
  return false;
}

function scanTokens(body: string): {
  projects: string[];
  contexts: string[];
  kv: Record<string, string>;
} {
  const projects: string[] = [];
  const contexts: string[] = [];
  const kv: Record<string, string> = {};
  for (const tok of body.split(/\s+/).filter((t) => t.length > 0)) {
    if (tok.startsWith("+") && tok.length > 1) {
      projects.push(tok.slice(1));
    } else if (tok.startsWith("@") && tok.length > 1) {
      contexts.push(tok.slice(1));
    } else {
      const i = tok.indexOf(":");
      if (i > 0) {
        const k = tok.slice(0, i);
        const v = tok.slice(i + 1);
        if (v.length > 0 && isValidKey(k) && !(k in kv)) kv[k] = v;
      }
    }
  }
  return { projects, contexts, kv };
}

/** `body` with all meta tokens removed and whitespace collapsed to spaces. */
function stripTokens(body: string): string {
  return body
    .split(/\s+/)
    .filter((tok) => tok.length > 0 && !isMetaToken(tok))
    .join(" ");
}

/**
 * Parse one line into a {@link Task}, or `null` if the line is not a task
 * (heading, prose, blank, or a `- [ ]` without the required trailing space).
 */
export function parseLine(raw: string, lineNo: number): Task | null {
  const m = TASK_RE.exec(raw);
  if (!m) return null;

  const indent = m[1];
  const done = m[2].toLowerCase() === "x";
  let rest = trimStart(m[3] ?? "");

  let completedDate: string | null = null;
  let createdDate: string | null = null;
  let priority: string | null = null;

  if (done) {
    const d = takeDate(rest);
    if (d) {
      completedDate = d.date;
      rest = d.rest;
    }
  }
  const p = takePriority(rest);
  if (p) {
    priority = p.char;
    rest = p.rest;
  }
  const c = takeDate(rest);
  if (c) {
    createdDate = c.date;
    rest = c.rest;
  }

  const body = rest;
  const { projects, contexts, kv } = scanTokens(body);
  return {
    raw,
    indent,
    lineNo,
    done,
    priority,
    createdDate,
    completedDate,
    body,
    description: stripTokens(body),
    projects,
    contexts,
    kv,
  };
}

/** Parse every task line in a file body (non-task lines are skipped). */
export function parseFile(text: string): Task[] {
  const out: Task[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const t = parseLine(lines[i], i);
    if (t) out.push(t);
  }
  return out;
}

/**
 * Serialize a task back to a canonical line. For a canonical input,
 * `serialize(parseLine(line)) === line` (round-trip stable). Field order:
 * open → `- [ ] (pri) created body`; done → `- [x] completed created body`.
 */
export function serialize(t: Task): string {
  let out = t.indent + (t.done ? "- [x] " : "- [ ] ");
  if (t.done) {
    if (t.completedDate) out += t.completedDate + " ";
    if (t.createdDate) out += t.createdDate + " ";
  } else {
    if (t.priority) out += `(${t.priority}) `;
    if (t.createdDate) out += t.createdDate + " ";
  }
  out += t.body;
  return out.replace(/[ \t]+$/, "");
}

/** Re-derive all fields from a mutated task by serializing and re-parsing. */
function rebuild(t: Task): Task {
  return parseLine(serialize(t), t.lineNo) as Task;
}

function appendBodyToken(body: string, token: string): string {
  return body.length > 0 ? `${body} ${token}` : token;
}

function removeBodyKey(body: string, key: string): string {
  return body
    .split(/\s+/)
    .filter((tok) => tok.length > 0 && !tok.startsWith(`${key}:`))
    .join(" ");
}

/**
 * Toggle completion, applying the todo.md rules:
 * - open → done: stamp `completedDate = today`, keep `createdDate`, and move a
 *   priority `(A)` to a trailing `pri:A` (priority may not sit after `[x]`).
 * - done → open: drop `completedDate` and restore `(A)` from `pri:A`.
 */
export function toggleDone(t: Task, today: string): Task {
  if (!t.done) {
    let body = t.body;
    if (t.priority) body = appendBodyToken(body, `pri:${t.priority}`);
    return rebuild({
      ...t,
      done: true,
      completedDate: today,
      priority: null,
      body,
    });
  }
  let body = t.body;
  let priority: string | null = null;
  const pri = t.kv["pri"];
  if (pri && /^[A-Z]$/.test(pri)) {
    priority = pri;
    body = removeBodyKey(body, "pri");
  }
  return rebuild({
    ...t,
    done: false,
    completedDate: null,
    priority,
    body,
  });
}

/**
 * Build a new open task line from free text typed in the quick-add box. The
 * text may already contain `(A)`, `@ctx`, `due:` etc. — it is parsed, given a
 * creation date, and tagged with `+project` if it has none.
 */
export function buildNewTaskLine(
  text: string,
  defaultProject: string,
  today: string,
): string {
  const trimmed = text.trim();
  let t = parseLine(`- [ ] ${trimmed}`, 0);
  if (!t) {
    // `trimmed` was empty or only-whitespace; create a placeholder body.
    t = parseLine(`- [ ] ${trimmed || "task"}`, 0) as Task;
  }
  let body = t.body;
  if (t.projects.length === 0 && defaultProject) {
    body = appendBodyToken(body, `+${defaultProject}`);
  }
  return serialize(
    rebuild({
      ...t,
      createdDate: t.createdDate ?? today,
      body,
    }),
  );
}
