/**
 * Mit `tool_choice: "auto"` antwortete qwen3.6 auf einen Weckruf fuer ein
 * konkretes Issue in 6 von 8 Messungen mit frei erfundenem Text, ohne ein
 * Werkzeug aufzurufen. Der Lauf galt als erfolgreich, das Issue blieb liegen und
 * Paperclip blockierte es als "missing disposition" (Kurs-Autor, WHI-11258 und
 * WHI-11328). Mit "required" waren es 8 von 8 Werkzeugaufrufe.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { execute } from "../src/server/execute.js";

const okModelsResponse = () => ({
  ok: true,
  status: 200,
  json: async () => ({ data: [{ id: "m" }] }),
});

const reply = (message: Record<string, unknown>) => ({
  ok: true,
  status: 200,
  json: async () => ({
    choices: [{ message: { role: "assistant", ...message }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  }),
});

const text = (content: string) => ({ content });
const toolCall = {
  content: null,
  tool_calls: [
    { id: "call-1", type: "function", function: { name: "kein_echtes_werkzeug", arguments: "{}" } },
  ],
};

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

/** Liefert die `tool_choice`-Werte aller Modellaufrufe mit Werkzeugen. */
function mockLlm(replies: Array<Record<string, unknown>>) {
  const choices: unknown[] = [];
  let index = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { body: string }) => {
    if (!String(url).includes("/chat/completions")) return okModelsResponse();
    const body = JSON.parse(init!.body);
    if (body.stream) throw new Error("kein Streaming im Test");
    choices.push(body.tool_choice);
    return reply(replies[Math.min(index++, replies.length - 1)]);
  }));
  return choices;
}

describe("execute — tool_choice beim Weckruf fuer ein Issue", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("verlangt einen Werkzeugaufruf, solange im Lauf noch keiner stattfand", async () => {
    const choices = mockLlm([text("erfundener Text")]);

    await execute(makeCtx(wake) as never);

    expect(choices[0]).toBe("required");
  });

  it("gibt die Wahl nach dem ersten Werkzeugaufruf frei, damit der Lauf enden kann", async () => {
    const choices = mockLlm([toolCall, text("Task WHI-1 marked as done.")]);

    const result = await execute(makeCtx(wake) as never);

    expect(choices).toEqual(["required", "auto"]);
    expect(result.summary).toBe("Task WHI-1 marked as done.");
  });

  it("laesst Weckrufe ohne Issue bei auto", async () => {
    const choices = mockLlm([text("No work assigned, exiting heartbeat.")]);

    await execute(makeCtx({}) as never);

    expect(choices).toEqual(["auto"]);
  });
});

/**
 * Mitten in der Arbeit schreibt das Modell "Now I will read the course file",
 * ohne das Werkzeug aufzurufen. Das galt als Endantwort: Der Adapter bat dann um
 * "Repeat your previous final answer", das Modell antwortete "noch keine finale
 * Antwort", und der Waechter setzte das Lektorat ohne Urteil auf blocked oder done.
 */
describe("execute — Text ohne Werkzeug bei offenem Issue", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  const call = (id: string, name: string, args: Record<string, unknown>) => ({
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  });
  const checkout = call("c-1", "paperclip_checkout_issue", { issueId: "uuid-1" });
  const close = call("c-2", "paperclip_update_issue", { issueId: "uuid-1", status: "done" });
  const narration = text("<think>Now I will read the course file.</think>");

  function mockRun(replies: Array<Record<string, unknown>>) {
    const choices: unknown[] = [];
    const prompts: string[] = [];
    const patches: Array<Record<string, unknown>> = [];
    let index = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { body?: string; method?: string }) => {
      if (String(url).includes("/chat/completions")) {
        const body = JSON.parse(init!.body!);
        prompts.push(String(body.messages[body.messages.length - 1].content ?? ""));
        if (body.stream) throw new Error("kein Streaming im Test");
        choices.push(body.tool_choice);
        return reply(replies[Math.min(index++, replies.length - 1)]);
      }
      if (init?.method === "PATCH") patches.push(JSON.parse(init.body!));
      return okModelsResponse();
    }));
    return { choices, prompts, patches };
  }

  const longCtx = () => {
    const ctx = makeCtx(wake);
    ctx.config.maxIterations = 12;
    return ctx;
  };

  it("schickt das Modell zurueck an die Arbeit, statt den Lauf zu beenden", async () => {
    const { choices, patches } = mockRun([checkout, narration, close, text("Task WHI-1 marked as done.")]);

    const result = await execute(longCtx() as never);

    expect(choices).toEqual(["required", "auto", "required", "auto"]);
    expect(result.summary).toBe("Task WHI-1 marked as done.");
    expect(patches.some((p) => String(p.comment ?? "").includes("post-run guard"))).toBe(false);
  });

  it("gibt nach drei Versuchen auf, damit kein Lauf endlos kreist", async () => {
    const { choices, patches } = mockRun([checkout, narration]);

    const result = await execute(longCtx() as never);

    expect(choices).toEqual(["required", "auto", "required", "required", "required"]);
    expect(result.exitCode).toBe(0);
    expect(patches.at(-1)?.status).toBe("blocked");
  });

  it("uebernimmt die Antwort direkt und fragt nicht nach einer Wiederholung", async () => {
    const { prompts } = mockRun([text("<think>intern</think>Fertig.")]);

    const result = await execute(makeCtx(wake) as never);

    expect(prompts.some((p) => p.includes("Repeat your previous"))).toBe(false);
    expect(result.summary).toBe("Fertig.");
  });

  it("schickt ohne geoeffnetes Issue nicht zurueck", async () => {
    const { choices } = mockRun([text("Keine Arbeit fuer mich.")]);

    await execute(makeCtx(wake) as never);

    expect(choices).toEqual(["required"]);
  });
});
