import { expect, setSystemTime, test } from "bun:test";

import { makeCommands } from "../src/commands.ts";
import type { Thread } from "../src/p0code.ts";
import {
  APP,
  command,
  CONFIG,
  fakeDiscord,
  fakeP0code,
  interaction,
  thread,
  USER,
} from "./fakes.ts";

const setup = (threads: Array<Thread> = [thread()], canWrite = true) => {
  const discord = fakeDiscord();
  const host = fakeP0code(threads);
  const audit: Array<string> = [];
  const commands = makeCommands({
    config: CONFIG,
    applicationId: APP,
    canWrite,
    discord: discord.api,
    p0code: host.p0code,
    audit: (entry) => audit.push(entry),
  });
  const last = () => JSON.stringify(discord.sent.at(-1));
  /** The confirm or cancel button's id in the last reply. */
  const button = (action: string) => new RegExp(`${action}:[\\w-]+`).exec(last())?.[0] ?? "";
  const click = (custom_id: string, over = {}) =>
    commands.handle(interaction(3, { custom_id }, over));
  return { ...discord, ...host, audit, commands, last, button, click };
};

test("refuses other servers, other users, DMs and other applications", async () => {
  const bot = setup();
  for (const over of [
    { guildId: "999999999999999999" },
    { guildId: null },
    { userId: "999999999999999999" },
    { userId: null },
  ]) {
    await bot.commands.handle(command("list", {}, over));
    expect(bot.sent.at(-1)).toMatchObject({
      type: 4,
      data: { content: "You are not allowed to use this.", flags: 64 },
    });
    await bot.commands.handle(command("status", { thread: "" }, over, 4));
    expect(bot.sent.at(-1)).toEqual({ type: 8, data: { choices: [] } });
  }
  const before = bot.sent.length;
  await bot.commands.handle(command("list", {}, { applicationId: "1" }));
  expect(bot.sent.length).toBe(before);
});

test("lists only allowed, active threads in a private reply", async () => {
  const bot = setup([
    thread(),
    thread({ threadId: "t-single", projectId: "p-other", title: "Allowed alone" }),
    thread({ threadId: "t-2", projectId: "p-other", title: "Secret work" }),
    thread({ threadId: "t-3", title: "Old work", settled: true }),
  ]);
  await bot.commands.handle(command("list"));
  expect(bot.sent[0]).toEqual({ type: 5, data: { flags: 64 } });
  expect(bot.last()).toContain("Fix the login page");
  expect(bot.last()).toContain("Allowed alone");
  expect(bot.last()).not.toContain("Secret work");
  expect(bot.last()).not.toContain("Old work");
});

test("does not trust p0code to filter by project", async () => {
  const bot = setup();
  const leaking = { ...bot.p0code, listProject: async () => [thread({ projectId: "p-other" })] };
  const discord = fakeDiscord();
  await makeCommands({
    config: CONFIG,
    applicationId: APP,
    canWrite: true,
    discord: discord.api,
    p0code: leaking,
    audit: () => {},
  }).handle(command("list"));
  expect(discord.sent.at(-1)).toMatchObject({ content: "No active threads." });
});

test("hidden and missing threads look the same", async () => {
  const bot = setup([thread({ threadId: "t-2", projectId: "p-other" })]);
  await bot.commands.handle(command("status", { thread: "t-2" }));
  const hidden = bot.last();
  await bot.commands.handle(command("status", { thread: "t-none" }));
  expect(bot.last()).toBe(hidden);
  await bot.commands.handle(command("send", { thread: "t-2", message: "hi" }));
  expect(bot.last()).toBe(hidden);
});

test("titles cannot mention, link or format", async () => {
  const bot = setup([thread({ title: "@everyone [x](http://e.vil)\n# big <@1>" })]);
  await bot.commands.handle(command("status", { thread: "t-1" }));
  expect(bot.sent.at(-1)).toMatchObject({ allowed_mentions: { parse: [] } });
  const { content } = bot.sent.at(-1) as { content: string };
  expect(content).toContain("\\@everyone \\[x\\]\\(http\\://e.vil\\) \\# big \\<\\@1\\>");
});

test("sends only after confirming, exactly what was shown, once", async () => {
  const bot = setup();
  await bot.commands.handle(command("send", { thread: "t-1", message: "Run *all* tests" }));
  expect(bot.writes).toEqual([]);
  expect(bot.sent.at(-1)).toMatchObject({ embeds: [{ description: "Run \\*all\\* tests" }] });
  const confirm = bot.button("confirm");
  await Promise.all([bot.click(confirm), bot.click(confirm)]);
  expect(bot.writes).toEqual([
    {
      send: {
        threadId: "t-1",
        message: "Run *all* tests",
        mode: "queue",
        requestId: confirm.slice("confirm:".length),
      },
    },
  ]);
  expect(bot.audit).toEqual([`user ${USER} confirmed send on thread t-1`]);
});

