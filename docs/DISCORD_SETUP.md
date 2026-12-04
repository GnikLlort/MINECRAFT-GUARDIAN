# Discord and Turnstile setup

Everything in this file is done in the
[Discord Developer Portal](https://discord.com/developers/applications) and the
[Cloudflare dashboard](https://dash.cloudflare.com/). The values end up in
`.env`; see `.env.example` for the variable names.

## 1. Application and bot

1. **New Application** → name it → **General Information**: copy the
   **Application ID** into `DISCORD_CLIENT_ID`.
2. **Bot** → **Reset Token**: copy the token into `DISCORD_TOKEN`. It is shown
   once.
3. **Bot → Privileged Gateway Intents**:
   - **Server Members Intent**: required. The bot reads member joins and
     leaves; without it the gateway connection is refused.
   - **Message Content Intent**: optional. Needed only for content-based
     automod (spam phrases, link policy). Set
     `DISCORD_ENABLE_MESSAGE_CONTENT_INTENT=false` when it stays off; the bot
     then reports the limitation in `/bot diagnostics`.

   The bot requests four intents: `Guilds`, `GuildMembers`, `GuildMessages`
   and `GuildModeration` (plus `MessageContent` when enabled). It does not use
   presence, reactions, invites, webhooks or AutoMod events.

## 2. OAuth2

1. **OAuth2 → Client Secret**: copy it into `DISCORD_CLIENT_SECRET`.
2. **OAuth2 → Redirects**: add exactly

   ```
   https://<APP_HOSTNAME>/api/auth/callback
   ```

   No trailing slash. The dashboard sends staff to Discord with the scopes
   `identify` and `guilds.members.read`.

## 3. Install the bot in the server

Open this URL with your application ID:

```
https://discord.com/oauth2/authorize?client_id=<DISCORD_CLIENT_ID>&scope=bot%20applications.commands&permissions=1099780156566
```

The permission integer is the sum of:

| Permission                                  | Used for                                           |
| ------------------------------------------- | -------------------------------------------------- |
| View Channels, Read Message History         | Reading channels and messages                      |
| Send Messages, Embed Links                  | Alerts, tickets, giveaways, announcements          |
| Manage Messages                             | Automod deletions and `/mod purge`                 |
| Kick Members, Ban Members, Moderate Members | Moderation actions and their expiry                |
| Manage Roles                                | Verified, new-member, quarantine and reward roles  |
| Manage Channels                             | Ticket channels, lockdown overwrites, slowmode     |
| View Audit Log                              | Telling kicks and bans apart from voluntary leaves |

The application never needs `Administrator`. In **Server Settings → Roles**
put the bot's role above every role it assigns or removes and above every
member it moderates; Discord rejects actions that break the hierarchy.

## 4. IDs

Enable **User Settings → Advanced → Developer Mode**, then:

- `DISCORD_GUILD_ID`: right-click the server → **Copy Server ID**.
- `OWNER_DISCORD_ID`: right-click your own profile → **Copy User ID**.

The owner identity is immutable and comes from the environment only. It is the
only account that can grant or revoke administrator rights, and it is never
assigned to "the first user who signs in".

## 5. Slash commands

With `BOT_REGISTER_COMMANDS_ON_START=true` the bot registers its commands for
`DISCORD_GUILD_ID` on every start; guild commands appear immediately. To
register them by hand, for example before the first deployment:

```sh
pnpm commands:register              # guild-scoped
pnpm commands:register -- --global  # every server the bot is in; up to an hour
pnpm commands:register -- --dry-run # print the payload only
```

In the Compose deployment, run the same script from the bot image:

```sh
docker compose --env-file .env -f infrastructure/docker/compose.yaml \
  run --rm bot node --import tsx src/register-commands.ts
```

## 6. Roles and channels

The dashboard (**Security** section) stores the Discord objects the bot works
with; they are not environment variables:

- **Verification**: `newMemberRoleId` (assigned on join),
  `verifiedRoleId` (assigned after verification) and `staffAlertChannelId`
  (where held members are announced).
- **Quarantine**: `roleId` for members held back during a raid.

Create the roles and the alert channel in Discord first, then copy their IDs.

## 7. Cloudflare Turnstile

1. **Turnstile → Add Site**: add `<APP_HOSTNAME>`.
2. Copy the **Site Key** into `TURNSTILE_SITE_KEY` and the **Secret Key** into
   `TURNSTILE_SECRET_KEY`.

The widget is rendered by the member verification page with the action
`discord_verification`, which the server verifies. Cloudflare's public test
keys are refused when `NODE_ENV=production`.
