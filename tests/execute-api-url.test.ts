import { describe, it, expect } from "vitest";
import { resolvePaperclipApiUrl } from "../src/server/execute.js";

// Upstream-Paperclip (ab ~v2026.9) setzt context.paperclipApiUrl nicht mehr;
// nur unser Fork tat das. Ohne Rückfall auf die Server-Umgebung sprach der
// Adapter dann fest localhost:3100 an — in einer Sandbox also den Live-Server.
describe("resolvePaperclipApiUrl", () => {
  it("context.paperclipApiUrl hat Vorrang (Fork-Server)", () => {
    expect(
      resolvePaperclipApiUrl({ paperclipApiUrl: "http://127.0.0.1:3100" }, { PAPERCLIP_API_URL: "http://x:9" }),
    ).toBe("http://127.0.0.1:3100");
  });

  it("ohne Kontext PAPERCLIP_RUNTIME_API_URL — die für lokale Prozesse erreichbare Adresse", () => {
    // Der Fork-Server setzt PAPERCLIP_API_URL ggf. auf einen Cloudflare-Hostnamen,
    // der vom Mac selbst aus nicht erreichbar ist; RUNTIME ist dort Loopback.
    expect(
      resolvePaperclipApiUrl(
        {},
        { PAPERCLIP_RUNTIME_API_URL: "http://127.0.0.1:3100", PAPERCLIP_API_URL: "https://company.example.ai" },
      ),
    ).toBe("http://127.0.0.1:3100");
  });

  it("danach PAPERCLIP_API_URL", () => {
    expect(resolvePaperclipApiUrl({}, { PAPERCLIP_API_URL: "http://127.0.0.1:3102" })).toBe("http://127.0.0.1:3102");
  });

  it("danach Host und Port, auf denen der Server lauscht", () => {
    expect(resolvePaperclipApiUrl({}, { PORT: "3102", HOST: "127.0.0.1" })).toBe("http://127.0.0.1:3102");
    expect(resolvePaperclipApiUrl({}, { PAPERCLIP_LISTEN_PORT: "3105", PORT: "3102" })).toBe("http://localhost:3105");
  });

  it("Wildcard-Bind wird zu localhost", () => {
    expect(resolvePaperclipApiUrl({}, { HOST: "0.0.0.0", PORT: "3100" })).toBe("http://localhost:3100");
    expect(resolvePaperclipApiUrl({}, { HOST: "::", PORT: "3100" })).toBe("http://localhost:3100");
  });

  it("nur ganz ohne Angaben localhost:3100", () => {
    expect(resolvePaperclipApiUrl({}, {})).toBe("http://localhost:3100");
  });

  it("schneidet abschließendes /api und Schrägstriche ab — die Tool-Pfade beginnen mit /api", () => {
    expect(resolvePaperclipApiUrl({}, { PAPERCLIP_API_URL: "http://127.0.0.1:3102/api/" })).toBe(
      "http://127.0.0.1:3102",
    );
    expect(resolvePaperclipApiUrl({ paperclipApiUrl: "http://h:1/" }, {})).toBe("http://h:1");
  });

  it("leere Werte zählen nicht", () => {
    expect(resolvePaperclipApiUrl({ paperclipApiUrl: "" }, { PAPERCLIP_API_URL: "  ", PORT: "3102" })).toBe(
      "http://localhost:3102",
    );
  });
});
