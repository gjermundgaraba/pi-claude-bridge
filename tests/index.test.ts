import { describe, expect, it, vi } from "vite-plus/test";

import { createClaudeBridge } from "../index.js";
import {
  assistantMessage,
  init,
  messageStart,
  successResult,
  textBlock,
} from "./fixtures/sdk.js";
import { fakeQueryFunction, testModel, transcript } from "./helpers.js";
import type { FakeQuery } from "./helpers.js";
import { createExtensionHost } from "./support/extension-host.js";

const SESSION_ID = "pi-session";

const loaded = async () => {
  const fake = fakeQueryFunction();

  const host = createExtensionHost(createClaudeBridge(fake.run), {
    sessionId: SESSION_ID,
  });

  await host.ready;

  const provider = host.getRegisteredNativeProviders().get("claude-bridge");

  const ask = async (sessionId: string): Promise<FakeQuery> => {
    const count = fake.queries.length;

    provider?.streamSimple(
      testModel(),
      transcript({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }),
      { sessionId }
    );

    return await vi.waitFor(() => {
      const started = fake.queries[count];

      if (started === undefined) {
        throw new Error("no query started");
      }

      return started;
    });
  };

  return { host, provider, ask };
};

describe("createClaudeBridge", () => {
  it("registers the native provider with its models at load", async () => {
    const { provider } = await loaded();

    expect(provider?.getModels().length).toBeGreaterThan(0);
  });

  describe("the session lifecycle", () => {
    it("runs the session's queries in its cwd from start until shutdown", async () => {
      const { host, ask } = await loaded();
      const ctx = host.createContext({ cwd: "/projects/session-cwd" });

      await host.emitSessionStart(ctx);

      const during = await ask(SESSION_ID);

      expect(during.params.options.cwd).toBe("/projects/session-cwd");

      await host.emitSessionShutdown(ctx);

      const after = await ask(SESSION_ID);

      expect(after.params.options.cwd).toBe(process.cwd());
    });

    it("ends the session's conversation at shutdown, and only that one", async () => {
      const { host, ask } = await loaded();
      const own = await ask(SESSION_ID);
      const other = await ask("other-session");

      await host.emitSessionShutdown();

      expect(own.closed).toBe(true);
      expect(other.closed).toBe(false);
    });
  });

  it("counts a request a later one in the same message replaced, for its own session only", async () => {
    const { host, ask } = await loaded();

    await host.emitSessionStart(host.createContext());

    for (const [sessionId, stalledInput] of [
      ["other-session", 99],
      [SESSION_ID, 10],
    ] as const) {
      const query = await ask(sessionId);

      for (const message of [
        init("cc-1"),
        messageStart("msg_stalled", { input_tokens: stalledInput }),
        assistantMessage("msg_retry", [textBlock("hi")], undefined, {
          input_tokens: 12,
        }),
        successResult("hi"),
      ]) {
        query.push(message);
      }

      query.end();
    }

    await vi.waitFor(() => {
      expect(host.getAppendedUsage()).toMatchObject([
        {
          kind: "claude-code",
          provider: "claude-bridge",
          model: testModel().id,
          usage: { input: 10 },
        },
      ]);
    });
  });
});
