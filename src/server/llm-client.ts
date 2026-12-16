import { Agent } from "undici";

/**
 * Verbindungs-Dispatcher fuer LLM-Aufrufe, dessen Header- und Body-Grenze
 * `timeoutMs` folgt.
 *
 * Nodes eingebautes fetch bricht nach 300 s ohne Antwort-Header mit
 * "fetch failed" ab — unabhaengig von AbortSignal.timeout. Bei nicht
 * gestreamten Aufrufen kommen die Header aber erst mit der fertigen Antwort,
 * und gemma-4-31b denkt bei grossem Kontext und belegter Warteschlange
 * laenger als fuenf Minuten. Am 12.10.2026 riss das 34 Laeufe ab, obwohl
 * timeoutMs 30 min erlaubte (Anfrage 17:05:10, Abbruch 17:10:11).
 *
 * Ein Dispatcher je Grenze, damit Verbindungen wiederverwendet werden.
 */
const dispatchers = new Map<number, Agent>();
export function llmDispatcher(timeoutMs: number): Agent {
  let d = dispatchers.get(timeoutMs);
  if (!d) {
    d = new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
    dispatchers.set(timeoutMs, d);
  }
  return d;
}

export interface ToolCallInResponse {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface AssistantMessage {
  role: "assistant";
  content: string | null;
  tool_calls?: ToolCallInResponse[];
  /**
   * Denkprotokoll von Reasoning-Modellen (qwen3.6, qwen3.8, …). LM Studio legt
   * die Antwort hier ab, solange das Modell denkt — `content` bleibt dann leer.
   */
  reasoning_content?: string | null;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: ToolCallInResponse[];
  tool_call_id?: string;
  name?: string;
}

export interface CompletionRequest {
  url: string;
  model: string;
  messages: ChatMessage[];
  tools: unknown[];
  timeoutMs: number;
  /** Weggelassen heisst `"auto"`: das Modell darf auch ohne Werkzeug antworten. */
  toolChoice?: "auto" | "required";
  /**
   * Denkaufwand des Modells, als `reasoning_effort` durchgereicht. `"none"`
   * schaltet das Denken ab — bei Reasoning-Modellen der Unterschied zwischen
   * 187 und knapp 2.000 Token fuer dieselbe Antwort. Weggelassen heisst: das
   * Modell entscheidet selbst (bisheriges Verhalten).
   */
  reasoningEffort?: string;
}

export interface CompletionResponse {
  message: AssistantMessage;
  /**
   * `reasoningTokens` aus `usage.completion_tokens_details` — fehlt, wenn
   * LM Studio das Feld nicht liefert (nicht 0: "unbekannt" ist nicht "aus").
   */
  usage?: { inputTokens: number; outputTokens: number; reasoningTokens?: number };
}

export type LlmErrorKind = "network" | "model" | "timeout" | "server" | "unknown";

export class LlmClientError extends Error {
  constructor(
    public readonly kind: LlmErrorKind,
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "LlmClientError";
  }
}

function classifyFetchError(err: unknown): LlmClientError {
  if (err instanceof LlmClientError) return err;
  if (err instanceof Error) {
    const cause = (err as { cause?: { code?: string } }).cause;
    const code = cause?.code ?? "";
    if (
      code === "ECONNREFUSED" ||
      code === "ENOTFOUND" ||
      code === "EHOSTUNREACH" ||
      code === "ETIMEDOUT" ||
      code === "ECONNRESET"
    ) {
      return new LlmClientError("network", `LLM network error: ${code} (${err.message})`, err);
    }
    if (err.name === "AbortError" || /aborted|timeout/i.test(err.message)) {
      return new LlmClientError("timeout", `LLM call timed out: ${err.message}`, err);
    }
  }
  return new LlmClientError("unknown", `LLM call failed: ${String(err)}`, err);
}

function classifyHttpError(status: number, body: string): LlmClientError {
  // Treat as a "model" error (which triggers failover to fallbackModel) not only
  // when the model is missing, but also when LM Studio refuses to JIT-load it —
  // e.g. the RAM guardrail "Failed to load model … insufficient system resources".
  // Without this, such a 400 fell through to "unknown" and never failed over, so a
  // primary model that is only available on a remote GPU (daytime RTX box) would
  // hard-fail locally instead of dropping to the loaded local fallback model.
  if (
    /model.*not.*found|no.*model.*loaded|failed to load model|insufficient system resources|model loading was stopped/i.test(
      body,
    )
  ) {
    return new LlmClientError(
      "model",
      `LM Studio model error ${status}: ${body || "model not found"}`,
    );
  }
  // Ein 5xx ist immer ein Fehler auf Serverseite und löst ebenfalls den Wechsel
  // aus. Anlass: ein halb abgerissenes LM-Link-Gerät. LM Studio führt dessen
  // Modelle weiter in /v1/models, beantwortet Aufrufe aber mit einer nackten
  // HTML-Seite "Internal Server Error" — "Model … not found" steht nur im
  // Server-Log. Am 31.10./01.11.2026 scheiterten so 53 Läufe, ohne dass ein
  // einziger auf das laufende Fallback auswich.
  if (status >= 500) {
    return new LlmClientError("server", `LM Studio API error ${status}: ${body}`);
  }
  return new LlmClientError("unknown", `LM Studio API error ${status}: ${body}`);
}

/**
 * Rettet Antworten, die vollstaendig im Denkprotokoll gelandet sind.
 *
 * Reasoning-Modelle liefern `content: ""` und schreiben alles nach
 * `reasoning_content` — auch bei `finish_reason: "stop"`. Ohne diesen Rueckfall
 * reicht der Adapter eine leere Assistant-Nachricht in die Agentenschleife
 * weiter, und der Ausfall ist von aussen nicht zu sehen.
 *
 * Ein leeres `content` NEBEN `tool_calls` ist dagegen voellig normal — dort wird
 * bewusst nicht eingegriffen.
 */
function recoverReasoningOnlyMessage(message: AssistantMessage): AssistantMessage {
  const hasContent = typeof message.content === "string" && message.content.length > 0;
  const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
  const reasoning = message.reasoning_content;

  if (hasContent || hasToolCalls) return message;
  if (typeof reasoning !== "string" || reasoning.length === 0) return message;

  return { ...message, content: reasoning };
}

export async function callChatCompletion(req: CompletionRequest): Promise<CompletionResponse> {
  let response: Response;
  try {
    response = await fetch(`${req.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: req.model,
        messages: req.messages,
        tools: req.tools,
        tool_choice: req.toolChoice ?? "auto",
        stream: false,
        ...(req.reasoningEffort ? { reasoning_effort: req.reasoningEffort } : {}),
      }),
      signal: AbortSignal.timeout(req.timeoutMs),
      dispatcher: llmDispatcher(req.timeoutMs),
    } as RequestInit);
  } catch (err) {
    throw classifyFetchError(err);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => response.statusText);
    throw classifyHttpError(response.status, text);
  }

  const data = await response.json() as {
    choices: Array<{ message: AssistantMessage }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      completion_tokens_details?: { reasoning_tokens?: number };
    };
  };

  const message = data.choices[0]?.message;
  if (!message) throw new LlmClientError("unknown", "No message in response");

  return {
    message: recoverReasoningOnlyMessage(message),
    usage: data.usage
      ? {
          inputTokens: data.usage.prompt_tokens ?? 0,
          outputTokens: data.usage.completion_tokens ?? 0,
          ...(typeof data.usage.completion_tokens_details?.reasoning_tokens === "number"
            ? { reasoningTokens: data.usage.completion_tokens_details.reasoning_tokens }
            : {}),
        }
      : undefined,
  };
}

export interface StreamRequest {
  url: string;
  model: string;
  messages: ChatMessage[];
  timeoutMs: number;
  onToken: (token: string) => Promise<void>;
  /** Wie bei {@link CompletionRequest.reasoningEffort}. */
  reasoningEffort?: string;
}

export async function streamChatCompletion(req: StreamRequest): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`${req.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: req.model,
        messages: req.messages,
        stream: true,
        ...(req.reasoningEffort ? { reasoning_effort: req.reasoningEffort } : {}),
      }),
      signal: AbortSignal.timeout(req.timeoutMs),
      dispatcher: llmDispatcher(req.timeoutMs),
    } as RequestInit);
  } catch (err) {
    throw classifyFetchError(err);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => response.statusText);
    throw classifyHttpError(response.status, text);
  }

  const body = response.body;
  if (!body) throw new LlmClientError("unknown", "No response body");

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (data === "[DONE]") continue;

        try {
          const parsed = JSON.parse(data) as {
            choices?: Array<{ delta?: { content?: string } }>;
          };
          const token = parsed.choices?.[0]?.delta?.content;
          if (token) {
            fullText += token;
            await req.onToken(token);
          }
        } catch {
          // Skip malformed SSE
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  return fullText;
}

export type ProbeResult = { ok: true } | { ok: false; reason: string };

export async function probeEndpoint(url: string, timeoutMs: number): Promise<ProbeResult> {
  try {
    const response = await fetch(`${url}/v1/models`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return { ok: false, reason: `HTTP ${response.status} ${response.statusText}`.trim() };
    }
    return { ok: true };
  } catch (err) {
    if (err instanceof Error) {
      if (err.name === "AbortError" || /aborted|timeout/i.test(err.message)) {
        return { ok: false, reason: `timeout after ${timeoutMs}ms` };
      }
      const code = (err as { cause?: { code?: string } }).cause?.code;
      if (code) {
        return { ok: false, reason: `${code} (${err.message})` };
      }
      return { ok: false, reason: err.message };
    }
    return { ok: false, reason: String(err) };
  }
}
