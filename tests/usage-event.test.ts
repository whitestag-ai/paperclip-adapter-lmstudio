/**
 * Denkquote ohne Prompt-Protokollierung.
 *
 * Seit dem 15.12.2026 hat LM Studio `logSensitiveData` aus — in den Server-Logs
 * steht nur noch `Generated prediction: [Sensitive]`, die Reasoning-Token sind
 * dort verloren. LM Studio liefert sie aber weiter in jeder API-Antwort
 * (`usage.completion_tokens_details.reasoning_tokens`). Der Adapter schreibt sie
 * deshalb je Aufruf als `kind: "usage"`-Zeile ins Run-Log — nur Zahlen, kein
 * Inhalt. Der LLM-Nutzungsreport zaehlt diese Zeilen; das Transcript zeigt sie nicht.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { callChatCompletion } from "../src/server/llm-client.js";
import { execute } from "../src/server/execute.js";
import { createStdoutParser } from "../src/ui-parser.js";

const antwort = (usage: Record<string, unknown>) => ({
  ok: true,
  status: 200,
  json: async () => ({
    choices: [{ message: { role: "assistant", content: "Fertig." }, finish_reason: "stop" }],
    usage,
  }),
});

const CALL = {
  url: "http://localhost:1234",
  model: "qwen3.6-35b-a3b-mlx",
  messages: [{ role: "user" as const, content: "17*23?" }],
  tools: [],
  timeoutMs: 30000,
};

describe("llm-client — reasoningTokens", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("uebernimmt reasoning_tokens aus completion_tokens_details", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(antwort({
      prompt_tokens: 24, completion_tokens: 424,
      completion_tokens_details: { reasoning_tokens: 418 },
    })));
    const r = await callChatCompletion(CALL);
    expect(r.usage).toEqual({ inputTokens: 24, outputTokens: 424, reasoningTokens: 418 });
  });

  it("laesst reasoningTokens weg, wenn LM Studio das Feld nicht liefert (unbekannt != 0)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(antwort({ prompt_tokens: 3, completion_tokens: 2 })));
    const r = await callChatCompletion(CALL);
    expect(r.usage).toEqual({ inputTokens: 3, outputTokens: 2 });
  });

  it("uebernimmt auch eine echte 0 (Denken aus)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(antwort({
      prompt_tokens: 3, completion_tokens: 2, completion_tokens_details: { reasoning_tokens: 0 },
    })));
    const r = await callChatCompletion(CALL);
    expect(r.usage?.reasoningTokens).toBe(0);
  });
});

describe("execute — usage-Zeile im Run-Log", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("schreibt je LLM-Aufruf Modell und Token-Zahlen, aber keinen Inhalt", async () => {
    const logs: string[] = [];
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: "big" }] }) })
      .mockResolvedValue(antwort({
        prompt_tokens: 24, completion_tokens: 424,
        completion_tokens_details: { reasoning_tokens: 418 },
      })));

    await execute({
      runId: "run-1",
      agent: { id: "a", companyId: "c", name: "T", adapterType: "lmstudio_local", adapterConfig: {} },
      config: { url: "http://primary:1234", defaultModel: "big", probeTimeoutMs: 200,
                probeRetryBackoffMs: 0, timeoutMs: 5000, maxIterations: 3 },
      context: { paperclipApiUrl: "http://localhost:3100" },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      onLog: async (_s: string, chunk: string) => { logs.push(chunk); },
      authToken: "x",
    } as never);

    const usage = logs
      .flatMap((c) => c.split("\n"))
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l))
      .filter((e) => e.kind === "usage");
    expect(usage).toEqual([
      { kind: "usage", model: "big", inputTokens: 24, outputTokens: 424, reasoningTokens: 418 },
    ]);
  });
});

describe("ui-parser — usage-Zeilen erscheinen nicht im Transcript", () => {
  it("verwirft kind=usage", () => {
    const p = createStdoutParser();
    const zeile = JSON.stringify({ kind: "usage", model: "m", inputTokens: 1, outputTokens: 2, reasoningTokens: 1 });
    expect(p.parseLine(zeile, "2026-12-16T18:00:00Z")).toEqual([]);
  });
});
