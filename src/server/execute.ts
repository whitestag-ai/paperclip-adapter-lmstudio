import { readFile } from "node:fs/promises";
import {
  callChatCompletion,
  ChatMessage,
  LlmClientError,
  probeEndpoint,
} from "./llm-client.js";
import { resolvePrimaryOrFallback, type Endpoint } from "./endpoint-resolver.js";
import {
  loadStore,
  saveStore,
  openBreaker,
  closeBreaker,
  breakerKey,
  defaultBreakerStatePath,
  type BreakerStore,
} from "./breaker-state.js";
import { dispatchTool } from "./tool-executor.js";
import { PAPERCLIP_TOOLS, SKILL_READ_TOOL } from "./tools.js";
import { McpRegistry, type McpServerConfig } from "./mcp-client.js";
import { executePaperclipTool, type PaperclipContext } from "./paperclip-tools.js";
import { inferTerminalStatusFromFinalMessage } from "./guard-inference.js";
import { loadDesiredSkills, renderSkillsIndex } from "./skills.js";
import { fetchLoadedContextLength } from "./models.js";
import {
  calibrateFactor,
  capToolResult,
  estimateMessagesTokens,
  trimMessages,
  DEFAULT_MAX_TOOL_RESULT_CHARS,
  DEFAULT_PROMPT_BUDGET_RATIO,
} from "./context-budget.js";

interface ExecutionContext {
  runId: string;
  agent: {
    id: string;
    companyId: string;
    name: string;
    adapterType: string | null;
    adapterConfig: unknown;
  };
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  runtime: {
    sessionId: string | null;
    sessionParams: Record<string, unknown> | null;
    sessionDisplayId: string | null;
    taskKey: string | null;
  };
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  authToken?: string;
}

interface ExecutionResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  errorMessage?: string | null;
  errorCode?: string | null;
  model?: string | null;
  provider?: string | null;
  summary?: string | null;
  usage?: { inputTokens: number; outputTokens: number };
  resultJson?: Record<string, unknown> | null;
}

function asString(val: unknown, fallback: string): string {
  return typeof val === "string" ? val : fallback;
}

function asNumber(val: unknown, fallback: number): number {
  return typeof val === "number" ? val : fallback;
}

/**
 * Coerce the `mcpServers` config value into a server map. Accepts either an
 * object (set via API) or a JSON string (entered through the "text" config
 * field). Anything malformed yields an empty map so a bad value cannot crash
 * the run — MCP routing simply stays disabled.
 */
export function parseMcpServersConfig(
  val: unknown,
): Record<string, McpServerConfig> {
  let candidate: unknown = val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return {};
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return {};
  }
  return candidate as Record<string, McpServerConfig>;
}

export function buildSystemPrompt(
  agent: ExecutionContext["agent"],
  context: Record<string, unknown>,
  mcpToolNames: string[] = [],
): string {
  const parts: string[] = [
    `You are ${agent.name}, a Paperclip AI agent.`,
    `Your agent ID is ${agent.id}. Your company ID is ${agent.companyId}.`,
    "",
    "You have access to tools in three categories:",
    "- Paperclip API: manage issues, comments, subtasks (paperclip_*)",
    "- File System: read, write, search files (fs_*)",
    "- Shell & Git: execute commands, git operations (shell_exec, git_*)",
    ...(mcpToolNames.length > 0
      ? [
          `- Domain tools (MCP): the AUTHORITATIVE source for the user's real data — ${mcpToolNames.join(", ")}`,
        ]
      : []),
    "",
    "## MANDATORY Heartbeat Procedure",
    "",
    "You MUST follow these steps in order for EVERY heartbeat:",
    "",
    "1. **Check inbox first** — call `paperclip_get_inbox` to see your assigned tasks.",
    "2. **EMPTY-INBOX EXIT** — If the inbox returns no actionable tasks (no items with status `todo`, `in_progress`, `in_review`, or `blocked` assigned to you), respond with EXACTLY ONE short sentence: `\"No work assigned, exiting heartbeat.\"` DO NOT call any other tool. DO NOT write files. DO NOT run shell commands. DO NOT curl any API. End the heartbeat immediately.",
    "3. **Checkout the issue** — call `paperclip_checkout_issue` with the issueId of the task you will work on.",
    "4. **Understand the task** — call `paperclip_get_issue_context` to see the full description and history.",
    mcpToolNames.length > 0
      ? "5. **Do the work** — for ANY information about the user (health, nutrition, sleep, training, vitals, etc.) you MUST call the domain (MCP) tools listed above. They are the only source of that data. Do NOT use fs_* or shell to search the filesystem for the user's data — it is not there. Use filesystem/shell/git only when the task is explicitly about code or files."
      : "5. **Do the work** — use filesystem/shell/git tools as needed.",
    "6. **CRITICAL: Close the loop** — call `paperclip_update_issue` with EXACTLY these parameters:",
    '   - `status: "done"` (or `"blocked"` if you cannot complete, `"in_review"` if awaiting human approval)',
    "   - `comment`: a short markdown summary of what you did (what was accomplished, any files created, any blockers)",
    "",
    "## Rules that are NEVER optional",
    "",
    "- **Empty inbox = clean exit.** If `paperclip_get_inbox` returns nothing actionable, the ONLY allowed action is the exit sentence from step 2. Any other tool call (file write, shell exec, exploratory curl, git commit, writing a heartbeat-log markdown file) is forbidden and will be flagged as a runaway heartbeat.",
    "- Before you return a final text answer for ACTUAL WORK, you MUST have called `paperclip_update_issue` with a final status.",
    '- If you checked out an issue but skipped step 6, the task is considered FAILED. The issue will remain stuck in `in_progress` and Paperclip will flag it as a stranded run.',
    '- Do not give a final text reply (other than the empty-inbox exit sentence) until AFTER `paperclip_update_issue` has been called successfully.',
    "- If a tool call returned an error, address the error (retry with corrected parameters or mark the issue `blocked` with an explanation). Do not silently ignore errors.",
    "- Never invent issueIds (e.g. `\"none\"`, `\"unknown\"`). If you don't have a real issueId from `paperclip_get_inbox`, you must use the empty-inbox exit.",
    "- Never call `shell_exec` with `curl` against the Paperclip API. Use the `paperclip_*` tools — they handle auth for you.",
    ...(mcpToolNames.length > 0
      ? [
          "- NEVER answer a question about the user's data from memory, assumption, or filesystem guesses. Call the relevant domain (MCP) tool and base your answer on its result. If no MCP tool covers the question, say so explicitly in the issue.",
        ]
      : []),
    "",
    "## Final answer format",
    "",
    "After `paperclip_update_issue` succeeds, return ONE short sentence confirming the status update, e.g.:",
    '"Task PROJ-42 marked as done. Implemented the requested change."',
  ];

  const instructions = asString(context.agentInstructions, "");
  if (instructions) {
    parts.push("", "## Agent Instructions", instructions);
  }

  const fileInstructions = asString(context.agentInstructionsFromFile, "");
  if (fileInstructions) {
    parts.push("", "## Agent Persona", fileInstructions);
  }

  // Paperclip skills selected for this agent, pre-rendered by buildSkillsSection.
  const skillsSection = asString(context.agentSkillsSection, "");
  if (skillsSection) {
    parts.push("", skillsSection);
  }

  return parts.join("\n");
}