test("stop and settle also need confirming, and cancel drops the change", async () => {
  const bot = setup();
  await bot.commands.handle(command("stop", { thread: "t-1" }));
  const confirm = bot.button("confirm");
  await bot.click(bot.button("cancel"));
  await bot.click(confirm);
  expect(bot.writes).toEqual([]);
  await bot.commands.handle(command("stop", { thread: "t-1" }));
  await bot.click(bot.button("confirm"));
  await bot.commands.handle(command("settle", { thread: "t-1" }));
  await bot.click(bot.button("confirm"));
  expect(bot.writes).toEqual([{ stop: "t-1" }, { settle: "t-1" }]);
});

test("a confirmation is bound to its user and channel, and expires", async () => {
  const bot = setup();
  const ask = async () => {
    await bot.commands.handle(command("stop", { thread: "t-1" }));
    return bot.button("confirm");
  };
  await bot.click(await ask(), { userId: "999999999999999999" });
  await bot.click(await ask(), { channelId: "999999999999999999" });
  await bot.click("confirm:guess");
  const old = await ask();
  await ask();
  await bot.click(old);
  const late = await ask();
  setSystemTime(Date.now() + 3 * 60_000);
  await bot.click(late);
  setSystemTime();
  expect(bot.writes).toEqual([]);
});

test("never acts on full-access, unknown-mode or archived threads", async () => {
  for (const over of [{ runtimeMode: "full-access" }, { runtimeMode: "new" }, { archived: true }]) {
    const bot = setup([thread(over)]);
    for (const name of ["send", "stop", "settle"]) {
      await bot.commands.handle(command(name, { thread: "t-1", message: "hi" }));
      expect(bot.button("confirm")).toBe("");
    }
  }
});

test("checks again when confirming", async () => {
  for (const over of [
    { runtimeMode: "full-access" },
    { runtimeMode: "approval-required" },
    { projectId: "p-other" },
  ]) {
    const bot = setup();
    await bot.commands.handle(command("send", { thread: "t-1", message: "hi" }));
    bot.threads[0] = thread(over);
    await bot.click(bot.button("confirm"));
    expect(bot.writes).toEqual([]);
  }
});

test("changes nothing when Discord cannot be answered or access is read-only", async () => {
  const bot = setup();
  await bot.commands.handle(command("stop", { thread: "t-1" }));
  const confirm = bot.button("confirm");
  Object.assign(bot.api, { respond: () => Promise.reject(new Error("late")) });
  await bot.click(confirm).catch(() => {});
  expect(bot.writes).toEqual([]);

  const readOnly = setup([thread()], false);
  await readOnly.commands.handle(command("stop", { thread: "t-1" }));
  expect(readOnly.last()).toContain("read-only");
});

test("suggests matching threads, and only writable ones for changes", async () => {
  const bot = setup([thread(), thread({ threadId: "t-9", title: "Login admin", runtimeMode: "full-access" })]);
  await bot.commands.handle(command("send", { thread: "LOGIN" }, {}, 4));
  expect(bot.sent.at(-1)).toEqual({
    type: 8,
    data: { choices: [{ name: "Fix the login page", value: "t-1" }] },
  });
  await bot.commands.handle(command("status", { thread: "LOGIN" }, {}, 4));
  expect((bot.sent.at(-1) as { data: { choices: Array<unknown> } }).data.choices).toHaveLength(2);
});

test("an unexpected error shows none of its text", async () => {
  const bot = setup();
  Object.assign(bot.p0code, { readThread: () => Promise.reject(new Error("/Users/me/secret")) });
  await bot.commands.handle(command("status", { thread: "t-1" }));
  expect(bot.last()).toContain("Something went wrong.");
  expect(bot.last()).not.toContain("secret");
});

test("the longest list and preview fit Discord's limits", async () => {
  const bot = setup(
    Array.from({ length: 40 }, (_, i) => thread({ threadId: `t-${i}`, title: "*".repeat(500) })),
  );
  await bot.commands.handle(command("list"));
  const { embeds } = bot.sent.at(-1) as { embeds: [{ description: string }] };
  expect(embeds[0].description.length).toBeLessThanOrEqual(4096);
  expect(embeds[0].description).toContain("25 more");
  await bot.commands.handle(command("send", { thread: "t-1", message: "*".repeat(1500) }));
  const sent = bot.sent.at(-1) as { content: string; embeds: [{ description: string }] };
  expect(sent.content.length).toBeLessThanOrEqual(2000);
  expect(sent.embeds[0].description.length).toBeLessThanOrEqual(4096);
});
