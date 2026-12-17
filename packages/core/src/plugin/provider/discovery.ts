import { define } from "@opencode/plugin/effect/plugin";
import type { Document } from "@opencode/schema/config";
import { Duration, Effect, Option, Schema, Stream } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { App } from "../../app.js";
import { Config } from "../../config.js";
import { Flag } from "../../flag.js";
import { Model } from "../../model.js";
import { Provider } from "../../provider.js";
import { ProviderDiscovery } from "../../provider-discovery.js";
import { SharedCache } from "../../shared-cache.js";
import type { PluginInternal } from "../internal.js";
import { foldSettings } from "./configured.js";
import { activeCredential } from "./credential-settings.js";

const modelPackage = "@opencode/ai/providers/openai-compatible";
const defaultContext = 128_000;
const defaultTTL = 3600;
const requestTimeout = "5 seconds";
// Expired entries are refreshed in the background, so this only bounds how late a TTL change is noticed.
const pollInterval = Duration.minutes(1);

export type Discovered = {
  readonly id: string;
  readonly context: number;
  readonly image: boolean;
  readonly video: boolean;
};

type Filter = {
  readonly include: readonly string[];
  readonly exclude: readonly string[];
};

const Count = Schema.optional(Schema.NullOr(Schema.Number));
const Modalities = Schema.optional(Schema.NullOr(Schema.Array(Schema.String)));
const Item = Schema.Struct({
  id: Schema.NonEmptyString,
  context_length: Count,
  max_model_len: Count,
  max_input_tokens: Count,
  meta: Schema.optional(
    Schema.NullOr(Schema.Struct({ n_ctx: Count, n_ctx_train: Count })),
  ),
  architecture: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        input_modalities: Modalities,
        output_modalities: Modalities,
      }),
    ),
  ),
});
// llama.cpp also answers with Ollama's shape, which is the only place it reports `multimodal`.
const Native = Schema.Struct({
  name: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  capabilities: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});
const List = Schema.Struct({
  data: Schema.Array(Schema.Unknown),
  models: Schema.optional(Schema.Array(Schema.Unknown)),
});
const decodeItem = Schema.decodeUnknownOption(Item);
const decodeNative = Schema.decodeUnknownOption(Native);

class Unavailable extends Schema.TaggedError<Unavailable>()(
  "ProviderDiscovery.Unavailable",
  {
    reason: Schema.String,
  },
) {}

/** Turns a list-models response into models, skipping embedding-only ones and applying `filter`. */
export function parse(
  body: typeof List.Type,
  filter: Filter,
): readonly Discovered[] {
  const natives = (body.models ?? []).flatMap((raw) =>
    Option.toArray(decodeNative(raw)),
  );
  const include = filter.include.map(glob);
  const exclude = filter.exclude.map(glob);
  return body.data.flatMap((raw) => {
    const item = Option.getOrUndefined(decodeItem(raw));
    if (!item) return [];
    if (include.length > 0 && !include.some((pattern) => pattern.test(item.id)))
      return [];
    if (exclude.some((pattern) => pattern.test(item.id))) return [];
    const capabilities = natives.find(
      (native) => native.name === item.id || native.model === item.id,
    )?.capabilities;
    const output = item.architecture?.output_modalities;
    if (output && !output.includes("text")) return [];
    if (
      capabilities?.includes("embedding") &&
      !capabilities.includes("completion")
    )
      return [];
    const input = item.architecture?.input_modalities;
    return [
      {
        id: item.id,
        context:
          [
            item.meta?.n_ctx,
            item.context_length,
            item.max_model_len,
            item.max_input_tokens,
            item.meta?.n_ctx_train,
          ].find(
            (value): value is number => typeof value === "number" && value > 0,
          ) ?? defaultContext,
        image: input
          ? input.includes("image")
          : (capabilities?.includes("multimodal") ?? false),
        video: input?.includes("video") ?? false,
      },
    ];
  });
}

