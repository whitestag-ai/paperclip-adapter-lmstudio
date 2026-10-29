import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { executeFsTool } from "../src/server/fs-tools.js";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

describe("executeFsTool", () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(path.join(tmpdir(), "fs-tools-test-"));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("fs_write_file writes content and fs_read_file reads it back", async () => {
    const writeResult = await executeFsTool("fs_write_file", {
      path: "hello.txt",
      content: "Hello, World!",
    }, cwd);
    expect(writeResult.isError).toBe(false);

    const readResult = await executeFsTool("fs_read_file", { path: "hello.txt" }, cwd);
    expect(readResult.isError).toBe(false);
    expect(readResult.content).toContain("Hello, World!");
  });

  it("fs_list_directory lists entries", async () => {
    writeFileSync(path.join(cwd, "a.txt"), "a");
    writeFileSync(path.join(cwd, "b.txt"), "b");

    const result = await executeFsTool("fs_list_directory", { path: "." }, cwd);
    expect(result.isError).toBe(false);
    expect(result.content).toContain("a.txt");
    expect(result.content).toContain("b.txt");
  });

  it("fs_glob finds matching files", async () => {
    mkdirSync(path.join(cwd, "src"));
    writeFileSync(path.join(cwd, "src", "main.ts"), "");
    writeFileSync(path.join(cwd, "src", "util.ts"), "");
    writeFileSync(path.join(cwd, "readme.md"), "");

    const result = await executeFsTool("fs_glob", { pattern: "**/*.ts" }, cwd);
    expect(result.isError).toBe(false);
    expect(result.content).toContain("main.ts");
    expect(result.content).toContain("util.ts");
    expect(result.content).not.toContain("readme.md");
  });

  it("fs_grep finds pattern in files", async () => {
    writeFileSync(path.join(cwd, "note.txt"), "TODO: fix this\nDone\n");

    const result = await executeFsTool("fs_grep", {
      pattern: "TODO",
      path: ".",
    }, cwd);
    expect(result.isError).toBe(false);
    expect(result.content).toContain("TODO");
  });

  it("fs_grep accepts a single file as path", async () => {
    writeFileSync(path.join(cwd, "kurs.md"), "## Lektion 1\ntext\n## Lektion 2\n");

    const result = await executeFsTool("fs_grep", { pattern: "## Lektion", path: "kurs.md" }, cwd);
    expect(result.isError).toBe(false);
    expect(result.content).toBe("kurs.md:1: ## Lektion 1\nkurs.md:3: ## Lektion 2");
  });

  it("blocks path traversal on fs_read_file", async () => {
    const result = await executeFsTool("fs_read_file", {
      path: "../../../etc/passwd",
    }, cwd);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Path traversal blocked");
  });

  it("blocks path traversal on fs_write_file", async () => {
    const result = await executeFsTool("fs_write_file", {
      path: "../evil.txt",
      content: "x",
    }, cwd);
    expect(result.isError).toBe(true);
  });

  describe("fs_edit_file", () => {
    it("replaces a unique snippet and leaves the rest untouched", async () => {
      writeFileSync(path.join(cwd, "kurs.md"), "Titel\nlangbeschreibung: kurz\nRest\n");
      const result = await executeFsTool("fs_edit_file", {
        path: "kurs.md",
        old_string: "langbeschreibung: kurz",
        new_string: "langbeschreibung: lang genug",
      }, cwd);
      expect(result.isError).toBe(false);
      expect(readFileSync(path.join(cwd, "kurs.md"), "utf-8"))
        .toBe("Titel\nlangbeschreibung: lang genug\nRest\n");
    });

    it("refuses when the snippet is missing, without touching the file", async () => {
      writeFileSync(path.join(cwd, "a.md"), "eins\n");
      const result = await executeFsTool("fs_edit_file", {
        path: "a.md", old_string: "zwei", new_string: "drei",
      }, cwd);
      expect(result.isError).toBe(true);
      expect(result.content).toContain("not found");
      expect(readFileSync(path.join(cwd, "a.md"), "utf-8")).toBe("eins\n");
    });

    it("refuses an ambiguous snippet unless replace_all is set", async () => {
      writeFileSync(path.join(cwd, "a.md"), "x\nx\n");
      const ambiguous = await executeFsTool("fs_edit_file", {
        path: "a.md", old_string: "x", new_string: "y",
      }, cwd);
      expect(ambiguous.isError).toBe(true);
      expect(ambiguous.content).toContain("2 times");
      expect(readFileSync(path.join(cwd, "a.md"), "utf-8")).toBe("x\nx\n");

      const all = await executeFsTool("fs_edit_file", {
        path: "a.md", old_string: "x", new_string: "y", replace_all: true,
      }, cwd);
      expect(all.isError).toBe(false);
      expect(readFileSync(path.join(cwd, "a.md"), "utf-8")).toBe("y\ny\n");
    });

    it("takes new_string literally, even with $ patterns", async () => {
      writeFileSync(path.join(cwd, "a.md"), "Preis: X\n");
      await executeFsTool("fs_edit_file", {
        path: "a.md", old_string: "X", new_string: "$& und $1",
      }, cwd);
      expect(readFileSync(path.join(cwd, "a.md"), "utf-8")).toBe("Preis: $& und $1\n");
    });

    it("blocks path traversal", async () => {
      const result = await executeFsTool("fs_edit_file", {
        path: "../evil.txt", old_string: "a", new_string: "b",
      }, cwd);
      expect(result.isError).toBe(true);
    });
  });
});
