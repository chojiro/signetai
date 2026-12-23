---
title: "Configuration"
description: "How Signet loads agent.yaml, which changes apply live, and which page owns each top-level key."
---

Signet reads operator configuration from `agent.yaml` in the workspace root. `signet setup` writes the first version. You can edit it by hand or in the dashboard, and some commands, such as `signet accelerate`, edit it for you. [Workspace selection](/configuration/workspace-identity/#workspace-selection) decides which workspace root is used.

## Config file

Every reader uses `agent.yaml` in the workspace root. If the workspace instead has `AGENT.yaml` or `config.yaml`, the daemon, the startup check, and the CLI refuse to start or load it with an error naming the file and asking you to rename it to `agent.yaml`. They do not fall back to another name.

## Startup migrations

Each time the daemon starts, it upgrades `agent.yaml` in place before loading it. The migrations run as one pass over the parsed YAML document, so they change only the exact keys listed below and keep comments and formatting. Only the steps newer than the file's top-level `configVersion` run. The pass then writes a single `configVersion` line with the current version, `10`, replacing any earlier one, and saves the original file as `agent.yaml.v<old version>.bak`. It never overwrites a backup: if that name holds a different file, it uses `agent.yaml.v<old version>.1.bak`, and so on. The file keeps its permissions and line endings. A file that is already at version `10` is not touched. `signet setup` writes `configVersion: 10`. If the file cannot be parsed, or repeats any key other than `configVersion`, the migration leaves it untouched and logs the error, and the loader then refuses the file with the same problem. Repeated `configVersion` lines are the only duplicate the migration repairs.

The migrations:

- for files below version 2, set `true` on these keys when they are `false`: `memory.pipelineV2.semanticContradictionEnabled`, `graphEnabled`, `rerankerEnabled`, `autonomousEnabled`, `allowUpdateDelete`, `graph.enabled`, `reranker.enabled`, `autonomous.enabled`, and `search.rehearsal_enabled`. Other `enabled: false` keys, such as `memory.dreaming.enabled` and `memory.pipelineV2.hints.enabled`, are not changed.
- convert targets with the retired `claude-code`, `codex`, `opencode`, or `kimi` executors under `inference.targets` or `inference.providers` to `executor: acpx` with the matching agent
- move legacy provider and model settings into `inference` targets and workloads
- remove retired synthesis, extraction-routing, and write-gate keys
- move `embedding.baseUrl` to `embedding.base_url`
- for files below version 10 with a `hooks` block that has no `userPromptSubmit.maxInjectChars`, move `memory.pipelineV2.guardrails.contextBudgetChars` there. Without a `hooks` block that key never had an effect.

## Validation

The daemon validates the file at startup and on every change:

- The file must be a single YAML mapping. A syntax error or parser warning rejects it.
- Wrong values in `embedding`, `search`, `network`, and `auth` reject the file, as do invalid `memory.pipelineV2.reranker.device`, `reranker.onnxRuntimePath`, and `reranker.cudaLibraryPaths` values. For `embedding`, the check covers types and listed values; endpoint URL syntax is not validated. The error names the file and the first bad field. The accepted values are listed in [Embeddings and search](/configuration/workspace-identity/#embeddings-and-search), [Network binding](/daemon/#network-binding), and [Authentication](/auth/#auth-config-keys).
- Retired keys reject the file. See [Retired keys](#retired-keys).
- Out-of-range numbers under `memory.pipelineV2` and `memory.dreaming` are clamped. Most values of the wrong type use the default. See [Pipeline configuration](/configuration/pipeline/).
- Unknown keys are ignored. Keys that Signet used to accept but no longer reads (for example `memory.pipelineV2.claudeCode`, `significance`, `modelRegistry`, `extraction.minConfidence`, `autonomous.allowUpdateDelete`, and `hooks.sessionStart.recencyBias`) log one warning naming the key.

At startup, an invalid file stops the daemon with the error. An invalid `inference` section alone does not: the daemon starts, inference requests fail, and `GET /health` reports the problem. While the daemon runs, it serves configuration from the last valid snapshot of the file. A live change that fails validation is logged as `Rejected runtime config change; keeping the last valid configuration`; recall, remember, the hooks, and inference routing keep using the previous valid configuration, and `GET /health` reports `status: degraded` with `config.valid: false` and the error until the file is valid again. The same happens when `agent.yaml` is deleted or cannot be read. Saving a valid file swaps in the new snapshot and clears the degraded state.

## When changes apply

The daemon watches `agent.yaml`. After a save through the dashboard or `POST /api/config`, requests use the new settings at once, and `auth` and telemetry follow within moments. When the file changes and passes validation, it:

- replaces the configuration snapshot that request-time reads use
- reloads `auth`
- starts or stops telemetry to match `memory.pipelineV2.telemetryEnabled`
- reloads the `inference` configuration
- re-syncs managed harness configuration

Some settings are read from the current snapshot on each request or check, so they also apply without a restart:

- `search`
- `hooks`
- `memory.pipelineV2.guardrails`, `subagents`, `graph`, `traversal`, `continuity`, and `mutationsFrozen`
- `memory.dreaming.enabled` and `memory.dreaming.policies`, which are checked before each scheduled pass

Everything else is read when the daemon or its pipeline starts. Restart after you change it:

- `embedding`. A profile change starts a staged index rebuild when the pipeline starts. Recall keeps using the current index until the new one is ready.
- `network`, `git`, and `agents.roster`
- `memory.pipelineV2` worker settings: `enabled`, `worker`, `autonomous`, `repair` limits used by the maintenance worker, `documents`, `embeddingTracker`, `hints`, `reflections`, and `procedural`
- the other `memory.dreaming` settings

```bash
signet daemon restart
signet daemon status --json
```

Change `memory.pipelineV2.paused` with `signet daemon pause` and `signet daemon resume`, not by editing the file. They restart the pipeline workers with the current file. `POST /api/config`, which the dashboard's file editor uses, rejects a save that changes `paused` with `409`.

## Top-level keys

| Key | What it controls | Owner |
|---|---|---|
| `agent` | Agent name and description. `agent.created` is reported by `/api/status`. | [Workspace and identity](/configuration/workspace-identity/) |
| `identity` | Which identity files load at session start | [Workspace and identity](/configuration/workspace-identity/#identity-files) |
| `embedding` | Embedding provider, model, and endpoint | [Workspace and identity](/configuration/workspace-identity/#embeddings-and-search) |
| `search` | Recall candidate limits and score shaping | [Workspace and identity](/configuration/workspace-identity/#embeddings-and-search) |
| `memory.pipelineV2` | Background workers, maintenance, documents, and limits | [Pipeline configuration](/configuration/pipeline/) |
| `memory.dreaming` | When and how Dreaming passes run | [Pipeline configuration](/configuration/pipeline/#dreaming) |
| `inference` | Model targets, policies, workloads, and routes | [Inference and routing](/configuration/inference-routing/) |
| `hooks` | Context that harness hooks inject | [Hooks and context injection](/configuration/hooks/) |
| `auth` | Authentication mode, tokens, login, and rate limits | [Authentication](/auth/) |
| `network.mode` | `localhost` or `tailscale` bind mode | [Daemon](/daemon/#network-binding) |
| `daemon.url` | The daemon that the CLI talks to. Connectors do not read it; they use `SIGNET_DAEMON_URL` or the installer's `--url` | [Remote connectors](/remote-connectors/) |
| `harnesses` | Harnesses whose managed configuration Signet syncs | [Harnesses](/harnesses/) |
| `agents.roster` | Named agents and their memory read policies | [Memory and recall](/memory/#who-can-see-what) |
| `git` | Workspace auto-commit and sync | [Operations API](/api/operations/) |
| `configVersion` | Migration level, written by `signet setup` and the daemon | [Startup migrations](#startup-migrations) |

Environment variables can override some of these settings for one process. See [Environment variables](/configuration/environment/).

`signet setup` also writes `version`, `schema`, `install`, `capabilities.memory`, `memory.database`, `memory.session_budget`, and `memory.decay_rate`. The daemon does not read these keys.

## Retired keys

These keys reject the file. Remove them, then configure the replacement:

| Key | Replacement |
|---|---|
| `embeddings`, `memory.embeddings` | `embedding` |
| `memory.synthesis`, `memory.pipelineV2.synthesis` | The `inference` workload for MEMORY.md synthesis |
| `memory.pipelineV2.extractionProvider`, `extractionModel`, `extractionEndpoint`, `extractionBaseUrl`, `extractionFallbackProvider`, `allowRemoteProviders`, `extractionCommand` | `inference` targets and workloads |
| `memory.pipelineV2.extraction.provider`, `model`, `endpoint`, `base_url`, `baseUrl`, `fallbackProvider`, `allowRemoteProviders`, `command` | `inference` targets and workloads |
| `memory.pipelineV2.writeGate`, `durability`, `writeGateEnabled`, `writeGateThreshold`, `writeGateContinuityDiscount` | None. Dreaming is the only semantic writer. |
| `memory.pipelineV2.procedural.enrichOnInstall`, `enrichMinDescription` | None. Skill frontmatter is used as written. |

The startup migrations remove many of these keys from a file whose `configVersion` is low enough. A key added after migration is rejected.

`search.alpha` is ignored, and the daemon logs one warning. Its presence changes the `search.min_score` default. See [Embeddings and search](/configuration/workspace-identity/#embeddings-and-search).

An `identity.special` entry with `kind: dreaming` is ignored, and the daemon logs a warning at startup. Dreaming instructions now come from `memory.dreaming.policies`.

## In this section

- [Workspace and identity](/configuration/workspace-identity/): workspace selection, workspace files, identity, embeddings, search, and backups
- [Pipeline configuration](/configuration/pipeline/): `memory.pipelineV2` and `memory.dreaming`
- [Inference and routing](/configuration/inference-routing/): `inference`
- [Hooks and context injection](/configuration/hooks/): `hooks`
- [Environment variables](/configuration/environment/)
