export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, unknown>;
      required?: string[];
    };
  };
}

export const PAPERCLIP_TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "paperclip_get_identity",
      description: "Get the current agent's identity, role, and chain of command.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "paperclip_get_inbox",
      description: "Get compact list of tasks assigned to this agent.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "paperclip_checkout_issue",
      description: "Claim a task for this agent. Must be called before any work.",
      parameters: {
        type: "object",
        properties: {
          issueId: { type: "string", description: "The issue UUID" },
          expectedStatuses: {
            type: "array",
            items: { type: "string" },
            description: "Expected current statuses, e.g. ['todo', 'in_review']",
          },
        },
        required: ["issueId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "paperclip_update_issue",
      description: "Update issue status, priority, blockers, or add a comment.",
      parameters: {
        type: "object",
        properties: {
          issueId: { type: "string" },
          status: {
            type: "string",
            enum: ["backlog", "todo", "in_progress", "in_review", "done", "blocked", "cancelled"],
          },
          comment: { type: "string", description: "Markdown comment" },
          priority: {
            type: "string",
            enum: ["critical", "high", "medium", "low"],
          },
          title: { type: "string" },
          description: { type: "string" },
          blockedByIssueIds: {
            type: "array",
            items: { type: "string" },
            description: "UUIDs of issues that block this one. Empty array clears blockers.",
          },
          unblockAction: {
            type: "string",
            description:
              "Only with status blocked and no blockedByIssueIds: what exactly must happen before work can " +
              "continue (e.g. 'LM Studio on 127.0.0.1:1234 reachable again'). If omitted, the comment is used.",
          },
          assigneeUserId: {
            type: "string",
            description:
              "Only with status in_review: id of the human who should review. Usually omit it — " +
              "the issue is then handed to its human creator or the configured reviewer automatically.",
          },
        },
        required: ["issueId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "paperclip_add_comment",
      description: "Add a markdown comment to an issue without changing its status.",
      parameters: {
        type: "object",
        properties: {
          issueId: { type: "string" },
          body: { type: "string", description: "Markdown comment content" },
        },
        required: ["issueId", "body"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "paperclip_get_issue_context",
      description: "Get compact issue context with ancestors and goal info (no full comment thread).",
      parameters: {
        type: "object",
        properties: {
          issueId: { type: "string" },
        },
        required: ["issueId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "paperclip_get_comments",
      description: "Fetch the full comment thread of an issue.",
      parameters: {
        type: "object",
        properties: {
          issueId: { type: "string" },
        },
        required: ["issueId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "paperclip_create_subtask",
      description: "Create a new task (issue) under a parent issue.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          description: { type: "string" },
          parentId: { type: "string", description: "Parent issue ID" },
          assigneeAgentId: { type: "string" },
          priority: {
            type: "string",
            enum: ["critical", "high", "medium", "low"],
          },
          status: {
            type: "string",
            enum: ["backlog", "todo", "in_progress"],
          },
          blockedByIssueIds: {
            type: "array",
            items: { type: "string" },
            description: "UUIDs of issues that must be done before this subtask can start. Use to chain subtasks sequentially.",
          },
        },
        required: ["title", "parentId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "paperclip_list_documents",
      description:
        "List structured issue documents for a task (each entry has key, title, latestRevisionNumber, latestRevisionId). Call this before claiming a deliverable exists.",
      parameters: {
        type: "object",
        properties: {
          issueId: { type: "string" },
        },
        required: ["issueId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "paperclip_put_document",
      description:
        "Create or update a structured issue document under a key (e.g. 'plan', 'finanzplan', 'analyse'). This is the ONLY way to attach a real deliverable artifact to an issue — comments and external vault files are NOT issue documents. For updates, pass baseRevisionId from a prior paperclip_list_documents call. Body is Markdown.",
      parameters: {
        type: "object",
        properties: {
          issueId: { type: "string", description: "Issue UUID" },
          key: {
            type: "string",
            description:
              "Document key: lowercase letters/digits/_/-, max 64 chars. E.g. 'finanzplan'.",
          },
          title: { type: "string", description: "Human-readable title" },
          body: { type: "string", description: "Markdown body of the document" },
          format: {
            type: "string",
            enum: ["markdown"],
            description: "Document format. Currently only 'markdown'. Defaults to 'markdown'.",
          },
          changeSummary: {
            type: "string",
            description: "Short summary of what changed (for revision history).",
          },
          baseRevisionId: {
            type: "string",
            description:
              "UUID of the revision this update is based on. Omit on first create.",
          },
        },
        required: ["issueId", "key", "body"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fs_read_file",
      description: "Read a file's content from the agent's working directory.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path from cwd" },
          offset: { type: "number", description: "Start line (1-indexed)" },
          limit: { type: "number", description: "Max lines to read" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fs_write_file",
      description: "Write content to a file (creates or overwrites).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path from cwd" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fs_edit_file",
      description:
        "Replace an exact snippet in an existing file. Prefer this over fs_write_file for corrections: only the changed part is sent. old_string must match exactly once (or set replace_all).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path from cwd" },
          old_string: { type: "string", description: "Exact text to replace, copied from the file" },
          new_string: { type: "string", description: "Replacement text" },
          replace_all: { type: "boolean", description: "Replace every occurrence (default false)" },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fs_list_directory",
      description: "List entries in a directory.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path (default: cwd)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fs_glob",
      description: "Find files by glob pattern (e.g. '**/*.ts').",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          path: { type: "string", description: "Base directory (default: cwd)" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fs_grep",
      description: "Search for a regex pattern in files.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regex pattern" },
          path: { type: "string", description: "File or directory to search" },
          glob: { type: "string", description: "Filter files by glob (e.g. '*.ts')" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "shell_exec",
      description: "Execute a shell command in the agent's working directory.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          timeout: { type: "number", description: "Timeout in ms (default 30000, max 120000)" },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_status",
      description: "Show git working tree status.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "git_diff",
      description: "Show git diff.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Optional ref/commit to diff against" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_commit",
      description: "Stage files and create a commit.",
      parameters: {
        type: "object",
        properties: {
          files: {
            type: "array",
            items: { type: "string" },
            description: "Files to add (relative paths)",
          },
          message: { type: "string", description: "Commit message" },
        },
        required: ["files", "message"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_log",
      description: "Show recent git commits.",
      parameters: {
        type: "object",
        properties: {
          count: { type: "number", description: "Number of commits (default 10)" },
        },
      },
    },
  },
];

/**
 * On-demand skill loader. Only offered to the model when the agent has skills
 * assigned. The system prompt lists skill names + descriptions; the model calls
 * this to pull a skill's full instructions before acting on it (progressive
 * disclosure — keeps the base prompt small for local models).
 */
export const SKILL_READ_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "skill_read",
    description:
      "Load the full instructions for one of the available skills listed in the system prompt. Call this with the skill's name before performing a task that matches that skill.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "The skill name exactly as listed under 'Available Skills'.",
        },
      },
      required: ["name"],
    },
  },
};