export const DiscoveryPlugin = define({
  id: "opencode.provider.discovery",
  effect: Effect.fn(function* (ctx) {
    if (!(yield* Flag.enabled("provider_discovery"))) return;
    const config = yield* Config.Service;
    const cache = yield* SharedCache.Service;
    const discovery = yield* ProviderDiscovery.Service;
    const client = yield* HttpClient.HttpClient
    const http = HttpClient.filterStatusOk(client);
    const state = {
      models: new Map<string, readonly Discovered[]>(),
      inputs: "",
    };

    const targets = Effect.fnUntraced(function* () {
      const entries = yield* config.entries();
      const providers = entries
        .filter((entry): entry is Document => entry.type === "document")
        .flatMap((entry) => Object.entries(entry.info.providers ?? {}));
      return yield* Effect.forEach(
        Array.from(Map.groupBy(providers, ([id]) => id)),
        Effect.fnUntraced(function* ([providerID, group]) {
          const items = group.map(([, item]) => item);
          const discover = items.findLast(
            (item) => item.discover !== undefined,
          )?.discover;
          const baseURL = foldSettings(entries, providerID, undefined)?.baseURL;
          if (!discover || typeof baseURL !== "string") return [];
          const options = typeof discover === "object" ? discover : {};
          const { credential } = yield* activeCredential(ctx, providerID);
          const apiKey =
            (credential?.type === "key" ? credential.key : undefined) ??
            items
              .flatMap((item) => item.env ?? [])
              .map((name) => process.env[name])
              .find(Boolean) ??
            apiKeySetting(foldSettings(entries, providerID, undefined));
          return [
            {
              providerID,
              baseURL: baseURL.replace(/\/+$/, ""),
              apiKey,
              headers: items.reduce<Record<string, string> | undefined>(
                (headers, item) => Provider.mergeHeaders(headers, item.headers),
                undefined,
              ),
              ttl: Duration.seconds(options.ttl ?? defaultTTL),
              filter: {
                include: options.include ?? [],
                exclude: options.exclude ?? [],
              },
            },
          ];
        }),
      ).pipe(Effect.map((all) => all.flat()));
    });

    // Runs in the background, so a slow or failing server never delays a session: it keeps the previous list.
    const refresh = Effect.fnUntraced(function* (
      force: boolean,
      only?: string,
    ) {
      const current = yield* targets();
      const stale = Array.from(state.models.keys()).filter(
        (id) => !current.some((target) => target.providerID === id),
      );
      const results = yield* Effect.forEach(
        current.filter(
          (target) => only === undefined || target.providerID === only,
        ),
        (target) =>
          cache
            .get({
              key: `discovery:${target.providerID}:${target.baseURL}:${SharedCache.fingerprint(target.apiKey ?? "")}:${SharedCache.fingerprint(JSON.stringify(target.headers ?? {}))}:${JSON.stringify(target.filter)}`,
              interval: target.ttl,
              force,
              load: fetchModels(http, target, ctx.app),
            })
            .pipe(
              Effect.tapError((error) =>
                Effect.logWarning("provider model discovery failed", {
                  provider: target.providerID,
                  error,
                }),
              ),
              Effect.option,
              Effect.map((models) => [target.providerID, models] as const),
            ),
        { concurrency: "unbounded" },
      );
      const changed =
        stale.length > 0 ||
        results.some(
          ([id, models]) =>
            Option.isSome(models) &&
            JSON.stringify(models.value) !==
              JSON.stringify(state.models.get(id)),
        );
      stale.forEach((id) => state.models.delete(id));
      results.forEach(([id, models]) => {
        if (Option.isSome(models)) state.models.set(id, models.value);
      });
      if (changed) yield* ctx.provider.reload();
      return (
        only === undefined ||
        current.some((target) => target.providerID === only)
      );
    });
    yield* discovery.register((providerID) => refresh(true, providerID));

    // A model that disappears from the server is dropped on refresh, so each discovered list is the full base layer.
    yield* ctx.provider.transform((providers) => {
      for (const [providerID, models] of state.models) {
        providers.update(providerID, (provider) => {
          provider.package ??= modelPackage;
          provider.activation = "enabled";
        });
        for (const item of models) {
          providers.models.update(providerID, item.id, (model) => {
            model.modelID = Model.ID.make(item.id);
            model.name = item.id;
            model.capabilities = {
              tools: true,
              input: [
                "text",
                ...(item.image ? ["image"] : []),
                ...(item.video ? ["video"] : []),
              ],
              output: ["text"],
            };
            model.limit.context = item.context;
          });
        }
      }
    });

    const fingerprint = Effect.fnUntraced(function* () {
      return JSON.stringify(
        (yield* targets()).map((target) => ({
          ...target,
          apiKey: SharedCache.fingerprint(target.apiKey ?? ""),
        })),
      );
    });
    state.inputs = yield* fingerprint();
    yield* ctx.event
      .subscribe({ types: ["config.updated", "integration.updated"] })
      .pipe(
        Stream.runForEach(() =>
          Effect.gen(function* () {
            const next = yield* fingerprint();
            if (next === state.inputs) return;
            state.inputs = next;
            yield* refresh(false);
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
    yield* refresh(false).pipe(
      Effect.andThen(Effect.sleep(pollInterval)),
      Effect.forever,
      Effect.forkScoped,
    );
  }),
} satisfies PluginInternal.InternalPlugin);

function fetchModels(
  http: HttpClient.HttpClient,
  target: {
    readonly baseURL: string;
    readonly apiKey: string | undefined;
    readonly headers: Readonly<Record<string, string>> | undefined;
    readonly filter: Filter;
  },
  app: App.Info,
) {
  // Failures are mapped to a plain error so the shared cache doesn't retry them: discovery makes one attempt.
  return http
    .execute(
      HttpClientRequest.get(`${target.baseURL}/models`).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.setHeader("User-Agent", App.useragent(app)),
        HttpClientRequest.setHeaders(target.headers ?? {}),
        (request) =>
          target.apiKey
            ? HttpClientRequest.bearerToken(request, target.apiKey)
            : request,
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(List)),
      Effect.timeout(requestTimeout),
      Effect.map((body) => parse(body, target.filter)),
      Effect.mapError((error) => new Unavailable({ reason: String(error) })),
    );
}

function apiKeySetting(settings: Provider.Settings | undefined) {
  return typeof settings?.apiKey === "string" && settings.apiKey !== ""
    ? settings.apiKey
    : undefined;
}

function glob(pattern: string) {
  return new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")}$`,
  );
}
