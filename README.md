# Discord control for p0code

A [p0code](https://github.com/p0code/p0code) plugin that lets you manage selected threads from slash
commands in one Discord server.

| Command | What it does |
| --- | --- |
| `/p0 list` | Active threads you allowed, newest first (up to 15) |
| `/p0 status thread` | Status, model and permission mode of one thread |
| `/p0 send thread message [when]` | Sends a follow-up as the next turn, or into the running one |
| `/p0 stop thread` | Stops the running turn and the tasks it delegated |
| `/p0 settle thread` | Settles an idle thread |

Every reply is visible only to you. `send`, `stop` and `settle` show what will happen and wait for
**Confirm**. The plugin connects out to Discord's Gateway, so it needs no public URL.

Unofficial: not built or endorsed by Discord.

## Security

- **Nobody is allowed by default.** You list one server, its users, and the projects or threads they
  may see. There are no wildcards. Direct messages and everyone else are refused.
- **No chat history.** Discord gets titles, statuses, models, permission modes and times. Agent
  replies, file paths and branches are dropped before anything is sent. A message you type in
  `/p0 send` does pass through Discord.
- **Read-only unless you ask for writes**, and never Full access. The plugin asks p0code only for its
  read and operate scopes, and p0code caps that at **Auto**. If more is granted, the plugin gives it back.
- **Full access threads can be listed but not changed.** p0code refuses it, and so does the plugin.
- **Nothing else is reachable.** It cannot start threads, answer approvals, or change accounts,
  models, permissions or settings.
- **Confirmations** work once, for the same user and channel, for two minutes. The thread is checked
  again before the change.
- **Secrets** (bot token, p0code access) and the allowlist are kept in p0code's secret store. They
  are never logged. Confirmed changes are logged with user and thread IDs, without the message.

Know the limits:

- The project and thread allowlist is enforced by this plugin. The access you approve in p0code
  covers every project, as for any outside agent.
- Plugins run inside the p0code server with your user's rights. So can Full access agents on that
  machine, which means they could change this configuration.
- Whoever controls an allowed Discord account can use these commands. Turn on two-factor sign-in.

## Set up

You need p0code with plugin support, and Node 22.16 or newer if you run the server yourself. Run the
commands on the machine that runs the p0code server.

### 1. Create a Discord application

1. In the [Developer Portal](https://discord.com/developers/applications), create an application
   for this plugin. It registers `/p0` and will replace an existing `/p0` command for that application.
2. Leave **Interactions Endpoint URL** empty. With one set, Discord stops using the Gateway.
3. Under **Bot**, turn off **Public Bot** and leave every privileged intent off. Reset the token and copy it.
4. Invite it with your application ID. It needs no permissions:

   ```
   https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot+applications.commands&permissions=0
   ```

### 2. Install the plugin

Download the `.tgz` from Releases, or [build it](#develop), then:

```sh
p0 plugin add ./p0code-discord-0.1.0.tgz
```

Review and turn on **Discord control** in **Settings → Plugins**.

### 3. Save the bot token

This keeps the token out of your shell history and the process list:

```sh
read -rs TOKEN
printf '{"token":"%s"}' "$TOKEN" | p0 plugin invoke discord setToken; unset TOKEN
```

### 4. Connect to p0code

```sh
echo '{"access":"read"}' | p0 plugin invoke discord connect
```

Use `"write"` instead to allow `send`, `stop` and `settle`. Open the printed URL in a browser **on that
machine** within five minutes and approve it. Pick the lowest mode that covers your threads: a thread in
a broader mode than the one you pick cannot be changed from Discord.

If the server has no browser, forward two ports with `ssh -L`: the one in the URL, and the one inside its
`redirect_uri`. Use the same port numbers on your side.

Access lasts 30 days, and the plugin's status line shows the end date. Run `connect` again to renew it.

### 5. Choose who and what is allowed

`p0 plugin invoke discord projects` lists project IDs. In Discord, turn on **Settings → Advanced →
Developer Mode** to copy server and user IDs. Write `config.json`:

```json
{
  "guildId": "YOUR_SERVER_ID",
  "userIds": ["YOUR_USER_ID"],
  "projectIds": ["PROJECT_ID"],
  "threadIds": []
}
```

```sh
p0 plugin invoke discord configure < config.json
```

`threadIds` allows single threads outside those projects. This replaces the previous configuration.

Type `/p0` in your server. Discord shows the command only to administrators at first. To show it to an
allowed user who is not one, use **Server Settings → Integrations**.

## Manage

| Action | Input | What it does |
| --- | --- | --- |
| `status` | | Connection, access and allowlist, without secrets |
| `setToken` | `{"token"}` | Replaces the bot token |
| `connect` | `{"access":"read" or "write"}` | Approves or renews p0code access |
| `projects` | | Lists project IDs and titles |
| `configure` | the config above | Replaces the allowlist |
| `disconnect` | | Ends p0code access |

**Before you turn off or remove the plugin, run `disconnect`.** p0code does not end this access by itself.
You can also revoke **Discord control plugin** in **Settings → Sharing & access**. If you remove the
plugin, choose to delete its data and secrets too, and reset the bot token in the Developer Portal.

## Develop

Needs [Bun](https://bun.sh).

```sh
bun install
bun run check   # types, tests, then dist/p0code-discord-<version>.tgz
```

Tests use a fake Discord and a fake p0code, so they need no tokens. p0code's plugin API is not published
to npm, so [`src/host.ts`](src/host.ts) holds the few types this plugin uses from version 1.

To release, set the same version in `package.json` and `manifest.json`, run the check, and attach the
`.tgz` and `.sha256` to a GitHub release.

## License

[MIT](LICENSE)