async function loadInstructionsFromFile(
  config: Record<string, unknown>,
  onLog: ExecutionContext["onLog"],
): Promise<string> {
  const path = asString(config.instructionsFilePath, "");
  if (!path) return "";

  try {
    return await readFile(path, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await onLog(
      "stderr",
      `[lmstudio-adapter] Could not read instructionsFilePath=${path}: ${msg}\n`,
    );
    return "";
  }
}

function wakeIssueLabel(context: Record<string, unknown>): string {
  const wake = context.paperclipWake as Record<string, unknown> | undefined;
  const issue = wake?.issue as Record<string, unknown> | undefined;
  return asString(issue?.identifier, asString(issue?.id, ""));
}

function buildUserPrompt(context: Record<string, unknown>): string {
  const parts: string[] = [];

  const wake = context.paperclipWake as Record<string, unknown> | undefined;
  if (wake) {
    const reason = asString(wake.reason, "unknown");
    const issue = wake.issue as Record<string, unknown> | undefined;
    const issueId = asString(issue?.identifier, asString(issue?.id, "unknown"));
    const issueTitle = asString(issue?.title, "");
    const issueDescription = asString(issue?.description, "");

    parts.push("## Paperclip Wake");
    parts.push(`- reason: ${reason}`);
    parts.push(`- issue: ${issueId}${issueTitle ? ` — ${issueTitle}` : ""}`);
    if (issueDescription) parts.push(`\n### Description\n\n${issueDescription}`);

    const comments = wake.comments as Array<Record<string, unknown>> | undefined;
    if (comments && comments.length > 0) {
      parts.push("\n### Recent Comments\n");
      for (const c of comments) {
        const author = asString(c.authorAgentName, asString(c.authorUserId, "unknown"));
        parts.push(`**${author}:** ${asString(c.body, "")}\n`);
      }
    }
  }

  const promptTemplate = asString(context.renderedPromptTemplate, "");
  if (promptTemplate) parts.push(promptTemplate);

  return parts.join("\n") || "Continue with your current task.";
}

async function logEvent(
  onLog: ExecutionContext["onLog"],
  event: Record<string, unknown>,
): Promise<void> {
  await onLog("stdout", JSON.stringify(event) + "\n");
}

/**
 * Resolve the canonical issue UUID from a paperclip_{checkout,update}_issue
 * tool result, falling back to args.issueId when the result is unparseable.
 * Without this normalization the post-run guard mistakes "WHI-416" and the
 * underlying UUID for two different issues.
 */
function canonicalIssueIdFromResult(content: string, args: Record<string, unknown>): string {
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === "object" && typeof (parsed as { id?: unknown }).id === "string") {
      return (parsed as { id: string }).id;
    }
  } catch {
    // fall through to args
  }
  return typeof args.issueId === "string" ? args.issueId : "";
}

const MAX_UNFINISHED_NUDGES = 3;

/** Entfernt Denkbloecke, auch einen nicht geschlossenen am Ende. */
function stripThinking(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/<think>[\s\S]*$/, "")
    .trim();
}

