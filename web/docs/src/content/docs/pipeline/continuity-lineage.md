---
title: "Continuity and lineage"
description: "How session checkpoints support recovery, and how transcripts and MEMORY.md relate to the evidence Dreaming reads."
---

Two things keep a session's history available. Checkpoints are short, bounded snapshots used to restore context after compaction or a restart. Transcripts are the retained conversation evidence that Dreaming reads. `MEMORY.md` is neither: it is a projection of the head Dreaming curates.

## Session checkpoints

Session checkpoints (`platform/daemon/src/sessions/checkpoints.ts`) capture snapshots of session state for continuity recovery. Each one stores a digest of the session's current focus, the prompt count, recent memory queries, and recent remembers.

Recovery context added to a session-start inject is historical background. It may come from an earlier session or an earlier point in the current session. Its prompts and instructions are not current user intent or authorization. Agents should follow the active session's instructions and must not use checkpoint text alone to authorize actions.

Supported checkpoint triggers:

- `periodic`: a timer or prompt-count interval
- `pre_compaction`: the harness signals context compaction
- `session_end`: the session closes
- `mid_session_extract`: the mid-session checkpoint endpoint
- `agent` and `explicit`: accepted labels with no current producer
- `ttl_expired`: an idle session expires

Each row stores `session_key`, `harness`, `project`, `project_normalized`, `trigger`, `digest`, `prompt_count`, `memory_queries` and `recent_remembers` (JSON arrays), and structural context: focal entity IDs and names, active aspect IDs, a surfaced-constraint count, and a traversal-memory count.

Checkpoint digests and recent remembers are credential-redacted before storage.

### Buffering and pruning

`queueCheckpointWrite` buffers writes and flushes them after 2500 ms. When several writes for the same session land in one window:

- queries and remembers are concatenated, keeping the latest 20 queries and 10 remembers, without deduplication;
- prompt counts are summed;
- focal entity and aspect lists are deduplicated;
- constraint and traversal counts keep the larger value.

When a session exceeds `maxCheckpointsPerSession`, its oldest rows are deleted. `pruneCheckpoints` hard-deletes every checkpoint older than the retention window.

Digest formatters produce Markdown per trigger:

- `formatPeriodicDigest`: project, prompt count, duration, recent prompts, memory activity
- `formatPreCompactionDigest`: the same, plus optional session context
- `formatSessionEndDigest`: the same, with the total prompt count

`formatRecoveryDigest` trims a stored checkpoint to the recovery budget for session-start injection.

### Configuration

Checkpoints are configured under `memory.pipelineV2.continuity`. Values outside the range are clamped.

| Field | Default | Range | Description |
|-------|---------|-------|-------------|
| `enabled` | `true` | — | Master switch |
| `promptInterval` | `10` | 1–1000 | Prompts between periodic checkpoints |
| `timeIntervalMs` | `900000` | 60000–3600000 | Time between periodic checkpoints (15 min) |
| `maxCheckpointsPerSession` | `50` | 1–500 | Per-session cap |
| `retentionDays` | `7` | 1–90 | Days before old checkpoints are pruned |
| `recoveryBudgetChars` | `2000` | 200–10000 | Character budget for the recovery digest; a `[truncated]` marker can be appended past it |

See [Pipeline configuration](/configuration/pipeline/) for the other pipeline controls.

## Session transcripts

Session capture stores the canonical conversation transcript as JSONL at `$SIGNET_WORKSPACE/transcripts/{harness}/transcript.jsonl` and indexes it in the agent-scoped `session_transcripts` table (migration 040). Normal capture does not create Markdown transcript copies.

The session-end, recovery, and TTL paths mark a transcript row complete directly; no summary worker is involved. A completed transcript row is the Dreaming input for that session. Dreaming reads a sanitized projection: tool calls become markers, tool outputs are omitted, and credentials are redacted. The stored row is not rewritten.

### Transcripts sent with remember

