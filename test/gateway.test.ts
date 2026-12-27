import { afterEach, expect, test } from "bun:test";

import { connectGateway, makeDiscordRest } from "../src/discord.ts";
import { FakeSocket, until } from "./fakes.ts";

let close = () => {};
afterEach(() => close());

const open = () => {
  const sockets: Array<FakeSocket> = [];
  const statuses: Array<string> = [];
  const interactions: Array<unknown> = [];
  const gateway = connectGateway({
    url: "wss://gateway.discord.gg/?v=10&encoding=json",
    botToken: "bot-token",
    onInteraction: (raw) => interactions.push(raw),
    onStatus: (status) => statuses.push(status),
    openSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    retryMs: 1,
  });
  close = gateway.close;
  const socket = (index: number) => {
    const found = sockets[index];
    if (found === undefined) throw new Error(`No socket ${index}.`);
    return found;
  };
  const ready = (resume = "wss://resume.discord.gg") => {
    socket(0).receive({ op: 10, d: { heartbeat_interval: 60_000 } });
    socket(0).receive({
      op: 0,
      s: 1,
      t: "READY",
      d: { session_id: "session", resume_gateway_url: resume },
    });
  };
  return { gateway, sockets, socket, statuses, interactions, ready };
};

test("identifies without intents and passes interactions on", () => {
  const { socket, statuses, interactions, ready } = open();
  ready();
  expect(socket(0).sent[0]).toMatchObject({ op: 2, d: { token: "bot-token", intents: 0 } });
  expect(statuses).toEqual(["Connected to Discord"]);
  socket(0).receive({ op: 0, s: 2, t: "INTERACTION_CREATE", d: { id: "1" } });
  expect(interactions).toEqual([{ id: "1" }]);
});

test("resumes after a drop, and starts over when the session is gone", async () => {
  const { sockets, socket, ready } = open();
  ready();
  socket(0).drop(1006);
  await until(() => sockets.length === 2);
  expect(socket(1).url).toStartWith("wss://resume.discord.gg/");
  socket(1).receive({ op: 10, d: { heartbeat_interval: 60_000 } });
  expect(socket(1).sent[0]).toMatchObject({ op: 6, d: { session_id: "session", seq: 1 } });
  socket(1).receive({ op: 9, d: false });
  await until(() => sockets.length === 3);
  socket(2).receive({ op: 10, d: { heartbeat_interval: 60_000 } });
  expect(socket(2).sent[0]?.op).toBe(2);
});

test("replaces a connection that stops answering heartbeats", async () => {
  const { sockets, socket } = open();
  socket(0).receive({ op: 10, d: { heartbeat_interval: 10 } });
  await until(() => sockets.length === 2);
  expect(socket(0).closedWith).toBe(4000);
});

test("never sends the token to a resume address outside Discord", async () => {
  const { sockets, socket, ready } = open();
  ready("wss://evil.example");
  socket(0).drop(1006);
  await until(() => sockets.length === 2);
  expect(socket(1).url).toStartWith("wss://gateway.discord.gg/");
});

test("stops for good on a rejected token or when closed", async () => {
  const first = open();
  first.socket(0).drop(4004);
  const second = open();
  second.ready();
  second.gateway.close();
  second.socket(0).drop(1006);
  await Bun.sleep(20);
  expect(first.sockets).toHaveLength(1);
  expect(first.statuses.at(-1)).toContain("rejected the bot token");
  expect(second.sockets).toHaveLength(1);
});

test("REST errors carry no token", async () => {
  const rest = makeDiscordRest("bot-secret", async (url) => {
    throw new Error(`failed: ${url} bot-secret`);
  });
  const error = await rest.applicationId().catch((cause) => cause);
  expect(error.message).toBe("Could not reach Discord.");
});
