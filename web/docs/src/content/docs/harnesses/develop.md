---
title: "Develop a harness integration"
description: "Add a connector that installs Signet into a new harness, register it, and test it."
---

A connector is a package that installs Signet into one harness and removes it again. It does not run during sessions. At runtime, the harness calls Signet through hook commands, an in-process plugin, or an MCP server that the connector installed. This page covers adding a connector in the Signet repository. The existing connectors under `integrations/` are working examples.

Read `integrations/AGENTS.md` before you start. Check every event, payload, and config format against the harness's own source, not against another connector.

## Choose how the harness reaches Signet

Pick the paths your harness supports. Most connectors combine two or three.

- **Hook commands.** If the harness runs shell commands on session events, the connector writes entries that run `signet hook <event> -H <id>`. The events are `session-start`, `user-prompt-submit`, `stop`, `session-end`, `pre-compaction`, `compaction-complete`, `notifications`, and `wake`. The CLI reads the harness's JSON payload on stdin and sends `x-signet-runtime-path: legacy`. Claude Code, Codex, Kimi, and Muse Code work this way.
- **In-process plugin.** If the harness loads plugins or extensions, the plugin calls the hook routes directly and sends `x-signet-runtime-path: plugin`. OpenCode, OpenClaw, Pi, Oh My Pi, and Hermes Agent work this way. Request and response shapes are in [Sessions and hooks API](/api/sessions-hooks/).
- **MCP server.** If the harness supports MCP, register a server named `signet` whose command runs `signet connector mcp <id>`. `resolveHarnessMcpCommand(<id>)` from `@signet/connector-base` builds that entry. The proxy connects to the daemon that `signet connect` saved for the harness.
- **Identity file.** A harness without a session-start hook can still read identity from a file in its config directory. ForgeCode and Gemini CLI work this way. Write the file only when the identity mode is `managed` (`loadIdentityMode()` from `@signet/core`).

A session can have only one active runtime path. If a plugin and hook commands both claim the same session, the daemon skips the second path's hooks or rejects them with `409`. Install one path per harness.

## Create the package

1. Create `integrations/<id>/connector/` with a `package.json` named `@signet/connector-<id>`. Depend on `@signet/connector-base` and `@signet/core`. Root workspaces already include `integrations/*/*`. Copy the build scripts from an existing connector such as `integrations/gemini/connector/package.json`.
2. In `src/index.ts`, export a class that extends `BaseConnector` and implements these members:

   | Member | Contract |
   |---|---|
   | `name` | Display name, such as `"Gemini"` |
   | `harnessId` | The `<id>` users pass to `signet connect` |
   | `install(basePath)` | Writes hooks, plugin, MCP entry, and identity file through the install ledger. Returns `{ success, message, filesWritten, configsPatched?, warnings?, skipped? }`. `basePath` is the Signet workspace. |
   | `removeSignatures(basePath)` | Removes an install made before the ledger existed. Prove from a file's contents that Signet wrote it, never from its name. Remove files with `removeFile()` and return `this.cleanConfigs()` as `configsPatched`. |
   | `configCleaners()` | Maps each config file the harness or user also edits to a function `(text, original)`. It returns the text without Signet's entries, and puts back what `original` had under the same names. Count an entry as Signet's only in a form Signet has written. Return the same text when there is nothing to remove, and `null` when the file cannot be parsed or still holds a Signet entry you cannot remove; disconnect then refuses and names the file. |
   | `isInstalled()` | `true` while Signet's entries are present |
   | `getConfigPath()` | The harness's main config file |

3. Override these when the defaults do not fit:

   | Member | Default | Used by |
   |---|---|---|
   | `getConfigPaths()` | `[getConfigPath()]` | `signet connector doctor`, which scans these files for inline keys |
   | `identityTarget()`, `identityFooter()` | `null`, `""` | The identity projector, for harnesses that read a generated context file |
   | `isDetected()` | `getConfigPath()` exists | The daemon's harness list |
   | `inspectHealth()` | `unknown` when installed, `degraded` when only detected | The daemon's harness health route |
   | `repair()`, `reinitialize()` | Run `install()` again | Harness recovery from the daemon |

4. Add `bin/install.js` so the package can be run on its own:

   ```js
   #!/usr/bin/env node
   import { runConnectorInstaller } from "@signet/connector-base";
   import { ExampleConnector } from "../dist/index.js";

   runConnectorInstaller("example", ExampleConnector);
   ```

   `runConnectorInstaller` accepts `install`, `uninstall`, and `status` with `--url`, `--api-key-stdin`, `--agent-id`, and `--path`. It rejects `--api-key` and `--token`. For `install` with `--url` or `--api-key-stdin`, or when `SIGNET_DAEMON_URL` is set, it runs `signet connect <id>` instead of installing directly. `uninstall` and `status` always run in place.

