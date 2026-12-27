/** Discord's REST API and Gateway, version 10: only what slash commands need. */
import { type Fetch, isObject, type Json, parseJson, UserError } from "./util.ts";

const API = "https://discord.com/api/v10";

export interface Interaction {
  readonly id: string;
  /** Answers this interaction for 15 minutes. Never log it. */
  readonly token: string;
  readonly type: number;
  readonly applicationId: string;
  readonly guildId: string | null;
  readonly channelId: string | null;
  readonly userId: string | null;
  readonly data: Json;
}

/** Null for anything malformed. Users outside a server have no `member` and so no `userId`. */
export const parseInteraction = (raw: unknown): Interaction | null => {
  if (!isObject(raw)) return null;
  const { id, token, type, application_id: applicationId } = raw;
  if (
    typeof id !== "string" ||
    typeof token !== "string" ||
    typeof type !== "number" ||
    typeof applicationId !== "string"
  ) {
    return null;
  }
  const user = isObject(raw.member) && isObject(raw.member.user) ? raw.member.user : {};
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    id,
    token,
    type,
    applicationId,
    guildId: text(raw.guild_id),
    channelId: text(raw.channel_id),
    userId: text(user.id),
    data: isObject(raw.data) ? raw.data : {},
  };
};

export interface DiscordApi {
  /** The first answer, due within three seconds. */
  readonly respond: (interaction: Interaction, body: Json) => Promise<void>;
  readonly editReply: (interaction: Interaction, message: Json) => Promise<void>;
}

/** Discord refused the setup, so trying again cannot help. */
export class SetupError extends UserError {}

class HttpError extends UserError {
  constructor(readonly status: number) {
    super(`Discord answered with HTTP ${status}.`);
  }
}