`POST /api/memory/remember` accepts an optional `transcript` field. On a remember that saves a new memory, a nonempty `transcript` with a `sourceId` (the session key) is written to `session_transcripts` inside the same transaction as the memory, replacing any content already stored for that session, so send the complete transcript each time. When the request is restricted to one project and the session's existing transcript belongs to another project, the whole transaction rolls back and the route returns `409` with `this session's transcript belongs to another project`. The transcript is not written when the remember deduplicates to an existing memory, when oversized content is split into chunks, or when transcript admission skips the session (for example, after its transcript was deleted).

### Recall does not attach transcripts

The legacy `expand` recall parameter is still accepted but does not attach whole transcripts to recalled memories. Ordinary recall can still return bounded transcript excerpts as separate results. To read a session's conversation, use [`GET /api/sessions/:key/transcript`](/api/sessions-hooks/#get-apisessionskeytranscript).

## MEMORY.md

`MEMORY.md` is not canonical history. It is a credential-redacted projection of the head that a Dreaming content pass curates and commits. It is not rendered from memory rows, and it has no fixed set of sections. See [Dreaming and semantic writes](/pipeline/extraction-decisions/#5-record-pass-state) for how the head is staged and committed.

## Markdown artifacts

Markdown transcript, summary, and compaction artifacts from earlier versions remain readable for provenance. The `compaction-complete` hook can still write a compaction artifact. The mid-session `session-checkpoint-extract` endpoint records a continuity checkpoint but does not create a summary job or deliver an intermediate transcript to Dreaming. A checkpoint that carries a transcript, inline or as an upload, updates the session's stored transcript without completing it; see [`POST /api/hooks/session-checkpoint-extract`](/api/sessions-hooks/#post-apihookssession-checkpoint-extract).

Once per workspace, the daemon backfills older `*--transcript.md` artifacts and `session_transcripts` rows into the canonical JSONL. Each artifact keeps the `agent_id`, harness, and session from its frontmatter; an artifact without an `agent_id` is skipped and counted, never assigned to `default`. If a harness's JSONL has a line that cannot be read, the backfill for that harness stops and logs `Canonical transcript unreadable; backfill blocked` once, with the file path, line number, and reason. The backfill retries with backoff after you fix or remove the line.

## Damaged canonical transcripts

The canonical JSONL is evidence, and Signet never rewrites it to repair older damage. Earlier versions could leave two kinds of damage: a record split across lines at a U+2028 or U+2029 character, and complete records glued onto one line after a crash, sometimes behind a torn partial record. Both can occur together, for example a record glued right after the last piece of a split record. Every reader of the canonical JSONL first cuts damaged lines wherever a record starts, then rejoins consecutive pieces. A rejoined or separated record is used only when it matches its stored `source_sha256` and `id`. A torn partial record is skipped. Other unreadable lines are skipped, and each read logs `Canonical transcript lines unreadable; skipped` once per file, with the count and the first line number. A record that starts with a byte order mark is read like any other record.

Deleting a session removes exactly the bytes that belong to it and nothing else. Deletion streams the file once and cuts it into units: a line, or a piece of a line that starts at a record start or after a complete top-level JSON object. Each unit belongs to the session named by its own top-level `agent_id` and `session_key` or `session_id`. A record split across lines is one unit: when a line ends inside a string, the following lines continue that record until it closes or the next record starts, so every piece of the record belongs to the session named in its first line, at any size. Owner values are trimmed, as the reader trims them, and count only when the trimmed string is not empty. A blank `session_key` falls back to `session_id`, while a non-string `session_key` means the unit has no usable session. A record whose `session_key` or `session_id` is not a string is not a valid record for any reader: it is reported and skipped like any other unreadable line. Bytes that cannot be attributed are kept: units with no usable `agent_id`, such as torn partial records, garbage, or valid JSON whose owner appears only in a nested object or array, and units naming the deleting agent without a usable session. The deletion result reports them as `retainedUnattributed` (units), `retainedUnattributedBytes`, and per file in `retainedUnattributedFiles`, and the daemon logs `Canonical transcript bytes without an owner kept during session purge` once per file. Units naming another agent are kept and are never counted or described to the caller.

A deletion that runs over several batches resumes from its checkpoint only when the bytes it already processed are unchanged: the file must keep its identity, must not have shrunk below its size at the checkpoint, and the last 64 KiB before the checkpoint offset must hash to the recorded value. Plain appends pass this check. If a writer truncated and rewrote processed bytes, deletion starts the file over from the beginning and recounts retained bytes. All other bytes are copied unchanged, and the file keeps its mode and owner.
