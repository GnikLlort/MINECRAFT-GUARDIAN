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
   https://<APP_HOSTNAME>/api/install/callback
   ```

   No trailing slash. The first is the dashboard login (`identify` and
   `guilds.members.read`); the second is the "Add to Discord" bot install
   (`bot applications.commands`). Both use the same client secret.

## 3. Install the bot in a server

Sign in to the dashboard, open **Servers** and press **Add to Discord**. The
dashboard builds the same URL with its own client id:

```
https://discord.com/oauth2/authorize?client_id=<DISCORD_CLIENT_ID>&scope=bot%20applications.commands&permissions=1099780156566&state=<single-use>
```

The state is 32 random bytes stored hashed, valid for ten minutes and usable
once. On the callback the dashboard verifies the selected guild through
`GET /users/@me/guilds` with the installer's token before it creates the
tenant; a guild the installer does not administer is refused. The flow
handles the cases Discord produces:

| Case                                     | Outcome                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------- |
| Bot already installed in that server     | installation is refreshed, the existing tenant is reused, no duplicate is created           |
| User cancels at Discord                  | `?error=access_denied` → back to `/servers` with a message, no state consumed twice         |
| `state` missing, expired or already used | request refused with 400; start the flow again from `/servers`                              |
| Guild not in the installer's guild list  | 403, nothing written                                                                        |
| Reinstall after the bot was kicked       | tenant reactivated, `botInstalled` set again, audited                                       |
| Bot removed later                        | gateway `guildDelete` marks the tenant inactive; the data stays until deletion is requested |
| Permissions missing in the server        | onboarding flags them and links to the bot's role in Server Settings                        |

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

The application never needs `Administrator`, and the install request does not
ask for it; if a guild grants it anyway, the application only uses the
permissions above. In **Server Settings → Roles** put the bot's role above
every role it assigns or removes and above every member it moderates; Discord
rejects actions that break the hierarchy.

## 4. IDs

Enable **User Settings → Advanced → Developer Mode**, then:

- `OWNER_DISCORD_ID`: right-click your own profile → **Copy User ID**. This is
  the platform owner: it can open the read-only `/platform` console to monitor
  every server, and it is never assigned to "the first user who signs in". It
  does **not** add you to a server's dashboard — you still need a role there.
- `DISCORD_GUILD_ID`: **optional**. Only for upgrading an existing
  single-server installation; the migration turns that guild into the first
  tenant. Leave it empty on a fresh multi-server deployment.

Every other server is added through the install flow. The installer and the
Discord guild owner become that tenant's `TENANT_OWNER`; further roles are
managed on `/admin`.

## 5. Slash commands

The bot serves every guild it is installed in, so its commands are registered
globally. With `BOT_REGISTER_COMMANDS_ON_START=true` the bot does that on every
start. To register them by hand:

```sh
pnpm commands:register -- --global  # every server the bot is in; up to an hour
pnpm commands:register -- --dry-run # print the payload only
```

Setting `DISCORD_GUILD_ID` plus a guild-scoped registration
(`pnpm commands:register`) still works for a single-server installation and
makes commands appear immediately.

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
