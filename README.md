# Kontinuity CLI

Kontinuity carries confirmed project memory between coding agents and machines. Run it in a terminal, from an agent hook, or as a stdio MCP server. It keeps agent inferences private to their own role until you confirm them.

[![Claude Code on macOS, Codex on Windows, and Gemini CLI on Linux share one project memory. Owner approval makes a decision available to other agents. The handoff record traces its source, approval, and recall.](docs/images/kontinuity-shared-memory.webp)](docs/hosted-release-verification.md)

The standalone CLI includes Cortex Local for persistent SQLite storage. The Kontinuity Deck and hosted services are distributed separately. [Kontinuity CLI overview](https://kontinuity.net/cli/)

The product is Kontinuity. The npm package is `@keon-systems/kontinuity-cli`. The primary executable is `kontinuity`. The previous executable remains available during migration.

## Install and try a handoff

Use Node.js 22.18 or newer on Linux, macOS, or Windows.

~~~sh
npm install --global @keon-systems/kontinuity-cli
~~~

To try a handoff without saving anything, run `kontinuity demo`. Two synthetic agents show how a private decision becomes visible after a scripted confirmation. This runs in memory without credentials or a hosted service. Use `kontinuity demo --json` for the structured result.

When stdout and stderr are a terminal, `kontinuity` checks the npm `latest` dist-tag for `@keon-systems/kontinuity-cli` at most once every 24 hours. The check uses a 1.5 second timeout. A network failure, timeout, or unexpected registry response is silent and does not change the command's result. If a newer version is already known, the CLI prints one stderr line with the installed version, the latest version, and `npm install --global @keon-systems/kontinuity-cli`. The last check is stored in `~/.config/continuity/update-check.json`.

The check is skipped when stdout or stderr is not a TTY, when `CI` is set, when `--json` is used, when `CONTINUITY_NO_UPDATE_CHECK=1`, or when `NO_UPDATE_NOTIFIER` is set.

### Save your first decision

If you already use a [Gateway](https://kontinuity.net/cli/#gateway) or [direct Cortex service](https://kontinuity.net/cli/#direct-cortex), keep your existing setup and follow its guide. On a fresh installation, start local memory first.

~~~sh
kontinuity init
~~~

**1. Save a decision.** Run this example only if you approve storing the sentence and sharing it with every role in `proj_first`.

~~~sh
kontinuity --as codex --project proj_first remember "[decision] Run the checkout tests before release." --user-confirmed
~~~

**2. Read it back.** Open a fresh terminal under the same account on this computer. Run this command or ask your next agent to run only this command.

~~~sh
kontinuity --as claude --project proj_first recall checkout
~~~

Check that the sentence matches and that the short ID after `shared` in the first result matches the ID after `id=` in the second. The names `codex` and `claude` select roles. Neither command calls a model.

[Try a decision from your own project and optionally tell us how it went](https://kontinuity.net/docs/quickstart/#local). Keep the project name the same in both commands and search for an exact word from your sentence.

### Review pending local notes

Use `kontinuity --as claude --project proj_first pending` or `review` to see the current role’s queue. Only when the owner asks for a combined review, use `review --user-confirmed` to display all local queues without publishing any notes. The role name and owner flag are caller assertions. A process with access to the same OS account can still read the local files.

### Build from source

Building from source requires Git. A prebuilt tarball and checksum are available from [GitHub Releases](https://github.com/Keon-Systems/keon-kontinuity-cli/releases/latest).

~~~sh
git clone https://github.com/Keon-Systems/keon-kontinuity-cli.git
cd keon-kontinuity-cli
npm ci
npm pack
npm install --global ./keon-systems-kontinuity-cli-0.4.2.tgz
kontinuity --version
kontinuity demo
~~~

If you already have a Kontinuity installation providing these commands, use `node dist/cli/continuity.js --help` from this checkout to try the standalone CLI alongside it.

## Keep memory on this computer

After saving the [sample decision](#save-your-first-decision), stop the local service and read the same record again. The read restarts the service automatically.

~~~sh
kontinuity local stop
kontinuity --as claude --project proj_first recall checkout
kontinuity local status
~~~

On a fresh installation, `init` and `init local` do the same thing. Ordinary memory commands also start Cortex Local automatically. The service runs on a random port on `127.0.0.1` with a fresh credential each time it starts. Use `kontinuity local start` to start it explicitly. Use `kontinuity local stop` before upgrading. Stopping retains the SQLite database and its tenant ID in `~/.config/continuity/cli-local/`. Keep the directory private. Local storage relies on your operating system account and file permissions. It does not encrypt the database or sync it to another computer.

This mode requires no cloud account, API key, Docker, or external database. If you send recalled text to an AI provider, that provider receives it under your agent's settings. Use one project ID for agents that should share confirmed memory and separate IDs for unrelated projects. Agents running under the same OS account can access its files.

Existing configuration takes priority. Setup leaves `config.json`, Gateway credentials and direct Cortex secrets unchanged. It refuses to initialize a local store if they are present. Incomplete Gateway settings or a failed hosted connection do not trigger local setup. Check `kontinuity gateway status` to inspect your enrollment. Local records stay on this machine when you sign in to a Gateway.

## Choose whether Kontinuity may use your GPU

This CLI runs no models, so nothing in it gets faster. Local model inference, including Fast chat, lives in Kontinuity Deck. This CLI lists this computer's GPUs and saves whether Deck on the same computer may use them, in `~/.config/continuity/gpu.json`. GPU use stays off until you turn it on.

~~~sh
kontinuity gpu                            # list GPUs and the saved choice
kontinuity gpu on                         # turn on, with the GPUs selected before (or all supported ones)
kontinuity gpu on --device 1 --device 2   # use exactly these, by list number or id
kontinuity gpu on --all                   # clear a selection and use every supported GPU
kontinuity gpu off                        # turn off, keep the selection
~~~

`kontinuity gpu` detects hardware with the tools available on this computer: `nvidia-smi` for NVIDIA GPUs, display adapters on Windows and Linux, and `system_profiler` on macOS. Being listed is not proof that a GPU works. A listed GPU is marked as able to run the local model only when this release has a backend for it. If a selected GPU is missing, the command names it and uses no other GPU in its place. A refused command changes nothing and exits 2. If a newer choice was saved meanwhile, that choice is kept and the command exits 1. `kontinuity gpu off` looks at no hardware.

`CONTINUITY_GPU=0` turns GPU use off for one process and never changes the saved choice.

This CLI never starts a model, so it never reports which GPU a local model is using. Deck shows `Running on <GPU>` only after that use is verified. Fast chat in Deck uses Qwen3 1.7B, an optional 1.8 GB download. The Linux x86-64 Deck installer ships Vulkan. CUDA is source-only. AMD, Intel, and Apple GPUs are experimental and untested. Deck 0.1.5 is available for Linux x86-64 only.

`core/gpu.ts` and `test/gpu-contract/` are copied from the Kontinuity Deck's source, which decides these rules. Change them there. The tests here fail if a copy is edited on its own.

## Switch between direct Cortex contexts

Save a tenant, workspace profile and optional checkout once, then select the name on each command. These settings are shared with the full Kontinuity CLI on the same machine.

~~~sh
kontinuity context add work --tenant tnt_work --project proj_work --repo /path/to/checkout
kontinuity context list
kontinuity --context work context current
kontinuity --as pi --context work doctor
kontinuity --as pi --context work task board
~~~

`doctor` checks an authenticated read without starting a service or printing memory. `--project` overrides the saved profile for a command. You can also set `CONTINUITY_CONTEXT` in your shell; an explicit `--context` wins. An alternate `--endpoint` must have its own `--secret-file` path and a distinct tenant ID. Contexts do not override Gateway enrollment or start a bundled Cortex instance for the selected endpoint.

The standalone `task board` command is read-only. Claiming, completing, and spawning task workers remain features of the full Kontinuity CLI.

## Connect to shared memory

The [hosted handoff verification](docs/hosted-release-verification.md) records the reader, writer, and owner check.

For hosted memory, get a Keon MCP Gateway credential and the project profile from your administrator. Enroll each machine with the credential issued for it. Login prompts for the secret without echoing it and checks the credential before storing it.

~~~sh
kontinuity gateway login
kontinuity gateway status
kontinuity --json --project proj_example gateway ready
kontinuity --as codex --project proj_example status
~~~

Use `gateway status` to inspect local configuration. Use `gateway ready` from this source build to gate a script. It sends one bounded search and prints no record contents. An empty successful read counts. Exit 0 and JSON code `read_ready` prove this enrollment can read the selected project. Exit 5 means local configuration or profile needs attention, exit 1 means the live read failed, and exit 2 means incorrect usage. The JSON includes `ready`, `code`, `profile_id`, and a recovery `message`. Sharing a decision still requires an owner disposition.

Use `--project proj_kontinuity` for the pinned Kontinuity work profile. The legacy name `proj_continuity` selects the same Cortex history and Gateway binding.

Use the same project profile on each machine. The Gateway verifies which profiles and operations each credential can access. Use the runtime name for the coding agent at the keyboard or in the hook.

## Share through the hosted Gateway

Private candidate storage is off by default. For a session where you want to retain guesses, captures or imports, set `KONTINUITY_ALLOW_PRIVATE_STAGING=1` in that process before staging. This allows durable private storage, including the retry queue. Dropping a pending item only dismisses review. Superseding preserves history. Neither operation erases content. The CLI trusts the caller's confirmation flag and reported origin. Neither proves that a human approved or authored the text.

Unpinned folders without an origin now use their absolute path as part of the profile ID. To recover a known previous profile, specify its verified ID with `--project`. Gateway local state is separate per endpoint and enrolled tenant/actor or bearer session. Older local queues are left in place and are not automatically migrated. Hosted users should only receive Gateway credentials. Direct Cortex service secret holders and database administrators can access multiple tenants.

With CLI v0.3.0, stage the decision from the writer’s enrollment. Copy the full `shard_id` returned by the first command. Once the user has reviewed the exact text and approved sharing it with project agents, replace `SOURCE_ID` with that ID in the second command.

~~~sh
kontinuity --json gateway stage "Cap retry attempts at two."
kontinuity --json gateway share SOURCE_ID "Cap retry attempts at two." --user-confirmed
~~~

`gateway share` creates a proposal and attempts to approve it using the same enrollment. The flag asserts the user’s approval. The enrollment also needs `curation.approve`. A successful disposition returns the shared `derived_shard_id`. If approval is refused after the proposal is created, save the proposal ID from the error, find it with `kontinuity gateway proposals pending`, and ask an authorized owner to review the existing proposal using the Gateway’s `keon.cortex.curation.dispose.v1` tool with action `approve`. The [hosted verification](docs/hosted-release-verification.md) records that separate-owner path.

From the reader’s own enrollment for this project, run `kontinuity --json gateway recall "Cap retry attempts at two."` and compare the returned `shard_id` with the approved `derived_shard_id`. This response contains the Gateway’s raw recall results.

## Share through direct Cortex

Use a direct Cortex development profile configured with `cortexUrl`, `tenantId`, `ownerActor`, and a user-readable `secretFile` in `~/.config/continuity/config.json`. Use a profile without a configured Gateway endpoint for these commands. Replace `proj_example` with your project and stage a decision under the writer’s role.

~~~sh
echo '{"decisions":[{"text":"Cap retry attempts at two.","keywords":["retry","limit","release"]}]}' | kontinuity --as claude --project proj_example stage
~~~

In Windows PowerShell the same pipeline works with `Write-Output` in place of `echo`.

Inspect `pending`. Replace `RECORD_ID` with the displayed ID and run `share` after reviewing and approving the decision. Use a separate reader role in the same project to see the shared decision. Direct Cortex recall checks the record identity against its content.

~~~sh
kontinuity --as claude --project proj_example pending
kontinuity --as claude --project proj_example share RECORD_ID --user-confirmed
kontinuity --as codex --project proj_example briefing --ids
kontinuity --as codex --project proj_example recall "retry limit"
~~~

If you configure an MCP desktop client, launch `kontinuity --as YOUR_RUNTIME --project proj_example mcp` as its stdio server. Your runtime and project are fixed at launch. Run `kontinuity --help` for the command list and `kontinuity gateway help` for Gateway-specific tools and setup.

## Development

Run `npm ci` and `npm test`. The CLI has no third-party runtime dependencies.

The CLI is licensed under [Apache 2.0](LICENSE). The bundled Cortex Local engine is source-available under [FSL-1.1-Apache-2.0](cortex-local/LICENSE-FSL-1.1-Apache-2.0). See [NOTICE](NOTICE) for the scope of each license.