## Write install and uninstall

Use the `@signet/connector-base` helpers instead of writing config files by hand:

- `this.ledger(basePath)` returns the connector's install ledger. Write every file through `ledger.write(path, content)`, link with `ledger.link()`, and remove stale files with `ledger.remove()`. The ledger saves the previous bytes before it overwrites a file; if it cannot save them, the write does not happen. A config file that is a symlink is written and restored through the link. Use `ledger.adopt(path, change)` around a harness command that edits a file itself.
- `resolveSignetCliCommand()` finds the `signet` launcher for hook commands. `readMcpLauncher()` and `cliFromMcp()` keep a launcher the user already registered.
- `this.stripLegacySignetBlock(basePath)` removes an old Signet block from the workspace `AGENTS.md`. Call it at the start of `install()`.
- `this.linkWorkspaceSkills(ledger, basePath, harnessHome)` links `<workspace>/skills` into the harness home through the ledger.
- For an identity file, return its path from `identityTarget()` and call `projectIdentity(ledger, basePath, target)`. It refuses to replace a file Signet did not generate, redacts credentials from `MEMORY.md`, and the daemon reuses it to keep the file current.
- Build hook commands with `buildHookCommand(launcher, event, harness, { output })` and recognize them with `isSignetHookCommand(command, harness)`. A CI test parses every connector's installed hook commands with the real `signet hook` options.

`uninstall(basePath)` replays the ledger in reverse: it removes files and links Signet created, restores the previous bytes of files it changed, and leaves any path the user changed since (reported in `kept`). In a config that changed since, it only takes out Signet's entries with `configCleaners()`. The ledger file stays afterward with no entries, so a second disconnect changes nothing. `removeSignatures()` runs only when an install has no ledger: on disconnect, or at the start of its first connect. If the ledger belongs to another workspace, `uninstall()` fails and names it.

Keep other tools' hooks and MCP servers when you merge and remove entries. Report a step you could not finish in `skipped`; a required skipped step fails the connect. `signet connect`, setup, sync, update, and the dashboard all go through the same connect path, which restores every file it touched when the connect fails. Return the files `install()` can touch from `getInstallPaths()`, and the harness home from `installHome()`, so that two homes get separate ledgers.

## Declare the hook lifecycle

Every integration declares which of its harness events end a turn and which end a session. Add `src/hook-lifecycle.ts`:

```ts
export const hookLifecycle = {
	sessionEndEvent: "SessionEnd",
	events: {
		Stop: "turn",
		SessionEnd: "final",
		clear: "final",
		session_shutdown: "final",
		"stale-session-sweep": "final",
	},
} as const;
```

A harness with no lifecycle hooks uses `sessionEndEvent: null` and `events: {}`. Then:

1. Import the mapping in `surfaces/cli/src/lib/hook-lifecycle.ts`.
2. Add a row for the harness to the table in [Turn and final boundaries](/hooks/#turn-and-final-boundaries) (`web/docs/src/content/docs/hooks.md`).

`tests/integration/hook-lifecycle.test.ts` fails unless the files under `integrations/`, the CLI mapping, and the docs table match.

## Register the connector

Add the harness ID and connector class in these places. Connect, disconnect, setup, sync, update, `connector doctor`, and the daemon's harness list all read the catalog.

| File | What to add |
|---|---|
| `platform/daemon/src/harness/install/registry.ts` | An entry in `HARNESS_INSTALLERS`, the harness catalog |
| `surfaces/cli/src/features/setup-shared.ts` | `HarnessChoice` and `SETUP_HARNESS_CHOICES` |
| `surfaces/cli/package.json`, `platform/daemon/package.json` | A `workspace:*` dependency, and the CLI's `build:workspace-deps` script |

Then add a page at `web/docs/src/content/docs/harnesses/<id>.md`, a row on [Harnesses](/harnesses/), and the harness's MCP setup on [MCP](/mcp/) if it has an MCP server.

## Test it

- Run the package's tests and build, then exercise the built `dist/` and `bin/install.js`, not only the TypeScript source.
- Run `bun test tests/integration/hook-lifecycle.test.ts`.
- Point `HOME` and the harness's own config variable at a temporary directory before you run `install()` or `uninstall()` in a test. Never test against your real harness config.
- Run the real harness against a test daemon. Start a session, send a prompt, and end the session. Confirm the session appears in `GET /api/sessions` and the transcript in `GET /api/sessions/:key/transcript`. If you cannot run the real harness, say so in the pull request.

To see what is connected, run:

```bash
signet connector list
signet connector doctor
```

`signet connector list` shows harnesses connected with `signet connect`. `signet connector doctor` checks each registered connector's credential and outbox, and exits with status `1` if any check fails.
