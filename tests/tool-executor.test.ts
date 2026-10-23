import { describe, it, expect, vi } from "vitest";
import { dispatchTool } from "../src/server/tool-executor.js";
import { McpRegistry } from "../src/server/mcp-client.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

describe("dispatchTool", () => {
  it("routes paperclip_* tools to paperclip-tools handler", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "agent-1", name: "CEO" }),
    }));

    const result = await dispatchTool({
      name: "paperclip_get_identity",
      args: {},
      cwd: "/tmp",
      paperclipCtx: {
        apiUrl: "http://localhost:3100",
        authToken: "t",
        runId: "r",
        agentId: "a",
        companyId: "c",
      },
    });

    expect(result.isError).toBe(false);
    expect(result.content).toContain("CEO");
  });

  it("routes fs_* tools to fs-tools handler", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "dispatch-test-"));
    try {
      const result = await dispatchTool({
        name: "fs_write_file",
        args: { path: "a.txt", content: "hello" },
        cwd,
        paperclipCtx: {
          apiUrl: "", authToken: "", runId: "", agentId: "", companyId: "",
        },
      });
      expect(result.isError).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  // Skripte wie send-walter-deliverable.sh lesen PAPERCLIP_API_KEY aus der
  // Umgebung — claude_local setzt sie, shell_exec hier tat es nicht.
  it("passes the run's Paperclip credentials to shell_exec", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "dispatch-env-test-"));
    try {
      const result = await dispatchTool({
        name: "shell_exec",
        args: {
          command:
            'echo "key=$PAPERCLIP_API_KEY url=$PAPERCLIP_API_URL run=$PAPERCLIP_RUN_ID agent=$PAPERCLIP_AGENT_ID company=$PAPERCLIP_COMPANY_ID"',
        },
        cwd,
        paperclipCtx: {
          apiUrl: "http://localhost:3100",
          authToken: "tok-123",
          runId: "run-1",
          agentId: "agent-1",
          companyId: "company-1",
        },
      });
      expect(result.isError).toBe(false);
      expect(result.content).toBe(
        "key=tok-123 url=http://localhost:3100 run=run-1 agent=agent-1 company=company-1",
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("does not export empty Paperclip credentials to shell_exec", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "dispatch-env-test-"));
    try {
      const result = await dispatchTool({
        name: "shell_exec",
        args: { command: 'echo "set=${PAPERCLIP_API_KEY+yes}"' },
        cwd,
        paperclipCtx: {
          apiUrl: "", authToken: "", runId: "", agentId: "", companyId: "",
        },
      });
      expect(result.content).toBe("set=");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("returns error for unknown tool", async () => {
    const result = await dispatchTool({
      name: "unknown_tool",
      args: {},
      cwd: "/tmp",
      paperclipCtx: {
        apiUrl: "", authToken: "", runId: "", agentId: "", companyId: "",
      },
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Unknown tool");
  });
});

describe("dispatchTool skill_read routing", () => {
  const skills = [
    { key: "paperclipai/paperclip/doc-maintenance", runtimeName: "doc-maintenance", description: "Detect drift.", content: "# Doc Maintenance\nFull instructions." },
  ];

  it("returns the full SKILL.md body for a known skill name", async () => {
    const result = await dispatchTool({
      name: "skill_read",
      args: { name: "doc-maintenance" },
      cwd: "/tmp",
      paperclipCtx: {} as never,
      skills,
    });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Full instructions.");
  });

  it("returns an error for an unknown skill name", async () => {
    const result = await dispatchTool({
      name: "skill_read",
      args: { name: "does-not-exist" },
      cwd: "/tmp",
      paperclipCtx: {} as never,
      skills,
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("does-not-exist");
  });

  it("errors cleanly when no skills are available", async () => {
    const result = await dispatchTool({
      name: "skill_read",
      args: { name: "doc-maintenance" },
      cwd: "/tmp",
      paperclipCtx: {} as never,
    });
    expect(result.isError).toBe(true);
  });
});

describe("dispatchTool MCP routing", () => {
  it("routes mcp__ tools to the registry", async () => {
    const registry = { has: () => true, call: vi.fn().mockResolvedValue({ content: "ok", isError: false }) } as unknown as McpRegistry;
    const result = await dispatchTool({
      name: "mcp__paperclip-health__get_daily",
      args: { date: "2026-05-22" },
      cwd: "/tmp",
      paperclipCtx: {} as never,
      mcpRegistry: registry,
      mcpCallTimeoutMs: 30000,
    });
    expect(result).toEqual({ content: "ok", isError: false });
    expect(registry.call).toHaveBeenCalledWith(
      "mcp__paperclip-health__get_daily",
      { date: "2026-05-22" },
      30000,
    );
  });

  it("returns unknown-tool error for mcp__ names when no registry given", async () => {
    const result = await dispatchTool({
      name: "mcp__x__y",
      args: {},
      cwd: "/tmp",
      paperclipCtx: {} as never,
    });
    expect(result.isError).toBe(true);
  });
});