interface PostRunGuardParams {
  checkedOutIssues: Set<string>;
  updatedIssues: Set<string>;
  finalSummary: string;
  paperclipCtx: PaperclipContext;
  onLog: ExecutionContext["onLog"];
}

/**
 * Ensures every issue the LLM checked out received a terminal status update.
 *
 * Small local LLMs sometimes complete the work and add a comment but forget
 * to call paperclip_update_issue with a terminal status, leaving the issue
 * stuck in_progress. This guard catches that and makes the final call on the
 * LLM's behalf with status="blocked" so a human is prompted to review.
 */
async function runPostRunGuard(params: PostRunGuardParams): Promise<void> {
  const { checkedOutIssues, updatedIssues, finalSummary, paperclipCtx, onLog } = params;

  const unclosed = Array.from(checkedOutIssues).filter((id) => !updatedIssues.has(id));
  if (unclosed.length === 0) return;

  const inferred = inferTerminalStatusFromFinalMessage(finalSummary);

  for (const issueId of unclosed) {
    const status = inferred ?? "blocked";
    const comment = inferred === "done"
      ? [
          "**Adapter post-run guard auto-closed as `done`:**",
          "",
          "The LLM finished its heartbeat without calling `paperclip_update_issue`, but its final message clearly stated completion. Status was inferred from the final message.",
          "",
          "Review the preceding tool activity if this looks wrong.",
          "",
          `**LLM final message:** ${finalSummary.slice(0, 500)}`,
        ].join("\n")
      : [
          "**Adapter post-run guard triggered:**",
          "",
          "The LLM finished its heartbeat without calling `paperclip_update_issue` with a terminal status.",
          "This adapter has auto-closed the issue as `blocked` so it does not stay stuck in `in_progress`.",
          "",
          "Please review the preceding comments and tool activity to decide whether the work is actually complete.",
          "",
          finalSummary ? `**LLM final message:** ${finalSummary.slice(0, 500)}` : "",
        ].filter(Boolean).join("\n");

    await logEvent(onLog, {
      kind: "system",
      text: `Post-run guard: auto-closing ${issueId} as ${status} (LLM did not call paperclip_update_issue).`,
    });

    const result = await executePaperclipTool(
      "paperclip_update_issue",
      { issueId, status, comment },
      paperclipCtx,
    );

    await logEvent(onLog, {
      kind: "tool_result",
      toolUseId: "post-run-guard",
      toolName: "paperclip_update_issue",
      content: result.content,
      isError: result.isError,
    });
  }
}

/**
 * Arbeitsverzeichnis des Laufs. Paperclip liefert es unter
 * `context.paperclipWorkspace.cwd` (Projekt-Workspace oder Agenten-Home), nicht
 * unter `context.cwd`. Bis 17.12.2026 las der Adapter nur `context.cwd` und
 * fiel auf `process.cwd()` zurück — das Verzeichnis des Paperclip-Servers. Dort
 * landeten relative Schreibzugriffe und Shell-Skripte der Agenten (Cookies,
 * Debug-Skripte, Tagespläne unter `server/Volumes/...`).
 */
export function resolveRunCwd(context: Record<string, unknown>, config: Record<string, unknown>): string {
  const ws = (context.paperclipWorkspace && typeof context.paperclipWorkspace === "object"
    ? context.paperclipWorkspace : {}) as Record<string, unknown>;
  return asString(context.cwd, "")
    || asString(config.cwd, "")
    || asString(ws.cwd, "")
    || asString(ws.agentHome, "")
    || process.cwd();
}

/**
 * Basis-URL der Paperclip-API (ohne `/api` — die Tool-Pfade bringen es mit).
 *
 * Unser Fork reicht sie als `context.paperclipApiUrl` durch; Upstream-Paperclip
 * tut das nicht mehr. Der Adapter läuft im Server-Prozess, deshalb folgt der
 * Rückfall den Variablen, die beide Server-Varianten beim Start setzen:
 * PAPERCLIP_RUNTIME_API_URL → PAPERCLIP_API_URL → Host/Port des Servers.
 * RUNTIME zuerst: Der Fork setzt PAPERCLIP_API_URL ggf. auf einen
 * Cloudflare-Hostnamen, der lokal nicht erreichbar ist; RUNTIME ist Loopback.
 * Früher fiel er fest auf localhost:3100 zurück — eine Sandbox auf einem
 * anderen Port sprach damit den Live-Server an (2026-12-18).
 */
export function resolvePaperclipApiUrl(
  context: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): string {
  const pick = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  let url = pick(context.paperclipApiUrl) || pick(env.PAPERCLIP_RUNTIME_API_URL) || pick(env.PAPERCLIP_API_URL);
  if (!url) {
    const rawHost = pick(env.PAPERCLIP_LISTEN_HOST) || pick(env.HOST) || "localhost";
    const host = ["0.0.0.0", "::", "[::]"].includes(rawHost) ? "localhost" : rawHost;
    const port = pick(env.PAPERCLIP_LISTEN_PORT) || pick(env.PORT) || "3100";
    url = `http://${host}:${port}`;
  }
  return url.replace(/\/+$/, "").replace(/\/api$/, "");
}

