import { readFile, writeFile, readdir, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { safePath } from "./path-safety.js";

export interface ToolResult {
  content: string;
  isError: boolean;
}

function globToRegex(pattern: string): RegExp {
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "*" && pattern[i + 1] === "*") {
      regex += "(?:.*/)?";
      i += 2;
      if (pattern[i] === "/") i++;
    } else if (c === "*") {
      regex += "[^/]*";
      i++;
    } else if (c === "?") {
      regex += "[^/]";
      i++;
    } else if (".+^$(){}|[]\\".includes(c)) {
      regex += "\\" + c;
      i++;
    } else {
      regex += c;
      i++;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

async function* walkFiles(dir: string, relativeFrom: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(full, relativeFrom);
    } else if (entry.isFile()) {
      yield path.relative(relativeFrom, full);
    }
  }
}

async function readFileHandler(args: Record<string, unknown>, cwd: string, allowedWriteRoots: string[]): Promise<ToolResult> {
  const targetPath = safePath(cwd, String(args.path), allowedWriteRoots);
  const content = await readFile(targetPath, "utf-8");

  let lines = content.split("\n");
  const offset = typeof args.offset === "number" ? Math.max(0, args.offset - 1) : 0;
  const limit = typeof args.limit === "number" ? args.limit : lines.length;
  lines = lines.slice(offset, offset + limit);

  return { content: lines.join("\n"), isError: false };
}

async function writeFileHandler(args: Record<string, unknown>, cwd: string, allowedWriteRoots: string[]): Promise<ToolResult> {
  const targetPath = safePath(cwd, String(args.path), allowedWriteRoots);
  await mkdir(path.dirname(targetPath), { recursive: true });
  const content = String(args.content);
  await writeFile(targetPath, content, "utf-8");
  const size = Buffer.byteLength(content, "utf-8");
  return { content: `File written: ${args.path} (${size} bytes)`, isError: false };
}

/**
 * Gezielte Ersetzung statt Neuschreiben. Ohne dieses Werkzeug musste ein Agent
 * fuer jede kleine Korrektur die ganze Datei als Werkzeug-Argument ausgeben —
 * bei einem 41-KB-Kurs rund 12k Ausgabe-Tokens und knapp zwei Minuten je
 * Durchgang, die zudem den Kontext fuellten.
 */
async function editFileHandler(args: Record<string, unknown>, cwd: string, allowedWriteRoots: string[]): Promise<ToolResult> {
  const targetPath = safePath(cwd, String(args.path), allowedWriteRoots);
  const oldString = String(args.old_string ?? "");
  const newString = String(args.new_string ?? "");
  if (!oldString) {
    return { content: "old_string must not be empty. Use fs_write_file to create a file.", isError: true };
  }
  const content = await readFile(targetPath, "utf-8");
  const count = content.split(oldString).length - 1;
  if (count === 0) {
    return {
      content: `old_string not found in ${args.path}. Read the current text with fs_read_file and copy it exactly, including whitespace.`,
      isError: true,
    };
  }
  if (count > 1 && args.replace_all !== true) {
    return {
      content: `old_string occurs ${count} times in ${args.path}. Add surrounding text to make it unique, or set replace_all: true.`,
      isError: true,
    };
  }
  // split/join statt replace(): new_string bleibt woertlich, auch mit "$&" oder "$1".
  await writeFile(targetPath, content.split(oldString).join(newString), "utf-8");
  return { content: `File edited: ${args.path} (${count} replacement${count === 1 ? "" : "s"})`, isError: false };
}

async function listDirectoryHandler(args: Record<string, unknown>, cwd: string, allowedWriteRoots: string[]): Promise<ToolResult> {
  const targetPath = safePath(cwd, String(args.path ?? "."), allowedWriteRoots);
  const entries = await readdir(targetPath, { withFileTypes: true });
  const lines = entries.map((e) => {
    const suffix = e.isDirectory() ? "/" : "";
    return `${e.name}${suffix}`;
  });
  return { content: lines.join("\n"), isError: false };
}

async function globHandler(args: Record<string, unknown>, cwd: string, allowedWriteRoots: string[]): Promise<ToolResult> {
  const basePath = safePath(cwd, String(args.path ?? "."), allowedWriteRoots);
  const pattern = String(args.pattern);
  const regex = globToRegex(pattern);
  const matches: string[] = [];
  for await (const entry of walkFiles(basePath, basePath)) {
    const normalised = entry.split(path.sep).join("/");
    if (regex.test(normalised)) {
      matches.push(normalised);
    }
  }
  return { content: matches.join("\n"), isError: false };
}

async function grepHandler(args: Record<string, unknown>, cwd: string, allowedWriteRoots: string[]): Promise<ToolResult> {
  const basePath = safePath(cwd, String(args.path ?? "."), allowedWriteRoots);
  const pattern = String(args.pattern);
  const globFilter = args.glob ? String(args.glob) : "**/*";
  const regex = new RegExp(pattern);
  const globRegex = globToRegex(globFilter);

  const results: string[] = [];
  // Eine einzelne Datei als path: readdir wuerde mit ENOTDIR scheitern, und der
  // Agent wich dann auf shell_exec + grep aus — eine verschenkte Runde.
  if ((await stat(basePath)).isFile()) {
    const lines = (await readFile(basePath, "utf-8")).split("\n");
    lines.forEach((line, i) => {
      if (regex.test(line)) results.push(`${String(args.path)}:${i + 1}: ${line}`);
    });
    return { content: results.join("\n") || "(no matches)", isError: false };
  }
  for await (const entry of walkFiles(basePath, basePath)) {
    const normalised = entry.split(path.sep).join("/");
    if (!globRegex.test(normalised)) continue;
    const fullPath = safePath(basePath, entry, allowedWriteRoots);
    try {
      const content = await readFile(fullPath, "utf-8");
      const lines = content.split("\n");
      lines.forEach((line, i) => {
        if (regex.test(line)) {
          results.push(`${normalised}:${i + 1}: ${line}`);
        }
      });
    } catch {
      // Skip unreadable files (binary, permission denied, etc.)
    }
  }

  return { content: results.join("\n") || "(no matches)", isError: false };
}

export async function executeFsTool(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  allowedWriteRoots: string[] = [],
): Promise<ToolResult> {
  try {
    switch (name) {
      case "fs_read_file": return await readFileHandler(args, cwd, allowedWriteRoots);
      case "fs_write_file": return await writeFileHandler(args, cwd, allowedWriteRoots);
      case "fs_edit_file": return await editFileHandler(args, cwd, allowedWriteRoots);
      case "fs_list_directory": return await listDirectoryHandler(args, cwd, allowedWriteRoots);
      case "fs_glob": return await globHandler(args, cwd, allowedWriteRoots);
      case "fs_grep": return await grepHandler(args, cwd, allowedWriteRoots);
      default:
        return { content: `Unknown fs tool: ${name}`, isError: true };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { content: msg, isError: true };
  }
}
