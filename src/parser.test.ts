import { describe, expect, it } from "vitest";
import {
  buildNewTaskLine,
  isIsoDate,
  parseFile,
  parseLine,
  serialize,
  toggleDone,
} from "./parser";

describe("parseLine — task detection", () => {
  it("rejects non-task lines", () => {
    expect(parseLine("# Heading", 0)).toBeNull();
    expect(parseLine("", 0)).toBeNull();
    expect(parseLine("just prose", 0)).toBeNull();
    expect(parseLine("- not a checkbox", 0)).toBeNull();
    // No space after the marker is not a task (matches tuxemdo).
    expect(parseLine("- [ ]foo", 0)).toBeNull();
  });

  it("accepts open and done markers, incl. uppercase X and empty body", () => {
    expect(parseLine("- [ ] a", 0)?.done).toBe(false);
    expect(parseLine("- [x] a", 0)?.done).toBe(true);
    expect(parseLine("- [X] a", 0)?.done).toBe(true);
    expect(parseLine("- [ ]", 0)?.description).toBe("");
  });

  it("captures indentation for nested checklist items", () => {
    expect(parseLine("\t- [ ] child", 0)?.indent).toBe("\t");
    expect(parseLine("    - [ ] child", 0)?.indent).toBe("    ");
    expect(parseLine("- [ ] top", 0)?.indent).toBe("");
  });
});

describe("parseLine — fields", () => {
  it("parses an open task with priority, date, project, context, due", () => {
    const t = parseLine("- [ ] (A) 2026-04-28 Call dentist @phone +health due:2026-05-08", 3)!;
    expect(t.done).toBe(false);
    expect(t.priority).toBe("A");
    expect(t.createdDate).toBe("2026-04-28");
    expect(t.completedDate).toBeNull();
    expect(t.projects).toEqual(["health"]);
    expect(t.contexts).toEqual(["phone"]);
    expect(t.kv.due).toBe("2026-05-08");
    expect(t.description).toBe("Call dentist");
    expect(t.lineNo).toBe(3);
  });

  it("parses a done task: completed date then created date", () => {
    const t = parseLine("- [x] 2026-05-05 2026-05-01 Submit report +work", 0)!;
    expect(t.done).toBe(true);
    expect(t.completedDate).toBe("2026-05-05");
    expect(t.createdDate).toBe("2026-05-01");
    expect(t.projects).toEqual(["work"]);
    expect(t.description).toBe("Submit report");
  });

  it("parses arbitrary key:value, including t / rec / pri", () => {
    const t = parseLine("- [ ] Pay rent due:2026-06-01 t:2026-08-01 rec:+1m id:abc-1", 0)!;
    expect(t.kv).toEqual({
      due: "2026-06-01",
      t: "2026-08-01",
      rec: "+1m",
      id: "abc-1",
    });
    expect(t.description).toBe("Pay rent");
  });

  it("does not treat time-like or wikilink tokens as key:value", () => {
    const t = parseLine("- [ ] meet 12:30 about [[Project Notes]]", 0)!;
    expect(t.kv).toEqual({});
    expect(t.description).toBe("meet 12:30 about [[Project Notes]]");
  });
});

describe("isIsoDate", () => {
  it("validates shape and ranges", () => {
    expect(isIsoDate("2026-05-08")).toBe(true);
    expect(isIsoDate("2026-13-01")).toBe(false);
    expect(isIsoDate("2026-05-32")).toBe(false);
    expect(isIsoDate("2026-5-8")).toBe(false);
  });
});

describe("serialize — round-trip stability", () => {
  const canonical = [
    "- [ ] (A) 2026-04-30 Call Mom +Family @phone due:2026-05-01",
    "- [x] 2026-05-20 2026-04-30 Call Mom +Family @phone pri:A",
    "- [ ] 2026-05-09 Pay rent due:2026-05-15 rec:+1m +finance @home",
    "- [ ] plain task no metadata",
    "- [x] 2026-05-05 done without created date",
    "\t- [ ] (B) 2026-01-02 nested child @ctx",
    "- [ ] task with [[Wikilink]] and NBSP and ąćęł",
  ];
  for (const line of canonical) {
    it(`round-trips: ${JSON.stringify(line)}`, () => {
      expect(serialize(parseLine(line, 0)!)).toBe(line);
    });
  }

  it("round-trips a whole file, leaving non-task lines for the caller", () => {
    const tasks = parseFile(canonical.join("\n"));
    expect(tasks).toHaveLength(canonical.length);
    expect(tasks.map((t) => serialize(t))).toEqual(canonical);
  });
});

describe("toggleDone", () => {
  it("open → done stamps completion and moves priority to pri:", () => {
    const t = parseLine("- [ ] (A) 2026-04-30 Call Mom +Family @phone", 0)!;
    const done = toggleDone(t, "2026-05-20");
    expect(done.done).toBe(true);
    expect(done.completedDate).toBe("2026-05-20");
    expect(done.createdDate).toBe("2026-04-30");
    expect(done.priority).toBeNull();
    expect(done.kv.pri).toBe("A");
    expect(serialize(done)).toBe(
      "- [x] 2026-05-20 2026-04-30 Call Mom +Family @phone pri:A",
    );
  });

  it("done → open drops completion and restores the priority", () => {
    const t = parseLine("- [x] 2026-05-20 2026-04-30 Call Mom +Family @phone pri:A", 0)!;
    const open = toggleDone(t, "2026-05-21");
    expect(open.done).toBe(false);
    expect(open.completedDate).toBeNull();
    expect(open.priority).toBe("A");
    expect(open.kv.pri).toBeUndefined();
    expect(serialize(open)).toBe("- [ ] (A) 2026-04-30 Call Mom +Family @phone");
  });

  it("open → done without a creation date stamps only the completion date", () => {
    const t = parseLine("- [ ] buy milk +groceries", 0)!;
    const done = toggleDone(t, "2026-06-23");
    expect(serialize(done)).toBe("- [x] 2026-06-23 buy milk +groceries");
  });
});

describe("buildNewTaskLine (quick-add)", () => {
  it("stamps today and auto-adds the folder project when none is present", () => {
    expect(buildNewTaskLine("call the bank @phone", "01-projects", "2026-06-23")).toBe(
      "- [ ] 2026-06-23 call the bank @phone +01-projects",
    );
  });

  it("keeps a user-typed project and parses full syntax", () => {
    expect(buildNewTaskLine("(A) ship it +web due:2026-07-01", "area", "2026-06-23")).toBe(
      "- [ ] (A) 2026-06-23 ship it +web due:2026-07-01",
    );
  });
});
