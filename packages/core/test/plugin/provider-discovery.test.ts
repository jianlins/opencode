import { Config } from "@opencode/core/config";
import { ConfigProviderPlugin } from "@opencode/core/config/plugin/provider";
import { Model } from "@opencode/core/model";
import { Plugin } from "@opencode/core/plugin";
import { PluginHost } from "@opencode/core/plugin/host";
import {
  DiscoveryPlugin,
  parse,
} from "@opencode/core/plugin/provider/discovery";
import { Provider } from "@opencode/core/provider";
import { ProviderDiscovery } from "@opencode/core/provider-discovery";
import { Document, Info } from "@opencode/schema/config";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { eventually } from "../lib/eventually";
import { testEffect } from "../lib/effect";
import { PluginTestLayer } from "./fixture";

const it = testEffect(PluginTestLayer);
const providerID = Provider.ID.make("local");
const decode = Schema.decodeUnknownSync(Info);
const none = { include: [], exclude: [] };

const llamaCpp = {
  models: [
    { name: "Model-Q4", capabilities: ["completion", "multimodal"] },
    { name: "embedder", capabilities: ["embedding"] },
  ],
  data: [
    {
      id: "Model-Q4",
      architecture: { input_modalities: ["text", "image", "video"] },
      meta: { n_ctx: 131072, n_ctx_train: 1048576 },
    },
    { id: "embedder", meta: { n_ctx: 512 } },
  ],
};

describe("parse", () => {
  test("reads llama.cpp's runtime context and input modalities, and skips embedding models", () => {
    expect(parse(llamaCpp, none)).toEqual([
      { id: "Model-Q4", context: 131072, image: true, video: true },
    ]);
  });

  test("takes the first context field present, in priority order", () => {
    const context = (fields: object) =>
      parse({ data: [{ id: "m", ...fields }] }, none)[0]?.context;
    expect(
      context({
        meta: { n_ctx: 1, n_ctx_train: 5 },
        context_length: 2,
        max_model_len: 3,
        max_input_tokens: 4,
      }),
    ).toBe(1);
    expect(
      context({ context_length: 2, max_model_len: 3, max_input_tokens: 4 }),
    ).toBe(2);
    expect(context({ max_model_len: 3, max_input_tokens: 4 })).toBe(3);
    expect(context({ max_input_tokens: 4, meta: { n_ctx_train: 5 } })).toBe(4);
    expect(context({ meta: { n_ctx_train: 5 } })).toBe(5);
    expect(context({})).toBe(128_000);
    expect(context({ context_length: 0, max_model_len: null })).toBe(128_000);
  });

  test("reads plain OpenAI, OpenRouter and Ollama-style responses", () => {
    expect(
      parse(
        { data: [{ id: "gpt", object: "model", owned_by: "openai" }] },
        none,
      ),
    ).toEqual([{ id: "gpt", context: 128_000, image: false, video: false }]);
    expect(
      parse(
        {
          data: [
            {
              id: "a",
              context_length: 4096,
              architecture: {
                input_modalities: ["text", "image"],
                output_modalities: ["text"],
              },
            },
            {
              id: "img",
              architecture: {
                input_modalities: ["text"],
                output_modalities: ["image"],
              },
            },
          ],
        },
        none,
      ),
    ).toEqual([{ id: "a", context: 4096, image: true, video: false }]);
    expect(
      parse(
        {
          models: [{ model: "m", capabilities: ["completion", "multimodal"] }],
          data: [{ id: "m" }],
        },
        none,
      ),
    ).toMatchObject([{ id: "m", image: true }]);
  });

  test("applies include and exclude globs to model IDs", () => {
    const body = {
      data: [{ id: "qwen-7b" }, { id: "qwen-embed" }, { id: "llama" }],
    };
    expect(
      parse(body, { include: ["qwen*"], exclude: ["*embed*"] }).map(
        (model) => model.id,
      ),
    ).toEqual(["qwen-7b"]);
    expect(
      parse(body, { include: [], exclude: ["llama"] }).map((model) => model.id),
    ).toEqual(["qwen-7b", "qwen-embed"]);
  });
});

const server = Effect.acquireRelease(
  Effect.sync(() => {
    const state = {
      status: 200,
      body: llamaCpp as unknown,
      requests: [] as {
        readonly path: string;
        readonly authorization: string | null;
      }[],
    };
    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        state.requests.push({
          path: new URL(request.url).pathname,
          authorization: request.headers.get("authorization"),
        });
        return new URL(request.url).pathname === "/v1/models"
          ? state.status === 200
            ? Response.json(state.body)
            : new Response(null, { status: state.status })
          : new Response(null, { status: 404 });
      },
    });
    return { state, server, baseURL: `${server.url.origin}/v1` };
  }),
  ({ server }) => Effect.promise(() => server.stop(true)),
);

