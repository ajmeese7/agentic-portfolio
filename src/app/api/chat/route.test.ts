import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_STARTERS } from "@/content/chat-prompts";
import { buildSystemPrompt, type ChatMessage } from "@/lib/llm";

vi.mock(import("@/lib/llm"), async (importOriginal) => ({
  ...(await importOriginal()),
  buildSystemPrompt: vi.fn(),
}));

const starter = { role: "user", content: CHAT_STARTERS[0] } as const;
let post: typeof import("./route").POST;
const fetchModel = vi.fn<typeof fetch>();

function ask(...messages: ChatMessage[]) {
  const request = new Request("http://portfolio.test/api/chat", {
    method: "POST",
    body: JSON.stringify({ messages }),
  });
  return post(request);
}

function reply(text: string, finishReason = "stop") {
  const content = JSON.stringify({ choices: [{ delta: { content: text } }] });
  const finish = JSON.stringify({ choices: [{ finish_reason: finishReason }] });
  return `data: ${content}\n\ndata: ${finish}\n\ndata: [DONE]\n\n`;
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv("LLM_BASE_URL", "https://model.test/v1");
  vi.stubEnv("LLM_MODEL", "test-model");
  vi.stubGlobal("fetch", fetchModel);
  fetchModel.mockReset();
  fetchModel.mockImplementation(async () => new Response(reply("A complete reply.")));
  vi.mocked(buildSystemPrompt).mockResolvedValue("Profile and writing index");
  ({ POST: post } = await import("./route"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("starter reply cache", () => {
  it("reuses a completed starter reply across requests until it expires", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const first = await ask(starter);
    expect(await first.text()).toBe("A complete reply.");

    now.mockReturnValue(3_599_999);
    const cached = await ask(starter);
    expect(await cached.text()).toBe("A complete reply.");
    expect(cached.headers.get("cache-control")).toBe("no-store");
    expect(fetchModel).toHaveBeenCalledTimes(1);

    now.mockReturnValue(3_600_000);
    await (await ask(starter)).text();
    expect(fetchModel).toHaveBeenCalledTimes(2);
  });

  it("keeps questions separate and regenerates when the system prompt or model changes", async () => {
    await (await ask(starter)).text();
    fetchModel.mockResolvedValueOnce(new Response(reply("A different starter.")));
    const otherStarter = { role: "user", content: CHAT_STARTERS[1] } as const;
    expect(await (await ask(otherStarter)).text()).toBe("A different starter.");
    expect(await (await ask(starter)).text()).toBe("A complete reply.");

    vi.mocked(buildSystemPrompt).mockResolvedValue("Updated writing index");
    fetchModel.mockResolvedValueOnce(new Response(reply("An updated reply.")));
    expect(await (await ask(starter)).text()).toBe("An updated reply.");

    vi.stubEnv("LLM_MODEL", "updated-model");
    await (await ask(starter)).text();
    expect(fetchModel).toHaveBeenCalledTimes(4);
  });

  it("generates fresh replies to free-form questions and starters asked as follow-ups", async () => {
    const question = { role: "user", content: "A free-form question" } as const;
    const answer = { role: "assistant", content: "An earlier reply" } as const;
    await (await ask(starter)).text();
    for (let attempt = 0; attempt < 2; attempt++) {
      await (await ask(question)).text();
      await (await ask(question, answer, starter)).text();
    }
    expect(fetchModel).toHaveBeenCalledTimes(5);
  });

  it.each([
    ["an interrupted stream", reply("Partial reply.").replace("data: [DONE]\n\n", "")],
    ["a truncated reply", reply("Partial reply.", "length")],
    ["a malformed stream", `data: invalid\n\n${reply("Partial reply.")}`],
    ["an empty reply", reply(" ")],
  ])("does not cache %s", async (_case, body) => {
    fetchModel.mockResolvedValueOnce(new Response(body));
    await (await ask(starter)).text();
    expect(await (await ask(starter)).text()).toBe("A complete reply.");
    expect(fetchModel).toHaveBeenCalledTimes(2);
  });
});