export async function execute(ctx: ExecutionContext): Promise<ExecutionResult> {
  const config = ctx.config;
  const primaryUrl = asString(config.url, "http://localhost:1234");
  const primaryModel = asString(config.model, "") || asString(config.defaultModel, "");
  const fallbackUrl = asString(config.fallbackUrl, "");
  const fallbackModel = asString(config.fallbackModel, "");
  // 8s default: covers cold-start of large MLX models on remote LM Studio
  // servers (RTX-class GPUs need 3–6s to warm). Combined with the one retry
  // in resolvePrimaryOrFallback, worst-case primary probe is ~16s + backoff
  // before falling back — accepted trade-off to avoid spurious failovers.
  const probeTimeoutMs = asNumber(config.probeTimeoutMs, 8000);
  const probeRetryBackoffMs = asNumber(config.probeRetryBackoffMs, 500);
  // Wie lange ein Modell nach einem echten Fehlschlag ausgesetzt bleibt, bevor
  // es erneut versucht wird. Seit 17.12.2026 10 statt 60 min (Walter): Der
  // Breaker gilt flottenweit, ein einzelner Timeout schickte alle Agenten eine
  // Stunde lang auf den langsamen Fallback (3–8 min pro Schritt).
  const breakerCooldownMs = asNumber(config.breakerCooldownMs, 10 * 60 * 1000);
  const breakerStatePath = asString(config.breakerStatePath, defaultBreakerStatePath());
  const timeoutMs = asNumber(config.timeoutMs, 120000);
  // Optional: schaltet das Denken von Reasoning-Modellen ab ("none") oder
  // begrenzt es ("low"/"medium"/"high"). Leer = Modell entscheidet selbst.
  const reasoningEffort = asString(config.reasoningEffort, "");
  const maxIterations = asNumber(config.maxIterations, 25);
  // Kontext-Budget. Siehe context-budget.ts: die Historie wuchs bisher
  // unbegrenzt, bis LM Studio den Lauf mit "Context size has been exceeded"
  // abbrach. Ein groesseres Fenster loest das nicht — gemessen scheitert
  // selbst ein Modell auf 262144 (Modellmaximum).
  const maxToolResultChars = asNumber(
    config.maxToolResultChars,
    DEFAULT_MAX_TOOL_RESULT_CHARS,
  );
  // 0 = automatisch aus dem geladenen Fenster des Modells ableiten.
  const configuredPromptTokens = asNumber(config.maxPromptTokens, 0);
  const maxRunSeconds = asNumber(config.maxRunSeconds, asNumber(config.timeoutSec, 300));
  const runStart = Date.now();
  const runDeadlineMs = runStart + maxRunSeconds * 1000;

  function remainingRunMs(): number {
    return Math.max(0, runDeadlineMs - Date.now());
  }

  function callTimeoutMs(): number {
    return Math.max(1000, Math.min(timeoutMs, remainingRunMs() || timeoutMs));
  }

  // Parse comma-separated list of additional paths the agent is allowed to write to.
  // Useful for pointing at an Obsidian vault on an external volume.
  const allowedWriteRoots = asString(config.allowedWriteRoots, "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  // The config-schema field is type "text", so a UI-entered value may arrive as
  // a JSON string; values set via the API arrive as an object. Accept both.
  const mcpServersConfig = parseMcpServersConfig(config.mcpServers);

  if (!primaryModel) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: "No model configured. Set 'defaultModel' in adapter config.",
      errorCode: "no_model",
    };
  }

  const paperclipApiUrl = resolvePaperclipApiUrl(ctx.context);
  const cwd = resolveRunCwd(ctx.context, ctx.config);

  const paperclipCtx: PaperclipContext = {
    apiUrl: paperclipApiUrl,
    authToken: ctx.authToken ?? "",
    runId: ctx.runId,
    agentId: ctx.agent.id,
    companyId: ctx.agent.companyId,
    reviewUserId: asString(config.reviewUserId, "") || undefined,
  };

  // Breaker-Zustand aus vorherigen Heartbeats. Der Adapter läuft je Run als
  // eigener Prozess — ohne Datei liefe jeder Run erneut in ein Modell, das
  // bereits als überlastet bekannt ist.
  const primaryKey = breakerKey(primaryUrl, primaryModel);
  let breakerStore: BreakerStore = await loadStore(breakerStatePath);

  async function persistBreaker(next: BreakerStore): Promise<void> {
    breakerStore = next;
    try {
      await saveStore(breakerStatePath, next);
    } catch (err) {
      // Ein nicht schreibbarer Zustand darf den Run nicht kippen — er kostet
      // höchstens einen vergeblichen Versuch im nächsten Heartbeat.
      await logEvent(ctx.onLog, {
        kind: "system",
        text: `Breaker-Zustand nicht speicherbar (${breakerStatePath}): ${String(err)}`,
      });
    }
  }

  // Probe + Fallback-Entscheidung für diesen Heartbeat
  const resolve = await resolvePrimaryOrFallback({
    primaryUrl,
    primaryModel,
    fallbackUrl,
    fallbackModel,
    probeTimeoutMs,
    retryBackoffMs: probeRetryBackoffMs,
    breaker: { store: breakerStore, now: Date.now(), cooldownMs: breakerCooldownMs },
  });

  if (resolve.ok && resolve.primaryRecovered) {
    await logEvent(ctx.onLog, {
      kind: "system",
      text: `✅ Primary LLM wieder erreichbar (${primaryUrl} / ${primaryModel}) — Breaker geschlossen.`,
    });
    await persistBreaker(closeBreaker(breakerStore, primaryKey));
  }

  if (!resolve.ok) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: resolve.errorMessage,
      errorCode: "llm_unreachable",
    };
  }

  let currentEndpoint: Endpoint = resolve.endpoint;
  let onFallback = resolve.usingFallback;

  if (onFallback) {
    await logEvent(ctx.onLog, {
      kind: "system",
      text:
        `⚠️ Primary LLM nicht erreichbar (${primaryUrl}).\n` +
        `Fallback aktiv: ${currentEndpoint.url} / ${currentEndpoint.model}\n` +
        `Grund: ${resolve.primaryFailureReason ?? "unbekannt"}`,
    });
  }

  const mcpRegistry = await McpRegistry.connect(mcpServersConfig, ctx.onLog);
  const mcpTools = mcpRegistry.toolDefinitions();

  // Try a failover on a typed LlmClientError. Returns true if we switched,
  // false if no fallback is available or error kind isn't a failover trigger.
  async function maybeSwitchToFallback(err: unknown, context: string): Promise<boolean> {
    if (onFallback) return false;
    if (!fallbackUrl) return false;
    if (!(err instanceof LlmClientError)) return false;
    if (
      err.kind !== "network" &&
      err.kind !== "model" &&
      err.kind !== "timeout" &&
      err.kind !== "server"
    ) {
      return false;
    }

    // Probe fallback briefly to be sure it's up before switching.
    // Fails fast (probeTimeoutMs) rather than risking a full timeoutMs wait
    // on a doomed POST if the fallback is also down.
    const probe = await probeEndpoint(fallbackUrl, probeTimeoutMs);
    if (!probe.ok) return false;

    currentEndpoint = { url: fallbackUrl, model: fallbackModel || primaryModel };
    onFallback = true;

    // Das war ein echter Fehlschlag, kein blosser Probe-Verdacht: Modell für
    // die Cooldown-Dauer aussetzen, damit die folgenden Heartbeats es nicht
    // erneut anfassen und das ohnehin ausgelastete Gerät weiter belasten.
    await persistBreaker(
      openBreaker(breakerStore, primaryKey, `${err.kind} — ${err.message}`, Date.now()),
    );

    await logEvent(ctx.onLog, {
      kind: "system",
      text:
        `⚠️ Primary LLM Fehler während ${context} (${primaryUrl}).\n` +
        `Fallback aktiv: ${currentEndpoint.url} / ${currentEndpoint.model}\n` +
        `Grund: ${err.kind} — ${err.message}\n` +
        `Primary ausgesetzt für ${Math.round(breakerCooldownMs / 60000)} min.`,
    });

    return true;
  }

  const fileInstructions = await loadInstructionsFromFile(config, ctx.onLog);

  // Inject Paperclip skills selected for this agent. The server delivers them
  // via config.paperclipRuntimeSkills + config.paperclipSkillSync; unlike the
  // CLI-backed adapters there is no auto-discovery. We use progressive
  // disclosure: a compact name+description index goes into the system prompt,
  // and the model pulls a skill's full body on demand via the skill_read tool.
  // This keeps the base prompt small even for agents with many skills.
  const desiredSkills = await loadDesiredSkills(config);
  const skillsSection = renderSkillsIndex(desiredSkills);
  if (desiredSkills.length > 0) {
    await logEvent(ctx.onLog, {
      kind: "system",
      text: `Offered ${desiredSkills.length} Paperclip skill(s) via skill_read: ${desiredSkills
        .map((s) => s.runtimeName)
        .join(", ")}`,
    });
  }

  // Only expose skill_read when the agent actually has skills.
  const baseTools = mcpTools.length > 0 ? [...PAPERCLIP_TOOLS, ...mcpTools] : PAPERCLIP_TOOLS;
  const tools = desiredSkills.length > 0 ? [...baseTools, SKILL_READ_TOOL] : baseTools;

  const systemPromptContext = {
    ...ctx.context,
    ...(fileInstructions ? { agentInstructionsFromFile: fileInstructions } : {}),
    ...(skillsSection ? { agentSkillsSection: skillsSection } : {}),
  };

  const messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt(ctx.agent, systemPromptContext, mcpRegistry.toolNames()) },
    { role: "user", content: buildUserPrompt(ctx.context) },
  ];

  // Unterhalb dieser Schaetzung wird gar nichts unternommen — kein
  // Fenster-Lookup, keine Kuerzung. Der Wert liegt deutlich unter dem
  // kleinsten Budget, das ueberhaupt herauskommen kann (98304 × 0,8 = 78.643),
  // es kann also keine noetige Kuerzung verpasst werden. Der Nutzen: ein
  // normaler kurzer Heartbeat kostet keinen zusaetzlichen HTTP-Aufruf.
  const BUDGET_LOOKUP_THRESHOLD_TOKENS = 32_000;

  let promptBudget = configuredPromptTokens > 0 ? configuredPromptTokens : 0;
  let budgetLookupDone = configuredPromptTokens > 0;
  // Korrekturfaktor der Token-Schaetzung, kalibriert an usage.prompt_tokens.
  // chars/4 passt fuer Prosa, unterschaetzt JSON und Shell-Ausgaben aber um
  // ueber das Doppelte — und daraus besteht die Historie. Siehe
  // context-budget.ts:calibrateFactor.
  let tokenFactor = 1;
  let lastSentEstimate = 0;

  /**
   * Historie vor jedem Aufruf auf das Budget bringen.
   *
   * Das Budget wird **traege** ermittelt: erst wenn der Prompt gross genug
   * ist, wird das geladene Fenster des Modells abgefragt. So folgt der Deckel
   * automatisch der Maschine, auf der das Modell gerade liegt (RTX 98304 vs.
   * MacBook 262144), ohne jeden Lauf mit einem Lookup zu belasten.
   *
   * Ergebnis wird in `messages` zurueckgeschrieben, damit die Kuerzung
   * dauerhaft ist — sonst waechst die Liste zwischen zwei Aufrufen wieder auf
   * den alten Stand und jede Iteration kuerzte dasselbe erneut.
   */
  async function enforceBudget(): Promise<void> {
    lastSentEstimate = estimateMessagesTokens(messages);
    if (lastSentEstimate * tokenFactor < BUDGET_LOOKUP_THRESHOLD_TOKENS) return;
    if (!budgetLookupDone) {
      budgetLookupDone = true;
      const geladen = await fetchLoadedContextLength(
        currentEndpoint.url,
        currentEndpoint.model,
        probeTimeoutMs,
      );
      promptBudget = geladen ? Math.floor(geladen * DEFAULT_PROMPT_BUDGET_RATIO) : 0;
      if (promptBudget > 0) {
        // `kind` ist Pflicht: der ui-parser erkennt ein Ereignis nur daran.
        // Ohne das Feld landet die Zeile als `kind: "assistant"` im Transkript
        // und sieht aus, als haette der Agent rohes JSON gesagt.
        await logEvent(ctx.onLog, {
          kind: "system",
          text:
            `Kontextbudget: ${currentEndpoint.model} laeuft mit Fenster ${geladen}; ` +
            `Prompt wird auf ${promptBudget} Token gedeckelt.`,
        });
      }
    }
    if (promptBudget <= 0) return;
    const { messages: gekuerzt, dropped } = trimMessages(
      messages, promptBudget, tokenFactor);
    if (dropped === 0) return;
    messages.length = 0;
    messages.push(...(gekuerzt as ChatMessage[]));
    lastSentEstimate = estimateMessagesTokens(messages);
    await logEvent(ctx.onLog, {
      kind: "system",
      text:
        `Kontext gekuerzt: ${dropped} aeltere Nachrichten entfernt, damit der ` +
        `Prompt unter ${promptBudget} Token bleibt (jetzt ~` +
        `${Math.round(estimateMessagesTokens(messages) * tokenFactor)}, ` +
        `Korrekturfaktor ${tokenFactor.toFixed(2)}).`,
    });
  }

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let finalSummary = "";

  // Post-run guard: track checked-out issues and their final status updates
  const checkedOutIssues = new Set<string>();
  const updatedIssues = new Set<string>();
  const TERMINAL_STATUSES = new Set(["done", "blocked", "cancelled", "in_review"]);

  // Empty-heartbeat detector: set true when paperclip_get_inbox returns no
  // actionable items. If the LLM keeps calling tools after that, we force-exit
  // cleanly so a no-work heartbeat doesn't burn 25 iterations / 100k tokens.
  let emptyInboxObserved = false;

  // Mit tool_choice "auto" beantwortet das Modell einen Weckruf fuer ein Issue oft
  // mit frei erfundenem Text, ohne den Eingang gelesen zu haben. Der Lauf gilt dann
  // als erfolgreich und das Issue bleibt liegen. Darum den ersten Schritt erzwingen.
  const wakeHasIssue = wakeIssueLabel(ctx.context) !== "";
  let toolCalledThisRun = false;
  // Text ohne Werkzeug bei offenem Issue ist oft nur eine Ankuendigung ("Now I will
  // read the file"). Dann nicht beenden, sondern den naechsten Schritt verlangen.
  let forceToolNext = false;
  let unfinishedNudges = 0;

  // Hat jedes ausgecheckte Issue einen terminalen Status, ist die Arbeit fertig,
  // auch wenn fuer die Schlusszeile kein Schritt mehr blieb. Ohne diese Pruefung
  // galt ein im letzten Schritt geschlossenes Issue als max_iterations bzw.
  // Deadline-Fehler, und Paperclip legte Recovery-Issues fuer erledigte Arbeit an.
  function allWorkFinished(): boolean {
    if (updatedIssues.size === 0) return false;
    for (const id of checkedOutIssues) {
      if (!updatedIssues.has(id)) return false;
    }
    return true;
  }

  async function finishedAtLimit(limit: string) {
    const summary = `Arbeit abgeschlossen (alle Issues terminal), ${limit} danach erreicht.`;
    await logEvent(ctx.onLog, { kind: "system", text: summary });
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      model: currentEndpoint.model,
      provider: "lmstudio",
      summary,
      usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
    };
  }

  try {
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    // Early empty-heartbeat exit: if we already observed an empty inbox and
    // the LLM has not checked out any real issue by iteration 2, this is a
    // runaway no-work heartbeat. Treat as a successful no-op.
    if (iteration >= 2 && emptyInboxObserved && checkedOutIssues.size === 0) {
      await logEvent(ctx.onLog, {
        kind: "system",
        text: `Empty-heartbeat exit: inbox returned no actionable items, no issue was checked out. Stopping after iteration ${iteration} to avoid runaway loop.`,
      });
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        model: currentEndpoint.model,
        provider: "lmstudio",
        summary: "Empty heartbeat — inbox returned no actionable tasks.",
        usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      };
    }

    if (Date.now() > runDeadlineMs) {
      if (allWorkFinished()) return await finishedAtLimit(`Wallclock-Budget ${maxRunSeconds}s`);
      await runPostRunGuard({
        checkedOutIssues,
        updatedIssues,
        finalSummary: `Run deadline of ${maxRunSeconds}s exceeded after ${iteration} iterations.`,
        paperclipCtx,
        onLog: ctx.onLog,
      });
      return {
        exitCode: 1,
        signal: null,
        timedOut: true,
        errorMessage: `Run deadline exceeded: wallclock budget of ${maxRunSeconds}s reached after ${iteration} iteration(s). Kill-switch to prevent runaway LLM calls.`,
        errorCode: "run_deadline_exceeded",
        model: currentEndpoint.model,
        provider: "lmstudio",
        usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      };
    }

    const iterationStart = Date.now();
    await enforceBudget();
    let response;
    try {
      response = await callChatCompletion({
        toolChoice: (wakeHasIssue && !toolCalledThisRun) || forceToolNext ? "required" : "auto",
        url: currentEndpoint.url,
        model: currentEndpoint.model,
        messages,
        tools,
        timeoutMs: callTimeoutMs(),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
    } catch (err) {
      const switched = await maybeSwitchToFallback(err, "chat completion");
      if (switched) {
        // Deduct time already spent so the retry can't double the wallclock cost.
        // Keep a 1s floor so a near-full-timeout first call still has a chance to retry.
        const retryBudget = Math.max(1000, timeoutMs - (Date.now() - iterationStart));
        const retryTimeoutMs = Math.min(retryBudget, callTimeoutMs());
        try {
          response = await callChatCompletion({
            toolChoice: (wakeHasIssue && !toolCalledThisRun) || forceToolNext ? "required" : "auto",
            url: currentEndpoint.url,
            model: currentEndpoint.model,
            messages,
            tools,
            timeoutMs: retryTimeoutMs,
            ...(reasoningEffort ? { reasoningEffort } : {}),
          });
        } catch (err2) {
          const msg2 = err2 instanceof Error ? err2.message : String(err2);
          return {
            exitCode: 1,
            signal: null,
            timedOut: err2 instanceof LlmClientError && err2.kind === "timeout",
            errorMessage: `LLM call failed on fallback: ${msg2}`,
            errorCode: "llm_error",
            model: currentEndpoint.model,
            provider: "lmstudio",
            usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
          };
        }
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          exitCode: 1,
          signal: null,
          timedOut: err instanceof LlmClientError && err.kind === "timeout",
          errorMessage: `LLM call failed: ${msg}`,
          errorCode: "llm_error",
          model: currentEndpoint.model,
          provider: "lmstudio",
          usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
        };
      }
    }

    if (response.usage) {
      totalInputTokens += response.usage.inputTokens;
      totalOutputTokens += response.usage.outputTokens;
      // Die einzige verlaessliche Rueckmeldung, wie gross der Prompt WIRKLICH
      // war. Ohne diese Kalibrierung deckelt der Adapter auf eine Zahl, die
      // mit der Realitaet nur bei Prosa uebereinstimmt.
      tokenFactor = calibrateFactor(
        tokenFactor, lastSentEstimate, response.usage.inputTokens);
      // Nur Zahlen, kein Inhalt: Seit LM Studio `logSensitiveData` aus hat
      // (15.12.2026), steht die Denkquote nirgends sonst. Der LLM-Nutzungs-
      // report (tools/llm-usage/steckbrief.py) zaehlt diese Zeilen im Run-Log.
      // `model` ist das tatsaechlich bediente Modell, nach Failover also der Fallback.
      await logEvent(ctx.onLog, {
        kind: "usage",
        model: currentEndpoint.model,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        ...(response.usage.reasoningTokens !== undefined
          ? { reasoningTokens: response.usage.reasoningTokens }
          : {}),
      });
    }

    const msg = response.message;
    messages.push(msg as ChatMessage);

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      // Meldet der Text eindeutig den Abschluss, schliesst der Waechter das Issue.
      const openIssues = Array.from(checkedOutIssues).filter((id) => !updatedIssues.has(id));
      const reportsDone =
        inferTerminalStatusFromFinalMessage(stripThinking(msg.content ?? "")) === "done";
      if (openIssues.length > 0 && !reportsDone && unfinishedNudges < MAX_UNFINISHED_NUDGES) {
        unfinishedNudges++;
        forceToolNext = true;
        await logEvent(ctx.onLog, {
          kind: "system",
          text: `Text without tool call while issue ${openIssues.join(", ")} is still open: asking for the next step (${unfinishedNudges}/${MAX_UNFINISHED_NUDGES}).`,
        });
        messages.push({
          role: "user",
          content: "You have not finished: the checked-out issue is still open. Do not describe what you will do, do it. Call the next tool now. When the work is complete, call paperclip_update_issue with a terminal status.",
        });
        continue;
      }

      // Die Antwort direkt nehmen. Die fruehere Bitte "Repeat your previous final
      // answer" lieferte oft Unsinn, wenn gar keine Endantwort vorlag.
      finalSummary = stripThinking(msg.content ?? "");
      if (finalSummary) {
        await ctx.onLog("stdout", finalSummary);
      }

      // Post-run guard: ensure every checked-out issue got a terminal status update
      await runPostRunGuard({
        checkedOutIssues,
        updatedIssues,
        finalSummary,
        paperclipCtx,
        onLog: ctx.onLog,
      });

      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        model: currentEndpoint.model,
        provider: "lmstudio",
        summary: finalSummary.slice(0, 500),
        usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      };
    }

    // Execute tool calls
    toolCalledThisRun = true;
    forceToolNext = false;
    for (const toolCall of msg.tool_calls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(toolCall.function.arguments);
      } catch {
        args = {};
      }

      await logEvent(ctx.onLog, {
        kind: "tool_call",
        name: toolCall.function.name,
        input: args,
        toolUseId: toolCall.id,
      });

      const result = await dispatchTool({
        name: toolCall.function.name,
        args,
        cwd,
        paperclipCtx,
        allowedWriteRoots,
        mcpRegistry,
        mcpCallTimeoutMs: Math.max(1000, Math.min(30000, remainingRunMs() || 30000)),
        skills: desiredSkills,
      });

      // Track checkout and terminal-status updates for the post-run guard.
      // The LLM may pass either the UUID or the human identifier (e.g. WHI-416)
      // as issueId, so always resolve to the canonical UUID from the tool's
      // result body. Otherwise a mismatch between checkout-by-identifier and
      // update-by-UUID would make the guard wrongly re-flip a closed issue.
      if (!result.isError) {
        if (toolCall.function.name === "paperclip_checkout_issue") {
          const issueId = canonicalIssueIdFromResult(result.content, args);
          if (issueId) checkedOutIssues.add(issueId);
        } else if (toolCall.function.name === "paperclip_update_issue") {
          const status = typeof args.status === "string" ? args.status : "";
          if (TERMINAL_STATUSES.has(status)) {
            const issueId = canonicalIssueIdFromResult(result.content, args);
            if (issueId) updatedIssues.add(issueId);
          }
        } else if (toolCall.function.name === "paperclip_get_inbox") {
          // Empty-heartbeat detector. The inbox-lite endpoint returns a JSON
          // array; an empty array means no actionable assignments.
          try {
            const parsed = JSON.parse(result.content);
            emptyInboxObserved = Array.isArray(parsed) && parsed.length === 0;
          } catch {
            // Parse failure — leave the flag as it is; we only react to
            // unambiguous empty results.
          }
        }
      }

      await logEvent(ctx.onLog, {
        kind: "tool_result",
        toolUseId: toolCall.id,
        toolName: toolCall.function.name,
        content: result.content,
        isError: result.isError,
      });

      // Hier explodierte der Kontext: `shell_exec` liefert bis 10 MB,
      // `skill_read` ganze Skill-Bodies, `paperclip_get_issue_context` die
      // ungekuerzte API-Antwort — alles landete unbeschnitten in der Historie.
      const toolContent = result.isError ? `Error: ${result.content}` : result.content;
      messages.push({
        role: "tool",
        tool_call_id: toolCall.id,
        name: toolCall.function.name,
        content: capToolResult(toolContent, maxToolResultChars),
      });
    }
  }

  // If we hit max iterations after observing an empty inbox and never
  // checked out anything, this was a no-work heartbeat the LLM couldn't exit
  // on its own. Don't flag it as a failed run.
  if (emptyInboxObserved && checkedOutIssues.size === 0) {
    await logEvent(ctx.onLog, {
      kind: "system",
      text: `Empty-heartbeat exit at max iterations: inbox was empty and no issue was checked out. Treating as clean no-op.`,
    });
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      model: currentEndpoint.model,
      provider: "lmstudio",
      summary: "Empty heartbeat — inbox returned no actionable tasks.",
      usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
    };
  }

  if (allWorkFinished()) return await finishedAtLimit(`Max iterations (${maxIterations})`);

  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    errorMessage: `Max iterations (${maxIterations}) reached without final answer`,
    errorCode: "max_iterations",
    // Upstream erkennt die Schrittgrenze nur an diesem stopReason; ohne ihn
    // wertet es den Lauf als gescheiterte Provider-Sitzung und haelt alle
    // spaeteren Weckrufe des Issues fest (execution_recovery). Der errorCode
    // bleibt, weil Auswertungen (Nachtbilanz, Lern-Trigger) danach zaehlen.
    resultJson: { stopReason: "max_turns_exhausted" },
    model: currentEndpoint.model,
    provider: "lmstudio",
    usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
  };
  } finally {
    await mcpRegistry.close();
  }
}
