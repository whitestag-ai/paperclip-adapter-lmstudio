export interface PaperclipContext {
  apiUrl: string;
  authToken: string;
  runId: string;
  agentId: string;
  companyId: string;
  /** Board user who reviews `in_review` hand-offs when the issue has no human creator. */
  reviewUserId?: string;
}

/**
 * Paperclip only accepts an agent's move to `in_review` with a real review path.
 * Local models cannot know user ids, so the adapter supplies the human reviewer:
 * the explicit `assigneeUserId`, else the issue's human creator, else the configured
 * `reviewUserId`. Without any of them the request goes out unchanged and the
 * server's 422 explains the missing review path.
 */
async function resolveReviewUserId(
  issueId: string,
  args: Record<string, unknown>,
  ctx: PaperclipContext,
): Promise<string | null> {
  const explicit = typeof args.assigneeUserId === "string" ? args.assigneeUserId.trim() : "";
  if (explicit) return explicit;

  const lookup = await callApi("GET", `/api/issues/${issueId}`, ctx);
  if (!lookup.isError) {
    try {
      const issue = JSON.parse(lookup.content) as { createdByUserId?: unknown; assigneeUserId?: unknown };
      if (typeof issue.assigneeUserId === "string" && issue.assigneeUserId) return null;
      if (typeof issue.createdByUserId === "string" && issue.createdByUserId) return issue.createdByUserId;
    } catch {
      // fall through to the configured reviewer
    }
  }
  return ctx.reviewUserId?.trim() || null;
}

export interface ToolResult {
  content: string;
  isError: boolean;
}

async function callApi(
  method: string,
  path: string,
  ctx: PaperclipContext,
  body?: unknown,
): Promise<ToolResult> {
  try {
    const headers: Record<string, string> = {
      "Authorization": `Bearer ${ctx.authToken}`,
      "Content-Type": "application/json",
    };
    if (method !== "GET") {
      headers["X-Paperclip-Run-Id"] = ctx.runId;
    }

    const response = await fetch(`${ctx.apiUrl}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => response.statusText);
      return { content: `HTTP ${response.status}: ${errText}`, isError: true };
    }

    const data = await response.json();
    return { content: JSON.stringify(data), isError: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { content: `Network error: ${msg}`, isError: true };
  }
}

export async function executePaperclipTool(
  name: string,
  args: Record<string, unknown>,
  ctx: PaperclipContext,
): Promise<ToolResult> {
  switch (name) {
    case "paperclip_get_identity":
      return callApi("GET", "/api/agents/me", ctx);

    case "paperclip_get_inbox":
      return callApi("GET", "/api/agents/me/inbox-lite", ctx);

    case "paperclip_checkout_issue": {
      const issueId = String(args.issueId);
      const expectedStatuses = Array.isArray(args.expectedStatuses)
        ? args.expectedStatuses
        : ["todo", "backlog", "blocked", "in_review"];
      return callApi("POST", `/api/issues/${issueId}/checkout`, ctx, {
        agentId: ctx.agentId,
        expectedStatuses,
      });
    }

    case "paperclip_update_issue": {
      const issueId = String(args.issueId);
      const body: Record<string, unknown> = {};
      if (args.status) body.status = args.status;
      if (args.comment) body.comment = args.comment;
      if (args.priority) body.priority = args.priority;
      if (args.title) body.title = args.title;
      if (args.description) body.description = args.description;
      if (Array.isArray(args.blockedByIssueIds)) {
        body.blockedByIssueIds = args.blockedByIssueIds.map(String);
      }
      // Upstream (ab v2026.1214) lehnt `blocked` ohne Blocker-Issue und ohne
      // unblockDescriptor mit 422 ab; ein Agent darf nur sich selbst als owner
      // nennen. Fehlt unblockAction, traegt der Kommentar die Bedingung. Der
      // Fork ignoriert das Feld.
      const hasBlockerIssues = Array.isArray(args.blockedByIssueIds) && args.blockedByIssueIds.length > 0;
      if (args.status === "blocked" && !hasBlockerIssues) {
        const action =
          String(args.unblockAction ?? "").trim() ||
          String(args.comment ?? "").trim() ||
          "Blocker klären und Arbeit fortsetzen (Grund siehe Kommentarverlauf).";
        body.unblockDescriptor = { owner: { agentId: ctx.agentId }, action: action.slice(0, 2000) };
      }
      if (args.status === "in_review") {
        const reviewUserId = await resolveReviewUserId(issueId, args, ctx);
        if (reviewUserId) {
          body.assigneeUserId = reviewUserId;
          body.assigneeAgentId = null;
        }
      }
      return callApi("PATCH", `/api/issues/${issueId}`, ctx, body);
    }

    case "paperclip_add_comment": {
      const issueId = String(args.issueId);
      return callApi("POST", `/api/issues/${issueId}/comments`, ctx, {
        body: String(args.body),
      });
    }

    case "paperclip_get_issue_context": {
      const issueId = String(args.issueId);
      return callApi("GET", `/api/issues/${issueId}/heartbeat-context`, ctx);
    }

    case "paperclip_get_comments": {
      const issueId = String(args.issueId);
      return callApi("GET", `/api/issues/${issueId}/comments`, ctx);
    }

    case "paperclip_create_subtask": {
      const body: Record<string, unknown> = {
        title: String(args.title),
        description: args.description ? String(args.description) : undefined,
        parentId: String(args.parentId),
        assigneeAgentId: args.assigneeAgentId ? String(args.assigneeAgentId) : undefined,
        priority: args.priority ? String(args.priority) : "medium",
        status: args.status ? String(args.status) : "todo",
      };
      if (Array.isArray(args.blockedByIssueIds)) {
        body.blockedByIssueIds = args.blockedByIssueIds.map(String);
      }
      return callApi("POST", `/api/companies/${ctx.companyId}/issues`, ctx, body);
    }

    case "paperclip_list_documents": {
      const issueId = String(args.issueId);
      return callApi("GET", `/api/issues/${issueId}/documents`, ctx);
    }

    case "paperclip_put_document": {
      const issueId = String(args.issueId);
      const key = String(args.key).trim().toLowerCase();
      const body: Record<string, unknown> = {
        format: args.format ? String(args.format) : "markdown",
        body: String(args.body ?? ""),
      };
      if (args.title !== undefined && args.title !== null) body.title = String(args.title);
      if (args.changeSummary) body.changeSummary = String(args.changeSummary);
      if (args.baseRevisionId) body.baseRevisionId = String(args.baseRevisionId);
      return callApi("PUT", `/api/issues/${issueId}/documents/${key}`, ctx, body);
    }

    default:
      return { content: `Unknown Paperclip tool: ${name}`, isError: true };
  }
}
