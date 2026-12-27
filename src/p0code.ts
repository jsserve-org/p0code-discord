/** p0code's MCP endpoint, called as an outside agent whose access the user approved. */
import { type Fetch, isObject, type Json, parseJson, UserError } from "./util.ts";

const PROTOCOL = "2026-07-28";

export interface Access {
  readonly token: string;
  readonly expiresAt: number;
  readonly write: boolean;
}

export interface Thread {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly status: string;
  readonly model: string;
  readonly runtimeMode: string;
  readonly waiting: boolean;
  readonly settled: boolean;
  readonly archived: boolean;
  readonly updatedAt: string;
}

export type SendMode = "queue" | "steer";

/** The only p0code calls Discord can cause. */
export interface P0code {
  readonly listProject: (projectId: string) => Promise<ReadonlyArray<Thread>>;
  /** Null when the thread does not exist. */
  readonly readThread: (threadId: string) => Promise<Thread | null>;
  readonly send: (input: {
    readonly threadId: string;
    readonly message: string;
    readonly mode: SendMode;
    readonly requestId: string;
  }) => Promise<string>;
  readonly stop: (threadId: string, requestId: string) => Promise<string>;
  readonly settle: (threadId: string) => Promise<void>;
}

type Tool =
  | "t3_project_list"
  | "t3_thread_list"
  | "t3_thread_read"
  | "t3_thread_send"
  | "t3_thread_interrupt"
  | "t3_thread_organize";

const REFUSED = "p0code refused: the thread runs with broader permissions than Discord was given.";
const FAILURES: Record<string, string> = {
  capability_denied: REFUSED,
  runtime_mode_escalation_denied: REFUSED,
  interaction_mode_escalation_denied: REFUSED,
  thread_not_found: "p0code has no such thread.",
  thread_not_sendable:
    "The thread cannot take this message now. It may be idle, archived or waiting for an answer in p0code.",
  thread_not_interruptible: "The thread cannot be stopped now.",
};

class ToolError extends UserError {
  constructor(readonly code: string) {
    super(FAILURES[code] ?? "p0code could not do that. Check the thread in p0code.");
  }
}

const unexpected = () =>
  new UserError("p0code sent an unexpected answer. The plugin may need an update.");

/** Keeps only what Discord shows. Messages, paths and branches never get past here. */
const toThread = (raw: unknown): Thread => {
  if (!isObject(raw)) throw unexpected();
  const text = (key: string) => {
    const value = raw[key];
    if (typeof value !== "string") throw unexpected();
    return value;
  };
  return {
    threadId: text("threadId"),
    projectId: text("projectId"),
    title: text("title"),
    status: text("status"),
    model: text("model"),
    runtimeMode: text("runtimeMode"),
    waiting:
      raw.waitingForInput === true ||
      (typeof raw.pendingRequestCount === "number" && raw.pendingRequestCount > 0),
    settled: raw.settled === true,
    archived: raw.archived === true || typeof raw.archivedAt === "string",
    updatedAt: text("updatedAt"),
  };
};

/** The endpoint answers with one JSON body or with server-sent events. */
const responseMessages = async (response: Response): Promise<ReadonlyArray<unknown>> => {
  const body = await response.text();
  return response.headers.get("content-type")?.includes("text/event-stream")
    ? body
        .split(/\r?\n\r?\n/)
        .map((event) =>
          event
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n"),
        )
        .map(parseJson)
    : [parseJson(body)];
};

export const makeP0code = (options: {
  readonly origin: () => Promise<string>;
  readonly access: Access;
  readonly fetch: Fetch;
}): P0code & {
  readonly listProjects: () => Promise<ReadonlyArray<{ id: string; title: string }>>;
} => {
  const call = async (tool: Tool, args: Json): Promise<Json> => {
    if (options.access.expiresAt <= Date.now()) {
      throw new UserError("p0code access has expired. Run the plugin's connect action again.");
    }
    const response = await options.fetch(`${await options.origin()}/mcp`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers: {
        authorization: `Bearer ${options.access.token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": PROTOCOL,
        "mcp-method": "tools/call",
        "mcp-name": tool,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: tool,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "p0code-discord", version: "0.1.0" },
          },
        },
      }),
    });
    if (response.status === 401 || response.status === 403) {
      throw new UserError("p0code access was revoked. Run the plugin's connect action again.");
    }
    if (!response.ok) throw new UserError(`p0code answered with HTTP ${response.status}.`);
    const reply = (await responseMessages(response)).find(
      (message) => isObject(message) && message.id === 1,
    );
    const result = isObject(reply) ? reply.result : undefined;
    if (!isObject(result)) throw unexpected();
    if (result.isError === true) {
      const content = Array.isArray(result.content) ? result.content[0] : undefined;
      const failure = parseJson(isObject(content) ? String(content.text) : "");
      throw new ToolError(isObject(failure) ? String(failure.code) : "");
    }
    // Absent only for calls whose result this plugin does not read.
    return isObject(result.structuredContent) ? result.structuredContent : {};
  };

  return {
    listProjects: async () => {
      const projects: Array<{ id: string; title: string }> = [];
      let cursor: unknown;
      do {
        const page = await call("t3_project_list", {
          limit: 100,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (!Array.isArray(page.projects)) throw unexpected();
        for (const project of page.projects) {
          if (isObject(project)) {
            projects.push({ id: String(project.id), title: String(project.title) });
          }
        }
        cursor = page.nextCursor;
      } while (typeof cursor === "number");
      return projects;
    },
    listProject: async (projectId) => {
      const page = await call("t3_thread_list", {
        projectId,
        settled: false,
        includeSubagents: false,
        limit: 100,
      });
      if (!Array.isArray(page.threads)) throw unexpected();
      return page.threads.map(toThread);
    },
    readThread: async (threadId) => {
      try {
        // The tool always returns some history, so ask for the least and drop it.
        const read = await call("t3_thread_read", {
          threadId,
          limit: 1,
          runLimit: 1,
          maxCharsPerItem: 1,
        });
        return toThread(read.thread);
      } catch (error) {
        if (error instanceof ToolError && error.code === "thread_not_found") return null;
        throw error;
      }
    },
    send: async ({ threadId, message, mode, requestId }) => {
      const sent = await call("t3_thread_send", {
        threadId,
        message,
        mode,
        clientRequestId: requestId,
      });
      return String(sent.delivery);
    },
    stop: async (threadId, requestId) => {
      const stopped = await call("t3_thread_interrupt", {
        threadId,
        stop: true,
        reason: "Stopped from Discord",
        clientRequestId: requestId,
      });
      return String(stopped.status);
    },
    settle: async (threadId) => {
      await call("t3_thread_organize", { threadId, action: "settle" });
    },
  };
};
