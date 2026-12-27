/**
 * The part of p0code's plugin API (version 1) this plugin uses. `@t3tools/plugin-api` is not
 * published, so these types are copied from it; the host matches PluginContext by its key.
 */
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Scope from "effect/Scope";

/** The message is shown to people, so it must never hold a secret. */
export class PluginError extends Data.TaggedError("PluginError")<{ readonly message: string }> {}

export interface PluginHost {
  /** Values kept in the server's secret store, namespaced to the plugin. */
  readonly storage: {
    readonly get: (key: string) => Effect.Effect<Option.Option<string>, Error>;
    readonly set: (key: string, value: string) => Effect.Effect<void, Error>;
    readonly remove: (key: string) => Effect.Effect<void, Error>;
  };
  readonly reportStatus: (message: string | null) => Effect.Effect<void>;
  readonly environment: {
    /** This server's own loopback HTTP origin. */
    readonly localOrigin: Effect.Effect<string, Error>;
  };
}

export class PluginContext extends Context.Service<PluginContext, PluginHost>()(
  "@t3tools/plugin-api/PluginContext",
) {}

export interface StartedPlugin {
  readonly invoke: (action: string, input: unknown) => Effect.Effect<unknown, PluginError>;
  readonly routes: ReadonlyMap<string, never>;
}

export interface Plugin {
  readonly manifest: typeof import("../manifest.json");
  /** Runs in the plugin's scope; the host closes it to stop the plugin. */
  readonly start: Effect.Effect<StartedPlugin, PluginError, PluginContext | Scope.Scope>;
}
