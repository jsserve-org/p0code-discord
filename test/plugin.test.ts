/** The whole plugin against a fake p0code server, a fake Discord and a fake secret store. */
import { afterEach, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import { PluginContext } from "../src/host.ts";
import { makePlugin } from "../src/index.ts";
import { type Json, parseJson } from "../src/util.ts";
import { APP, CHANNEL, CONFIG, FakeSocket, GUILD, thread, until, USER } from "./fakes.ts";

const BOT_TOKEN = "bot.fake.token";
const P0_TOKEN = "p0-fake-token";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const setup = async (options: { extraScope?: string } = {}) => {
  const secrets = new Map<string, string>();
  const statuses: Array<string | null> = [];
  const sockets: Array<FakeSocket> = [];
  const discordCalls: Array<{ method: string; path: string; body: unknown }> = [];
  const toolCalls: Array<{ name: string; arguments: Json; auth: string | null }> = [];
  const revoked: Array<string | null> = [];
  let challenge = "";
  let scope = "";

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/oauth/mcp/register") return Response.json({ client_id: "client" });
      const form = pathname.startsWith("/oauth/") ? new URLSearchParams(await request.text()) : null;
      if (pathname === "/oauth/mcp/revoke") {
        revoked.push(form?.get("token") ?? null);
        return new Response();
      }
      if (pathname === "/oauth/mcp/token") {
        const verifier = form?.get("code_verifier") ?? "";
        const digest = crypto.createHash("sha256").update(verifier).digest("base64url");
        if (form?.get("code") !== "good-code" || digest !== challenge) {
          return new Response("no", { status: 400 });
        }
        return Response.json({
          access_token: P0_TOKEN,
          token_type: "Bearer",
          expires_in: 3600,
          scope: scope + (options.extraScope ?? ""),
        });
      }
      const { params } = (await request.json()) as { params: { name: string; arguments: Json } };
      toolCalls.push({ ...params, auth: request.headers.get("authorization") });
      const { waiting: _waiting, ...shown } = thread();
      const results: Record<string, Json> = {
        t3_thread_list: { threads: [shown] },
        t3_thread_read: {
          thread: { ...shown, worktreePath: "/private/path", branch: "secret-branch" },
          items: [{ text: "private chat text" }],
        },
        t3_thread_send: { delivery: "started" },
        t3_project_list: {
          projects: [{ id: "p-ok", title: "Mine", workspaceRoot: "/private/path" }],
          nextCursor: null,
        },
      };
      const event = { jsonrpc: "2.0", id: 1, result: { structuredContent: results[params.name] } };
      return new Response(`event: message\ndata: ${JSON.stringify(event)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;

  const plugin = makePlugin({
    fetch: async (url, init) => {
      if (url.startsWith(`${origin}/`)) return fetch(url, init);
      const path = url.replace("https://discord.com/api/v10", "");
      if (path === url) throw new Error(`Unexpected request to ${url}`);
      const body = parseJson(String(init?.body ?? "null"));
      discordCalls.push({ method: init?.method ?? "GET", path, body });
      if (path === "/applications/@me") return Response.json({ id: APP });
      if (path === "/gateway/bot") return Response.json({ url: "wss://gateway.discord.gg" });
      return Response.json({});
    },
    openSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
  });
  const pluginScope = Scope.makeUnsafe();
  const started = await Effect.runPromise(
    plugin.start.pipe(
      Effect.provideService(PluginContext, {
        storage: {
          get: (key) => Effect.sync(() => Option.fromNullishOr(secrets.get(key))),
          set: (key, value) => Effect.sync(() => void secrets.set(key, value)),
          remove: (key) => Effect.sync(() => void secrets.delete(key)),
        },
        reportStatus: (message) => Effect.sync(() => void statuses.push(message)),
        environment: { localOrigin: Effect.succeed(origin) },
      }),
      Scope.provide(pluginScope),
    ),
  );
  const stop = () => Effect.runPromise(Scope.close(pluginScope, Exit.void));
  cleanups.push(stop, () => server.stop(true));

  const invoke = (action: string, input: unknown = {}) =>
    Effect.runPromise(started.invoke(action, input));
  /** Approves the sign-in as p0code's page would. */
  const connect = async (access: string, change: Record<string, string> = {}) => {
    const { open } = (await invoke("connect", { access })) as { open: string };
    const asked = new URL(open).searchParams;
    challenge = asked.get("code_challenge") ?? "";
    scope = asked.get("scope") ?? "";
    const callback = new URL(asked.get("redirect_uri") ?? "");
    callback.search = new URLSearchParams({
      code: "good-code",
      state: asked.get("state") ?? "",
      iss: origin,
      ...change,
    }).toString();
    return fetch(callback);
  };
  return {
    secrets,
    statuses,
    sockets,
    discordCalls,
    toolCalls,
    revoked,
    invoke,
    connect,
    stop,
    access: () => secrets.get("p0code-access"),
  };
};

test("sets up from nothing, answers a command, and stops cleanly", async () => {
  const plugin = await setup();
  expect(plugin.statuses.at(-1)).toBe("Not set up. Still to run: setToken, connect, configure");
  await plugin.invoke("setToken", { token: BOT_TOKEN });
  expect((await plugin.connect("write")).status).toBe(200);
  await until(() => plugin.access() !== undefined);
  expect(await plugin.invoke("projects")).toEqual([{ id: "p-ok", title: "Mine" }]);
  await plugin.invoke("configure", CONFIG);

  await until(() => plugin.sockets.length === 1);
  const registered = plugin.discordCalls.find(({ method }) => method === "POST");
  expect(registered?.path).toBe(`/applications/${APP}/guilds/${GUILD}/commands`);
  expect(registered?.body).toMatchObject({ name: "p0" });
  expect(plugin.discordCalls.some(({ method }) => method === "PUT")).toBe(false);
  const socket = plugin.sockets[0];
  if (socket === undefined) throw new Error("No socket.");
  socket.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
  socket.receive({ op: 0, s: 1, t: "READY", d: { session_id: "s" } });
  expect(plugin.statuses.at(-1)).toContain("Connected to Discord · read and write");

  socket.receive({
    op: 0,
    s: 2,
    t: "INTERACTION_CREATE",
    d: {
      id: "1",
      token: "t",
      type: 2,
      application_id: APP,
      guild_id: GUILD,
      channel_id: CHANNEL,
      member: { user: { id: USER } },
      data: {
        name: "p0",
        options: [{ name: "status", options: [{ name: "thread", value: "t-1" }] }],
      },
    },
  });
  const edited = () => plugin.discordCalls.find(({ method }) => method === "PATCH");
  await until(() => edited() !== undefined);
  const shown = JSON.stringify(edited()?.body);
  expect(shown).toContain("Fix the login page");
  expect(shown).not.toMatch(/private|secret/);
  expect(plugin.toolCalls.at(-1)).toMatchObject({
    name: "t3_thread_read",
    arguments: { threadId: "t-1", limit: 1, maxCharsPerItem: 1 },
    auth: `Bearer ${P0_TOKEN}`,
  });

  // Tokens stay in the secret store.
  const visible = JSON.stringify([plugin.statuses, plugin.discordCalls, await plugin.invoke("status")]);
  expect(visible).not.toContain(BOT_TOKEN);
  expect(visible).not.toContain(P0_TOKEN);

  await plugin.stop();
  expect(socket.closedWith).toBe(4000);
});

test("ignores a callback with the wrong state or issuer, then accepts the real one", async () => {
  const plugin = await setup();
  expect((await plugin.connect("read", { state: "guess" })).status).toBe(400);
  expect((await plugin.connect("read", { iss: "http://evil.example" })).status).toBe(400);
  expect(plugin.access()).toBeUndefined();
  expect((await plugin.connect("read")).status).toBe(200);
  await until(() => plugin.access() !== undefined);
  expect(plugin.access()).toContain('"write":false');
});

test("gives back access broader than it asked for", async () => {
  const plugin = await setup({ extraScope: " settings:write" });
  expect((await plugin.connect("write")).status).toBe(400);
  expect(plugin.revoked).toEqual([P0_TOKEN]);
  expect(plugin.access()).toBeUndefined();
});

test("disconnect revokes the session on the server", async () => {
  const plugin = await setup();
  await plugin.connect("read");
  await until(() => plugin.access() !== undefined);
  await plugin.invoke("disconnect");
  expect(plugin.revoked).toEqual([P0_TOKEN]);
  expect(plugin.access()).toBeUndefined();
});

test("refuses bad input and unknown actions", async () => {
  const plugin = await setup();
  await expect(plugin.invoke("setToken", { token: "nope" })).rejects.toThrow("Pass");
  await expect(plugin.invoke("configure", { guildId: GUILD })).rejects.toThrow("at least one");
  await expect(plugin.invoke("connect", { access: "full" })).rejects.toThrow("read");
  await expect(plugin.invoke("constructor")).rejects.toThrow("Unknown action");
  expect(plugin.secrets.size).toBe(0);
});
