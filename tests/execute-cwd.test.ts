import { describe, it, expect } from "vitest";
import { resolveRunCwd } from "../src/server/execute.js";

describe("resolveRunCwd", () => {
  const ws = { paperclipWorkspace: { cwd: "/ws/agent", agentHome: "/home/agent" } };

  it("nimmt den Workspace aus paperclipWorkspace.cwd", () => {
    expect(resolveRunCwd(ws, {})).toBe("/ws/agent");
  });

  it("context.cwd und config.cwd haben Vorrang", () => {
    expect(resolveRunCwd({ ...ws, cwd: "/ctx" }, { cwd: "/cfg" })).toBe("/ctx");
    expect(resolveRunCwd(ws, { cwd: "/cfg" })).toBe("/cfg");
  });

  it("ohne Workspace-cwd das Agenten-Home", () => {
    expect(resolveRunCwd({ paperclipWorkspace: { agentHome: "/home/agent" } }, {})).toBe("/home/agent");
  });

  it("nur ganz ohne Angaben das Prozessverzeichnis", () => {
    expect(resolveRunCwd({}, {})).toBe(process.cwd());
  });
});
