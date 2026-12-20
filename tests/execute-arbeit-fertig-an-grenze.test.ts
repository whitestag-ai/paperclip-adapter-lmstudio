/**
 * Der CEO setzte sein Issue im 20. von 20 Schritten auf `done` bzw. `blocked`,
 * die Sekretaerin schloss ihre Mail-Triage kurz vor dem Wallclock-Budget. Fuer
 * die Schlusszeile blieb kein Schritt, der Lauf galt als `max_iterations` bzw.
 * `run_deadline_exceeded` und Paperclip legte Recovery-Issues fuer laengst
 * erledigte Arbeit an (WHI-13362, 12.12.2026: 4 von 11 bzw. 4 von 7 Fehllaeufen).
 *
 * Regel: Hat jedes ausgecheckte Issue einen terminalen Status bekommen, ist die
 * Arbeit fertig — dann endet der Lauf an der Grenze erfolgreich.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execute } from "../src/server/execute.js";

const okResponse = () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: "m" }] }) });

const reply = (message: Record<string, unknown>) => ({
  ok: true,
  status: 200,
  json: async () => ({
    choices: [{ message: { role: "assistant", ...message }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  }),
});

const call = (id: string, name: string, args: Record<string, unknown>) => ({
  content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});
const checkout = call("c-1", "paperclip_checkout_issue", { issueId: "uuid-1" });
const closeDone = call("c-2", "paperclip_update_issue", { issueId: "uuid-1", status: "done" });
const closeBlocked = call("c-2", "paperclip_update_issue", { issueId: "uuid-1", status: "blocked" });
const keepWorking = call("c-3", "paperclip_update_issue", { issueId: "uuid-1", status: "in_progress" });

function makeCtx(config: Record<string, unknown>) {
  return {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Test Agent", adapterType: "lmstudio_local", adapterConfig: {} },
    config: {
      url: "http://primary:1234",
      defaultModel: "big",
      probeTimeoutMs: 200,
      probeRetryBackoffMs: 0,
      timeoutMs: 5000,
      ...config,
    },
    context: {
      paperclipApiUrl: "http://localhost:3100",
      paperclipWake: { reason: "issue_assigned", issue: { id: "uuid-1", identifier: "WHI-1", title: "T" } },
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    onLog: async () => {},
    authToken: "test-auth",
  };
}

/** Spielt die Antworten der Reihe nach ab; `afterReply` laeuft nach jeder Antwort. */
function mockRun(replies: Array<Record<string, unknown>>, afterReply?: (index: number) => void) {
  const patches: Array<Record<string, unknown>> = [];
  let index = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { body?: string; method?: string }) => {
    if (String(url).includes("/chat/completions")) {
      const i = Math.min(index++, replies.length - 1);
      afterReply?.(i);
      return reply(replies[i]);
    }
    if (init?.method === "PATCH") patches.push(JSON.parse(init.body!));
    return okResponse();
  }));
  return { patches };
}

describe("execute — Arbeit im letzten Schritt fertig", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("wertet max_iterations als Erfolg, wenn das Issue im letzten Schritt auf done ging", async () => {
    const { patches } = mockRun([checkout, closeDone]);

    const result = await execute(makeCtx({ maxIterations: 2 }) as never);

    expect(result.exitCode).toBe(0);
    expect(result.errorCode).toBeUndefined();
    expect(patches.some((p) => String(p.comment ?? "").includes("post-run guard"))).toBe(false);
  });

  it("wertet auch blocked als abgeschlossene Disposition", async () => {
    mockRun([checkout, closeBlocked]);

    const result = await execute(makeCtx({ maxIterations: 2 }) as never);

    expect(result.exitCode).toBe(0);
  });

  it("bleibt bei max_iterations, solange ein Issue offen ist", async () => {
    mockRun([checkout, keepWorking]);

    const result = await execute(makeCtx({ maxIterations: 2 }) as never);

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("max_iterations");
  });

  // Upstream (v2026.1214) haelt nach einem gescheiterten Legacy-Lauf alle
  // weiteren Weckrufe fest (`execution_recovery`), es sei denn, der Lauf endete
  // an der Schrittgrenze — erkannt nur an `stopReason: max_turns_exhausted`
  // (legacy-execution-recovery.ts:80). `max_iterations` allein kennt Upstream
  // nicht; am 19./20.12. standen dadurch CLAA-3939/3933 fest.
  it("meldet die Schrittgrenze als stopReason max_turns_exhausted", async () => {
    mockRun([checkout, keepWorking]);

    const result = await execute(makeCtx({ maxIterations: 2 }) as never);

    expect(result.errorCode).toBe("max_iterations");
    expect(result.resultJson).toEqual(expect.objectContaining({ stopReason: "max_turns_exhausted" }));
  });

  it("bleibt bei max_iterations, wenn nie ein Issue abgeschlossen wurde", async () => {
    mockRun([checkout]);

    const result = await execute(makeCtx({ maxIterations: 2 }) as never);

    expect(result.errorCode).toBe("max_iterations");
  });
});

describe("execute — Arbeit vor dem Wallclock-Budget fertig", () => {
  let offset = 0;
  beforeEach(() => {
    vi.restoreAllMocks();
    offset = 0;
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("wertet die Deadline als Erfolg, wenn das Issue schon terminal ist", async () => {
    // Nach der Abschluss-Antwort springt die Uhr ueber das Budget.
    mockRun([checkout, closeDone], (i) => { if (i === 1) offset = 10_000; });

    const result = await execute(makeCtx({ maxIterations: 10, maxRunSeconds: 5 }) as never);

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
  });

  it("bleibt beim Deadline-Fehler, solange das Issue offen ist", async () => {
    mockRun([checkout, keepWorking], (i) => { if (i === 1) offset = 10_000; });

    const result = await execute(makeCtx({ maxIterations: 10, maxRunSeconds: 5 }) as never);

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("run_deadline_exceeded");
  });
});
