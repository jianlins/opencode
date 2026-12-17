export * as ProviderDiscovery from "./provider-discovery.js";

import { makeLocationNode } from "@opencode/util/effect/app-node";
import { Context, Effect, Layer, Schema } from "effect";

export class NotFoundError extends Schema.TaggedError<NotFoundError>()(
  "ProviderDiscovery.NotFoundError",
  {
    providerID: Schema.String,
  },
) {}

/** Refreshes one provider's models and answers whether the provider has discovery configured. */
export type Refresher = (providerID: string) => Effect.Effect<boolean>;

export interface Interface {
  /** Fetches the provider's model list now, ignoring its cache. Fails when the provider doesn't discover models. */
  readonly refresh: (providerID: string) => Effect.Effect<void, NotFoundError>;
  /** Set by the discovery plugin, which owns the fetching and the cache. */
  readonly register: (refresher: Refresher) => Effect.Effect<void>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@opencode/ProviderDiscovery",
) {}

export const layer = Layer.sync(Service, () => {
  const state = { refresher: undefined as Refresher | undefined };
  return Service.of({
    register: (refresher) =>
      Effect.sync(() => {
        state.refresher = refresher;
      }),
    refresh: Effect.fn("ProviderDiscovery.refresh")(function* (providerID) {
      const found = state.refresher
        ? yield* state.refresher(providerID)
        : false;
      if (!found) return yield* new NotFoundError({ providerID });
    }),
  });
});

export const node = makeLocationNode({ service: Service, layer, deps: [] });