// The flag is off outside local and dev builds, so each test turns it on the way a user would.
const configure = Effect.fn(function* (providers: unknown) {
  const config = yield* Config.Test;
  yield* config.setEntries([
    new Document({
      type: "document",
      info: decode({ experimental: { provider_discovery: true }, providers }),
    }),
  ]);
});

const install = Effect.fn(function* () {
  const plugin = yield* Plugin.Service;
  const host = yield* PluginHost.make(plugin, "test");
  yield* DiscoveryPlugin.effect(host);
  // Config's plugin activates after the built-in provider plugins, as it does in the app.
  yield* ConfigProviderPlugin.Plugin.effect(host);
});

const modelIDs = Effect.gen(function* () {
  const models = yield* Model.Service;
  return (yield* models.all())
    .filter((model) => model.providerID === providerID)
    .map((model): string => model.id)
    .toSorted();
});

const discovered = (id: string) =>
  Effect.gen(function* () {
    const models = yield* Model.Service;
    return yield* eventually(
      models.get(providerID, Model.ID.make(id)),
      (model) => model !== undefined,
    );
  });

describe("DiscoveryPlugin", () => {
  it.effect(
    "fills a provider's models from /models with its key, and manual config wins",
    () =>
      Effect.gen(function* () {
        const llm = yield* server;
        yield* configure({
          local: {
            settings: { baseURL: llm.baseURL, apiKey: "sk-local" },
            discover: true,
            models: { "Model-Q4": { name: "Mine", limit: { context: 65536 } } },
          },
        });
        yield* install();

        const models = yield* Model.Service;
        // The configured model exists before discovery answers, so wait for the discovered capabilities.
        const model = yield* eventually(
          models.get(providerID, Model.ID.make("Model-Q4")),
          (model) => model?.capabilities.input.includes("video") === true,
        );
        expect(llm.state.requests[0]).toEqual({
          path: "/v1/models",
          authorization: "Bearer sk-local",
        });
        expect(model).toMatchObject({
          name: "Mine",
          capabilities: {
            tools: true,
            input: ["text", "image", "video"],
            output: ["text"],
          },
          limit: { context: 65536 },
        });
        expect(yield* modelIDs).toEqual(["Model-Q4"]);
      }),
  );

  it.effect("sends no Authorization header without a key", () =>
    Effect.gen(function* () {
      const llm = yield* server;
      yield* configure({
        local: {
          settings: { baseURL: llm.baseURL },
          discover: { include: ["Model*"] },
        },
      });
      yield* install();

      expect((yield* discovered("Model-Q4"))?.limit.context).toBe(131072);
      expect(llm.state.requests[0]?.authorization).toBeNull();
    }),
  );

  it.effect(
    "keeps the configured models when the server refuses, and never retries",
    () =>
      Effect.gen(function* () {
        const llm = yield* server;
        llm.state.status = 401;
        yield* configure({
          local: {
            settings: { baseURL: llm.baseURL },
            discover: true,
            models: { manual: { name: "Manual" } },
          },
        });
        yield* install();

        yield* eventually(
          Effect.sync(() => llm.state.requests.length),
          (count) => count > 0,
        );
        expect((yield* discovered("manual"))?.name).toBe("Manual");
        expect(yield* modelIDs).toEqual(["manual"]);
        expect(llm.state.requests).toHaveLength(1);
      }),
  );

  it.effect(
    "drops a model that disappeared from the server when refreshed",
    () =>
      Effect.gen(function* () {
        const llm = yield* server;
        const discovery = yield* ProviderDiscovery.Service;
        yield* configure({
          local: { settings: { baseURL: llm.baseURL }, discover: true },
        });
        yield* install();
        yield* discovered("Model-Q4");

        llm.state.body = { data: [{ id: "next", context_length: 4096 }] };
        yield* discovery.refresh(providerID);

        expect(
          yield* eventually(modelIDs, (ids) => ids.join() === "next"),
        ).toEqual(["next"]);
        expect((yield* discovered("next"))?.limit.context).toBe(4096);
      }),
  );

  it.effect("refresh fails for a provider without discovery", () =>
    Effect.gen(function* () {
      const llm = yield* server;
      const discovery = yield* ProviderDiscovery.Service;
      yield* configure({ local: { settings: { baseURL: llm.baseURL } } });
      yield* install();

      expect(
        (yield* discovery.refresh(providerID).pipe(Effect.flip))._tag,
      ).toBe("ProviderDiscovery.NotFoundError");
    }),
  );
});
