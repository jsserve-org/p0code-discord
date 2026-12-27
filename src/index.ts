import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import manifest from "../manifest.json" with { type: "json" };
import { COMMANDS, makeCommands } from "./commands.ts";
import { type Config, parseConfig } from "./config.ts";
import {
  connectGateway,
  makeDiscordRest,
  parseInteraction,
  SetupError,
  type Socket,
} from "./discord.ts";
import { type Plugin, PluginContext, PluginError, type PluginHost } from "./host.ts";
import { revokeAccess, type SignIn, startSignIn } from "./oauth.ts";
import { type Access, makeP0code } from "./p0code.ts";
import { type Fetch, isObject, parseJson, safeMessage, UserError } from "./util.ts";

const Key = { botToken: "bot-token", config: "config", access: "p0code-access" } as const;
const RETRY_MS = 30_000;

/** Replaced by tests. */
export interface Network {
  readonly fetch: Fetch;
  readonly openSocket: (url: string) => Socket;
}

const day = (time: number) => new Date(time).toISOString().slice(0, 10);

const makeController = (host: PluginHost, network: Network) => {
  const run = Effect.runPromise;
  let stopped = false;
  let status = "";
  let stopBot = () => {};
  let signIn: SignIn | null = null;
  let signInStatus: string | null = null;

  const report = (message: string) => {
    if (stopped || message === status) return;
    status = message;
    void run(host.reportStatus(message));
  };
  const read = async (key: string) => Option.getOrUndefined(await run(host.storage.get(key)));
  const readConfig = async (): Promise<Config | null> => {
    try {
      return parseConfig(parseJson((await read(Key.config)) ?? ""));
    } catch {
      // Missing or unreadable: the plugin stays up, unconfigured, so it can be set again.
      return null;
    }
  };
  const readAccess = async (): Promise<Access | null> => {
    const saved = parseJson((await read(Key.access)) ?? "");
    return isObject(saved) &&
      typeof saved.token === "string" &&
      typeof saved.expiresAt === "number" &&
      typeof saved.write === "boolean"
      ? { token: saved.token, expiresAt: saved.expiresAt, write: saved.write }
      : null;
  };
  const origin = () => run(host.environment.localOrigin);
  const p0codeWith = (access: Access) => makeP0code({ origin, access, fetch: network.fetch });

  /** Replaces the running bot with one built from what is stored now. */
  const restart = async () => {
    stopBot();
    if (stopped) return;
    let active = true;
    let gateway: { readonly close: () => void } | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    stopBot = () => {
      active = false;
      clearTimeout(retry);
      gateway?.close();
    };
    const [botToken, config, access] = await Promise.all([
      read(Key.botToken),
      readConfig(),
      readAccess(),
    ]);
    if (!active) return;
    const missing = [
      botToken === undefined ? "setToken" : null,
      access === null ? "connect" : null,
      config === null ? "configure" : null,
    ].filter((action) => action !== null);
    if (botToken === undefined || config === null || access === null) {
      report(`Not set up. Still to run: ${missing.join(", ")}`);
      return;
    }

    const discord = makeDiscordRest(botToken, network.fetch);
    const start = async () => {
      const applicationId = await discord.applicationId();
      await discord.setCommands(applicationId, config.guildId, COMMANDS);
      const url = await discord.gatewayUrl();
      if (!active) return;
      const commands = makeCommands({
        config,
        applicationId,
        canWrite: access.write,
        discord,
        p0code: p0codeWith(access),
        audit: (entry) => void run(Effect.logInfo(`Discord control: ${entry}`)),
      });
      gateway = connectGateway({
        url,
        botToken,
        openSocket: network.openSocket,
        onStatus: (message) => {
          if (!active) return;
          report(
            `${message} · ${access.write ? "read and write" : "read-only"} p0code access until ${day(access.expiresAt)}`,
          );
        },
        onInteraction: (raw) => {
          const interaction = active ? parseInteraction(raw) : null;
          if (interaction === null) return;
          // Only Discord calls can fail here, and their errors carry no token.
          commands.handle(interaction).catch((error) => {
            void run(Effect.logWarning(`Discord control: ${safeMessage(error)}`));
          });
        },
      });
    };
    const attempt = () => {
      start().catch((error) => {
        if (!active) return;
        report(safeMessage(error));
        if (!(error instanceof SetupError)) retry = setTimeout(attempt, RETRY_MS);
      });
    };
    report("Connecting to Discord…");
    attempt();
  };

  const saveAccess = async (access: Access) => {
    const old = await readAccess();
    await run(host.storage.set(Key.access, JSON.stringify(access)));
    if (old !== null) await revokeAccess(network.fetch, await origin(), old).catch(() => {});
    await restart();
  };

  const requireAccess = async () => {
    const access = await readAccess();
    if (access === null) throw new UserError("Run the connect action first.");
    return access;
  };

  const actions: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {
    status: async () => {
      const access = await readAccess();
      return {
        status,
        signIn: signInStatus,
        botToken: (await read(Key.botToken)) === undefined ? "missing" : "saved",
        access:
          access === null
            ? null
            : { write: access.write, expiresAt: new Date(access.expiresAt).toISOString() },
        config: await readConfig(),
      };
    },
    setToken: async ({ token }) => {
      if (typeof token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
        throw new UserError('Pass {"token":"…"} with the bot token from the Developer Portal.');
      }
      await run(host.storage.set(Key.botToken, token));
      await restart();
      return { saved: true };
    },
    configure: async (input) => {
      const config = parseConfig(input);
      await run(host.storage.set(Key.config, JSON.stringify(config)));
      await restart();
      return config;
    },
    connect: async ({ access = "read" }) => {
      if (access !== "read" && access !== "write") {
        throw new UserError('access must be "read" or "write".');
      }
      signIn?.cancel();
      const started = await startSignIn({
        origin: await origin(),
        write: access === "write",
        fetch: network.fetch,
      });
      signIn = started;
      signInStatus = "Waiting for your approval in the browser.";
      const finish = (message: string) => {
        if (signIn === started) signInStatus = message;
      };
      started.result.then(saveAccess).then(
        () => finish("Connected to p0code."),
        (error) => finish(safeMessage(error)),
      );
      return { open: started.url, note: "Open this on the p0code machine within 5 minutes." };
    },
    projects: async () => p0codeWith(await requireAccess()).listProjects(),
    disconnect: async () => {
      signIn?.cancel();
      const access = await requireAccess();
      await run(host.storage.remove(Key.access));
      await restart();
      try {
        await revokeAccess(network.fetch, await origin(), access);
      } catch {
        throw new UserError(
          "Disconnected here, but p0code did not confirm. Revoke “Discord control plugin” in Settings → Sharing & access.",
        );
      }
      return { disconnected: true };
    },
  };

  return {
    restart,
    invoke: async (action: string, input: unknown): Promise<unknown> => {
      const handler = Object.hasOwn(actions, action) ? actions[action] : undefined;
      if (handler === undefined) {
        throw new UserError(`Unknown action. Use ${Object.keys(actions).join(", ")}.`);
      }
      return handler(isObject(input) ? input : {});
    },
    stop: () => {
      stopped = true;
      signIn?.cancel();
      stopBot();
    },
  };
};

const attempt = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({
    try: work,
    catch: (error) => new PluginError({ message: safeMessage(error) }),
  });

export const makePlugin = (network: Network): Plugin => ({
  manifest,
  start: Effect.gen(function* () {
    const controller = makeController(yield* PluginContext, network);
    yield* Effect.addFinalizer(() => Effect.sync(controller.stop));
    yield* attempt(controller.restart);
    return {
      invoke: (action, input) => attempt(() => controller.invoke(action, input)),
      routes: new Map<string, never>(),
    };
  }),
});

export default makePlugin({
  fetch: (url, init) => fetch(url, init),
  openSocket: (url) => new WebSocket(url),
});
