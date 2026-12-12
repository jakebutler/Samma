# Sync with your own Supabase project

Use this path for one person's private notes and folders across Macs. Supabase
hosts the database in your account. Project administrators can read note text,
saved summaries and metadata such as participants and calendar event IDs. Sync
doesn't provide end-to-end encryption.

**Let Sammā create the project.** The app recognizes libraries it installed and
only accepts hosted `https://<project-ref>.supabase.co` origins. There is no
setup screen for an arbitrary existing project, custom domain or local Supabase
stack. The access-token path needs no environment variables or Edge Functions.

## Connect the first Mac

1. Sign in to Supabase with permission to create projects in a free organization.
   The [installer](../src/helpers/sync/setup/setup.js) checks the plan and stops
   if it counts two active projects across the free organizations it can see.
2. Open **Settings → Sync → Your own Supabase → Set up my own**. Choose
   **Open Supabase**, generate a dedicated [personal access token](https://supabase.com/dashboard/account/tokens)
   and copy it. Choose **Use token from clipboard** and confirm. Clear the
   clipboard afterward. This token grants management access. Setup looks for
   existing libraries by querying the active projects it can access.
3. If Sammā finds your library, choose it. Otherwise choose the organization,
   answer the question about future dictation history sync and review the region
   and plan. Choose **Create my library**. Sammā creates a project named
   `Samma`, marks it for discovery and waits for it to become healthy.
4. Wait for installation, access checks and device enrollment. Review the counts
   and choose **Add them** to import existing notes and folders or **Keep on
   this Mac only** to skip that import.
5. Decide whether this Mac may retain management access to wake a paused project
   and apply upgrades. If you decline, Sammā forgets the token after setup.
   Revoke that token in Supabase too. Normal sync uses a separate device session.

If setup reports a missing permission, check the token against the operations
the app uses — `organizations:read`, `projects:read`, `projects:write`,
`database:write`, `auth:read`, `auth:write` and `secrets:read`. Copy a replacement
token and choose **Resume**. The [setup plan](plans/supabase-sync.md#still-to-confirm-each-with-a-fallback)
records a 403 on the organization plan lookup with a development token.
Permission availability can vary by account.

## Check the installation

The [migration runner](../src/helpers/sync/setup/migrationRunner.js) applies
[the numbered SQL files](../resources/sync/migrations/) in order, one transaction
per file. It records checksums in `samma.schema_migrations`. Running the files
by hand skips the runner's bookkeeping and the rest of setup.

To inspect the project from its SQL editor, run these read-only queries.

```sql
select mode, schema_version from samma.instance;
select version, name from samma.schema_migrations order by version;
```

Expect `own` mode and a ledger entry for each bundled migration. Keep the
`samma` schema private. [Setup checks](../src/helpers/sync/setup/verify.js)
that anonymous sign-in is enabled, email, phone and social providers are
disabled, refresh tokens rotate, and the **Before User Created** hook points to
`pg-functions://postgres/samma/before_user_created`. The hook rejects signups
without a valid invite. If verification fails, check those settings before
retrying. Do not disable the hook or expose the schema to make a check pass.

## Pair and test a second Mac

On the connected Mac, choose **Settings → Sync → Add another Mac**. Copy the
single-use link privately. It expires in ten minutes. On the second Mac, choose
**Add this Mac to my library**, paste the link, select **Preview library** and
verify the destination before choosing **Join**. Only use a link you created.

Create a test note on one Mac and check it appears on the other. Edit it there
and check the first Mac receives the change. Use **Advanced → Sync now** to
retry. **Devices → Remove** revokes access for a Mac and leaves its local copy.

## Keys and optional build settings

- Setup retrieves the project's `sb_publishable_…` key automatically. It identifies
  the client. Each enrolled Mac also needs its authenticated session to access
  the library. **Never ship a service role key, secret key, personal access token
  or database password.** Keep them out of the desktop `.env`, which can be
  packaged with the app. See [Supabase API keys](https://supabase.com/docs/guides/getting-started/api-keys).
- **Continue in browser** requires `SUPABASE_OAUTH_CLIENT_ID` and an HTTPS
  `SUPABASE_OAUTH_FUNCTION_URL` for a configured [OAuth exchange service](../resources/sync/corvo/functions/supabase-oauth/).
  The grant passes through that service. Use the token path to connect directly.
- `SAMMA_CLOUD_SUPABASE_URL` and `SAMMA_CLOUD_SUPABASE_PUBLISHABLE_KEY` enable
  the separate [Samma Cloud client](../src/helpers/sync/setup/cloudConfig.js)
  for an existing Cloud backend with email codes. Leave them unset for your
  own project. They cannot provision a library or convert it to Cloud mode.
