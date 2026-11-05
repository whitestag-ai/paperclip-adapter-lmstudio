/**
 * Das lokale Modell beantwortet einen Weckruf fuer ein konkretes Issue oft
 * sofort mit dem Satz fuer den leeren Eingang, ohne ein einziges Werkzeug
 * aufgerufen zu haben. Der Lauf gilt dann als erfolgreich, das Issue bleibt
 * liegen und Paperclip blockiert es als "missing disposition" (Kurs-Autor,
 * WHI-11258 und WHI-11328).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { execute } from "../src/server/execute.js";

const okModelsResponse = () => ({
  ok: true,
  status: 200,
  json: async () => ({ data: [{ id: "m" }] }),
});

const answer = (content: string) => ({
  ok: true,
  status: 200,
  json: async () => ({
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  }),
});

const EXIT = "No work assigned, exiting heartbeat.";

function makeCtx(context: Record<string, unknown>) {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Test Agent",
      adapterType: "lmstudio_local",
      adapterConfig: {},
    },
    config: {
      url: "http://primary:1234",
      defaultModel: "big",
      probeTimeoutMs: 200,
      probeRetryBackoffMs: 0,
      timeoutMs: 5000,
      maxIterations: 5,
    },
    context: { paperclipApiUrl: "http://localhost:3100", ...context },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    onLog: async () => {},
    authToken: "test-auth",
  };
}

const wake = {
  paperclipWake: {
    reason: "issue_assigned",
    issue: { id: "uuid-1", identifier: "WHI-1", title: "Kurs schreiben" },
  },
};

/** Antwortet der Reihe nach; das Wiederholen der Endantwort bekommt den echten Text. */
function mockLlm(replies: string[]) {
  const seen: Array<Array<{ role: string; content: unknown }>> = [];
  let index = 0;
  const fetchMock = vi.fn(async (url: string, init?: { body: string }) => {
    if (!String(url).includes("/chat/completions")) return okModelsResponse();
    const body = JSON.parse(init!.body);
    const last = body.messages[body.messages.length - 1];
    if (typeof last.content === "string" && last.content.startsWith("Repeat your previous")) {
      throw new Error("kein Streaming im Test");
    }
    seen.push(body.messages);
    return answer(replies[Math.min(index++, replies.length - 1)]);
  });
  vi.stubGlobal("fetch", fetchMock);
  return seen;
}

const korrekturen = (messages: Array<{ role: string; content: unknown }>) =>
  messages.filter((m) => m.role === "user" && String(m.content).includes("without calling any tool"));

describe("execute — Weckruf fuer ein Issue ohne Werkzeugaufruf", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("schickt das Modell einmal zurueck an die Arbeit und nennt das Issue", async () => {
    const seen = mockLlm([EXIT, "Task WHI-1 marked as done."]);

    const result = await execute(makeCtx(wake) as never);

    expect(seen).toHaveLength(2);
    const korrektur = korrekturen(seen[1]);
    expect(korrektur).toHaveLength(1);
    expect(String(korrektur[0].content)).toContain("WHI-1");
    expect(result.summary).toBe("Task WHI-1 marked as done.");
  });

  it("korrigiert nur einmal, damit kein Lauf endlos Modellaufrufe verbraucht", async () => {
    const seen = mockLlm([EXIT, EXIT, EXIT]);

    const result = await execute(makeCtx(wake) as never);

    expect(seen).toHaveLength(2);
    expect(result.exitCode).toBe(0);
  });

  it("laesst Weckrufe ohne Issue unveraendert enden", async () => {
    const seen = mockLlm([EXIT, "darf nicht gefragt werden"]);

    const result = await execute(makeCtx({}) as never);

    expect(seen).toHaveLength(1);
    expect(result.summary).toBe(EXIT);
  });
});