export const makeDiscordRest = (botToken: string, fetch: Fetch) => {
  const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetch(`${API}${path}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          authorization: `Bot ${botToken}`,
          "user-agent": "DiscordBot (https://github.com/jsserve-org/p0code-discord, 0.1.0)",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new UserError("Could not reach Discord.");
    }
    if (response.ok) return parseJson(await response.text());
    if (response.status === 401) {
      throw new SetupError("Discord rejected the bot token. Run setToken with a new one.");
    }
    throw new HttpError(response.status);
  };
  return {
    applicationId: async () => {
      const application = await request("GET", "/applications/@me");
      if (!isObject(application) || typeof application.id !== "string") {
        throw new UserError("Discord sent an unexpected answer.");
      }
      return application.id;
    },
    gatewayUrl: async () => {
      const gateway = await request("GET", "/gateway/bot");
      return gatewayAddress(isObject(gateway) ? gateway.url : undefined);
    },
    /** Upsert each named command, leaving unrelated commands alone. */
    setCommands: async (applicationId: string, guildId: string, commands: ReadonlyArray<Json>) => {
      const path = `/applications/${applicationId}/guilds/${guildId}/commands`;
      try {
        for (const command of commands) await request("POST", path, command);
      } catch (error) {
        if (error instanceof HttpError && (error.status === 403 || error.status === 404)) {
          throw new SetupError("The bot cannot use that server. Check guildId and the invite.");
        }
        throw error;
      }
    },
    respond: async (interaction: Interaction, body: Json) => {
      await request("POST", `/interactions/${interaction.id}/${interaction.token}/callback`, body);
    },
    editReply: async (interaction: Interaction, message: Json) => {
      const path = `/webhooks/${interaction.applicationId}/${interaction.token}/messages/@original`;
      await request("PATCH", path, message);
    },
  } satisfies DiscordApi & Record<string, unknown>;
};

/** The bot token goes to this address, so it has to be Discord's. */
const gatewayAddress = (value: unknown): string => {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null;
  if (url?.protocol !== "wss:" || !url.hostname.endsWith(".discord.gg")) {
    throw new UserError("Discord sent an unexpected Gateway address.");
  }
  return `${url.origin}/?v=10&encoding=json`;
};

export type Socket = Pick<WebSocket, "send" | "close" | "addEventListener">;

const Op = {
  dispatch: 0,
  heartbeat: 1,
  identify: 2,
  resume: 6,
  reconnect: 7,
  invalidSession: 9,
  hello: 10,
  heartbeatAck: 11,
} as const;

/** Close codes after which Discord says not to reconnect. */
const FATAL: Record<number, string> = {
  4004: "Discord rejected the bot token. Run setToken with a new one.",
  4010: "Discord refused the connection.",
  4011: "Discord refused the connection: the bot is in too many servers.",
  4012: "Discord no longer supports this plugin's Gateway version.",
  4013: "Discord refused the connection.",
  4014: "Discord refused the connection.",
};
const HELLO_TIMEOUT_MS = 20_000;
/** Discord allows 1000 sign-ins a day, so a failing one must slow down to minutes. */
const MAX_RETRY_MS = 3 * 60_000;

/** Stays connected until `close` is called or Discord refuses the bot. */
export const connectGateway = (options: {
  readonly url: string;
  readonly botToken: string;
  readonly onInteraction: (raw: unknown) => void;
  readonly onStatus: (status: string) => void;
  readonly openSocket: (url: string) => Socket;
  /** Shortened by tests. */
  readonly retryMs?: number;
}): { readonly close: () => void } => {
  const retryMs = options.retryMs ?? 1_000;
  let session: { readonly id: string; readonly url: string } | null = null;
  let sequence: number | null = null;
  let failures = 0;
  let closed = false;
  let drop = () => {};
  let retry: ReturnType<typeof setTimeout> | undefined;

  const connect = () => {
    const socket = options.openSocket(session?.url ?? options.url);
    let live = true;
    let acknowledged = true;
    let heartbeat: ReturnType<typeof setTimeout> | undefined;
    const helloTimer = setTimeout(() => lost(), HELLO_TIMEOUT_MS);

    const send = (op: number, d: unknown) => socket.send(JSON.stringify({ op, d }));
    /** Leaves this socket at once: a dead connection may never report that it closed. */
    const leave = () => {
      live = false;
      clearTimeout(helloTimer);
      clearTimeout(heartbeat);
      // 1000 and 1001 would end the session, and with it the chance to resume.
      socket.close(4000);
    };
    const lost = () => {
      if (!live) return;
      leave();
      const delay = Math.min(retryMs * 2 ** failures, MAX_RETRY_MS) * (1 + Math.random() / 2);
      failures += 1;
      options.onStatus("Reconnecting to Discord…");
      retry = setTimeout(connect, delay);
    };
    const beat = (interval: number) => {
      if (!acknowledged) return lost();
      acknowledged = false;
      send(Op.heartbeat, sequence);
      heartbeat = setTimeout(() => beat(interval), interval);
    };
    const ready = () => {
      failures = 0;
      options.onStatus("Connected to Discord");
    };

    socket.addEventListener("message", (event) => {
      const message = typeof event.data === "string" ? parseJson(event.data) : undefined;
      if (!live || !isObject(message)) return;
      const data = message.d;
      if (typeof message.s === "number") sequence = message.s;
      switch (message.op) {
        case Op.hello: {
          const interval = isObject(data) ? Number(data.heartbeat_interval) : Number.NaN;
          if (!(interval > 0)) return lost();
          clearTimeout(helloTimer);
          heartbeat = setTimeout(() => beat(interval), interval * Math.random());
          if (session === null) {
            sequence = null;
            // Slash commands need no intents, so no messages ever reach this plugin.
            send(Op.identify, {
              token: options.botToken,
              intents: 0,
              properties: { os: process.platform, browser: "p0code", device: "p0code" },
            });
          } else {
            send(Op.resume, { token: options.botToken, session_id: session.id, seq: sequence });
          }
          return;
        }
        case Op.heartbeat:
          return send(Op.heartbeat, sequence);
        case Op.heartbeatAck:
          acknowledged = true;
          return;
        case Op.invalidSession:
          if (data !== true) session = null;
          return lost();
        case Op.reconnect:
          return lost();
        case Op.dispatch:
          if (message.t === "READY" && isObject(data)) {
            try {
              session = { id: String(data.session_id), url: gatewayAddress(data.resume_gateway_url) };
            } catch {
              session = null;
            }
            ready();
          } else if (message.t === "RESUMED") ready();
          else if (message.t === "INTERACTION_CREATE") options.onInteraction(data);
      }
    });
    socket.addEventListener("close", (event) => {
      if (!live) return;
      const fatal = FATAL[event.code];
      if (fatal !== undefined) {
        leave();
        options.onStatus(fatal);
        return;
      }
      // Bad sequence and timed-out session: only a new session works.
      if (event.code === 4007 || event.code === 4009) session = null;
      lost();
    });
    // A close event always follows, and the error itself says nothing useful.
    socket.addEventListener("error", () => {});
    drop = leave;
  };

  connect();
  return {
    close: () => {
      if (closed) return;
      closed = true;
      clearTimeout(retry);
      drop();
    },
  };
};
