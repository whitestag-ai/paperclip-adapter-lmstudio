import { describe, it, expect, vi, beforeEach } from "vitest";
import { executePaperclipTool } from "../src/server/paperclip-tools.js";

const CTX = {
  apiUrl: "http://localhost:3100",
  authToken: "test-token",
  runId: "run-1",
  agentId: "agent-1",
  companyId: "company-1",
};

describe("executePaperclipTool", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("paperclip_get_identity calls /api/agents/me", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "agent-1", name: "CEO" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await executePaperclipTool("paperclip_get_identity", {}, CTX);

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:3100/api/agents/me",
      expect.objectContaining({
        headers: expect.objectContaining({ "Authorization": "Bearer test-token" }),
      }),
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("CEO");
  });

  it("paperclip_checkout_issue includes X-Paperclip-Run-Id header", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);

    await executePaperclipTool("paperclip_checkout_issue", { issueId: "iss-1" }, CTX);

    const headers = fetchMock.mock.calls[0][1].headers;
    expect(headers["X-Paperclip-Run-Id"]).toBe("run-1");
    expect(headers["Authorization"]).toBe("Bearer test-token");
  });

  it("paperclip_update_issue sends status and comment as PATCH", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);

    await executePaperclipTool("paperclip_update_issue", {
      issueId: "iss-1",
      status: "done",
      comment: "Task completed",
    }, CTX);

    const call = fetchMock.mock.calls[0];
    expect(call[1].method).toBe("PATCH");
    const body = JSON.parse(call[1].body);
    expect(body.status).toBe("done");
    expect(body.comment).toBe("Task completed");
  });

  describe("paperclip_update_issue to blocked without blocker issues sends an unblockDescriptor", () => {
    // Upstream (ab v2026.1214) weist `blocked` ohne blockedByIssueIds und ohne
    // unblockDescriptor mit 422 ab; Agenten dürfen nur sich selbst als owner setzen.
    // Der Fork ignoriert das Feld (nicht-strenges Schema).
    async function patchFor(args: Record<string, unknown>) {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
      vi.stubGlobal("fetch", fetchMock);
      await executePaperclipTool("paperclip_update_issue", { issueId: "iss-1", ...args }, CTX);
      return JSON.parse(fetchMock.mock.calls[0][1].body);
    }

    it("uses unblockAction with the agent itself as owner", async () => {
      const body = await patchFor({ status: "blocked", unblockAction: "LM Studio wieder erreichbar", comment: "x" });
      expect(body.unblockDescriptor).toEqual({ owner: { agentId: "agent-1" }, action: "LM Studio wieder erreichbar" });
    });

    it("falls back to the comment when unblockAction is missing", async () => {
      const body = await patchFor({ status: "blocked", comment: "Tagger hat nicht gefeuert" });
      expect(body.unblockDescriptor).toEqual({ owner: { agentId: "agent-1" }, action: "Tagger hat nicht gefeuert" });
    });

    it("has a generic action when neither is given", async () => {
      const body = await patchFor({ status: "blocked" });
      expect(body.unblockDescriptor.owner).toEqual({ agentId: "agent-1" });
      expect(body.unblockDescriptor.action.length).toBeGreaterThan(0);
    });

    it("caps the action at 2000 characters", async () => {
      const body = await patchFor({ status: "blocked", comment: "y".repeat(5000) });
      expect(body.unblockDescriptor.action.length).toBe(2000);
    });

    it("leaves it out when blocker issues are given", async () => {
      const body = await patchFor({ status: "blocked", blockedByIssueIds: ["iss-2"], unblockAction: "egal" });
      expect(body.unblockDescriptor).toBeUndefined();
      expect(body.blockedByIssueIds).toEqual(["iss-2"]);
    });

    it("leaves it out for other statuses", async () => {
      const body = await patchFor({ status: "done", unblockAction: "egal" });
      expect(body.unblockDescriptor).toBeUndefined();
    });
  });

  describe("paperclip_update_issue to in_review hands the issue to a human reviewer", () => {
    function issueResponse(issue: Record<string, unknown>) {
      return { ok: true, json: async () => issue };
    }
    function patchBody(fetchMock: ReturnType<typeof vi.fn>) {
      const patchCall = fetchMock.mock.calls.find((c) => c[1]?.method === "PATCH");
      expect(patchCall).toBeDefined();
      return JSON.parse(patchCall![1].body);
    }

    it("uses an explicit assigneeUserId without looking up the issue", async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
      vi.stubGlobal("fetch", fetchMock);

      await executePaperclipTool("paperclip_update_issue", {
        issueId: "iss-1", status: "in_review", assigneeUserId: "user-x",
      }, CTX);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(patchBody(fetchMock)).toMatchObject({
        status: "in_review", assigneeUserId: "user-x", assigneeAgentId: null,
      });
    });

    it("returns the issue to its human creator when no reviewer is given", async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(issueResponse({ id: "iss-1", createdByUserId: "user-creator", assigneeUserId: null }))
        .mockResolvedValue({ ok: true, json: async () => ({}) });
      vi.stubGlobal("fetch", fetchMock);

      await executePaperclipTool("paperclip_update_issue", { issueId: "iss-1", status: "in_review" },
        { ...CTX, reviewUserId: "user-config" });

      expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:3100/api/issues/iss-1");
      expect(patchBody(fetchMock)).toMatchObject({
        status: "in_review", assigneeUserId: "user-creator", assigneeAgentId: null,
      });
    });

    it("falls back to the configured reviewUserId for issues without a human creator", async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(issueResponse({ id: "iss-1", createdByUserId: null, assigneeUserId: null }))
        .mockResolvedValue({ ok: true, json: async () => ({}) });
      vi.stubGlobal("fetch", fetchMock);

      await executePaperclipTool("paperclip_update_issue", { issueId: "iss-1", status: "in_review" },
        { ...CTX, reviewUserId: "user-config" });

      expect(patchBody(fetchMock)).toMatchObject({
        status: "in_review", assigneeUserId: "user-config", assigneeAgentId: null,
      });
    });

    it("leaves the assignee alone when no reviewer can be determined", async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(issueResponse({ id: "iss-1", createdByUserId: null, assigneeUserId: null }))
        .mockResolvedValue({ ok: true, json: async () => ({}) });
      vi.stubGlobal("fetch", fetchMock);

      await executePaperclipTool("paperclip_update_issue", { issueId: "iss-1", status: "in_review" }, CTX);

      const body = patchBody(fetchMock);
      expect(body.status).toBe("in_review");
      expect(body).not.toHaveProperty("assigneeUserId");
      expect(body).not.toHaveProperty("assigneeAgentId");
    });

    it("does not look up the issue for other statuses", async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
      vi.stubGlobal("fetch", fetchMock);

      await executePaperclipTool("paperclip_update_issue", { issueId: "iss-1", status: "done" },
        { ...CTX, reviewUserId: "user-config" });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(patchBody(fetchMock)).not.toHaveProperty("assigneeUserId");
    });
  });

  it("returns error on non-ok response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      statusText: "Conflict",
      text: async () => "Already checked out",
    }));

    const result = await executePaperclipTool("paperclip_checkout_issue", { issueId: "iss-1" }, CTX);

    expect(result.isError).toBe(true);
    expect(result.content).toContain("409");
  });

  it("returns error on network failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));

    const result = await executePaperclipTool("paperclip_get_identity", {}, CTX);

    expect(result.isError).toBe(true);
    expect(result.content).toContain("ECONNREFUSED");
  });

  it("paperclip_list_documents calls GET /api/issues/{id}/documents", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [{ key: "plan", title: "Plan" }],
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await executePaperclipTool(
      "paperclip_list_documents",
      { issueId: "iss-1" },
      CTX,
    );

    const call = fetchMock.mock.calls[0];
    expect(call[0]).toBe("http://localhost:3100/api/issues/iss-1/documents");
    expect(call[1].method).toBe("GET");
    expect(result.isError).toBe(false);
    expect(result.content).toContain("plan");
  });

  it("paperclip_put_document PUTs markdown body to /documents/{key} with run-id header", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "doc-1", key: "finanzplan", latestRevisionNumber: 1 }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await executePaperclipTool(
      "paperclip_put_document",
      {
        issueId: "iss-1",
        key: "finanzplan",
        title: "Finanzplan Q2",
        body: "# Finanzplan\n\nZahlen folgen.",
      },
      CTX,
    );

    const call = fetchMock.mock.calls[0];
    expect(call[0]).toBe("http://localhost:3100/api/issues/iss-1/documents/finanzplan");
    expect(call[1].method).toBe("PUT");
    expect(call[1].headers["X-Paperclip-Run-Id"]).toBe("run-1");
    const body = JSON.parse(call[1].body);
    expect(body.format).toBe("markdown");
    expect(body.body).toContain("Finanzplan");
    expect(body.title).toBe("Finanzplan Q2");
    expect(result.isError).toBe(false);
    expect(result.content).toContain("finanzplan");
  });

  it("paperclip_put_document defaults format to markdown when omitted", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "doc-1", key: "analyse" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await executePaperclipTool(
      "paperclip_put_document",
      { issueId: "iss-1", key: "analyse", body: "## Ergebnis" },
      CTX,
    );

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.format).toBe("markdown");
  });

  it("paperclip_put_document forwards baseRevisionId for optimistic concurrency", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "doc-1", key: "plan", latestRevisionNumber: 2 }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await executePaperclipTool(
      "paperclip_put_document",
      {
        issueId: "iss-1",
        key: "plan",
        body: "v2",
        baseRevisionId: "11111111-1111-1111-1111-111111111111",
      },
      CTX,
    );

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.baseRevisionId).toBe("11111111-1111-1111-1111-111111111111");
  });
});
