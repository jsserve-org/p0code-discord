import type { Config } from "../src/config.ts";
import type { DiscordApi, Interaction, Socket } from "../src/discord.ts";
import type { P0code, Thread } from "../src/p0code.ts";
import type { Json } from "../src/util.ts";

export const APP = "100000000000000001";
export const GUILD = "200000000000000002";
export const USER = "300000000000000003";
export const CHANNEL = "400000000000000004";

export const CONFIG: Config = {
  guildId: GUILD,
  userIds: [USER],
  projectIds: ["p-ok"],
  threadIds: ["t-single"],
};

export const thread = (over: Partial<Thread> = {}): Thread => ({
  threadId: "t-1",
  projectId: "p-ok",
  title: "Fix the login page",
  status: "running",
  model: "some-model",
  runtimeMode: "auto",
  waiting: false,
  settled: false,
  archived: false,
  updatedAt: "2026-12-28T00:00:00.000Z",
  ...over,
});

export const fakeP0code = (threads: Array<Thread>) => {
  const writes: Array<unknown> = [];
  const p0code: P0code = {
    listProject: async (projectId) => threads.filter((item) => item.projectId === projectId),
    readThread: async (threadId) => threads.find((item) => item.threadId === threadId) ?? null,
    send: async (input) => {
      writes.push({ send: input });
      return "queued";
    },
    stop: async (threadId) => {
      writes.push({ stop: threadId });
      return "interrupt_requested";
    },
    settle: async (threadId) => {
      writes.push({ settle: threadId });
    },
  };
  return { p0code, writes, threads };
};

export const fakeDiscord = () => {
  const sent: Array<Json> = [];
  const api: DiscordApi = {
    respond: async (_interaction, body) => void sent.push(body),
    editReply: async (_interaction, message) => void sent.push(message),
  };
  return { api, sent };
};

let nextId = 0;
export const interaction = (type: number, data: Json, over: Partial<Interaction> = {}) => ({
  id: String((nextId += 1)),
  token: "interaction-token",
  type,
  applicationId: APP,
  guildId: GUILD,
  channelId: CHANNEL,
  userId: USER,
  data,
  ...over,
});

export const command = (
  name: string,
  options: Record<string, string> = {},
  over: Partial<Interaction> = {},
  type = 2,
) =>
  interaction(
    type,
    {
      name: "p0",
      options: [
        {
          name,
          type: 1,
          options: Object.entries(options).map(([key, value]) => ({ name: key, type: 3, value })),
        },
      ],
    },
    over,
  );

export class FakeSocket extends EventTarget implements Socket {
  readonly sent: Array<{ op: number; d: unknown }> = [];
  closedWith: number | undefined;
  constructor(readonly url: string) {
    super();
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close(code?: number) {
    this.closedWith = code;
  }
  receive(message: Json) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
  drop(code: number) {
    this.dispatchEvent(new CloseEvent("close", { code }));
  }
}

export const until = async (condition: () => boolean) => {
  for (let i = 0; i < 400 && !condition(); i += 1) await Bun.sleep(5);
  if (!condition()) throw new Error("Timed out waiting.");
};
