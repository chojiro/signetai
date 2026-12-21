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

Once per workspace, the daemon backfills older `*--transcript.md` artifacts and `session_transcripts` rows into the canonical JSONL. Each artifact keeps the `agent_id`, harness, and session from its frontmatter; an artifact without an `agent_id` is skipped and counted, never assigned to `default`. Before the backfill reads a harness's JSONL, it repairs damage left by older versions: a record split at a U+2028 or U+2029 character is rejoined, and complete records glued onto one line after a crash are put back on separate lines. A repair is accepted only when each record matches its stored `source_sha256` and `id`. Lines the repair does not change are copied byte for byte, and the rewritten file keeps the original file's mode and owner. Before the repaired file replaces the original, the original bytes of every changed line, including torn partial records that are dropped from the transcript, are written to a new evidence file next to it: `transcript.jsonl.repair-<sha256 of the original file>`, mode `0600`. Each entry records the byte offset and the owning agent and session. The evidence file is written and synced in full before it is published, and is never appended to. A repair retried after a crash reuses the evidence file it already published. Deleting a session removes that session's entries from every evidence file of its transcript. Purging an agent removes that agent's entries from every transcript's evidence files, even for sessions no longer in the database. Entries whose agent or session cannot be read, such as a torn record that stops before its `agent_id`, are removed by any session or agent purge that touches that transcript. If a line still cannot be read, the backfill for that harness stops and logs `Canonical transcript unreadable; backfill blocked` once, with the file path, line number, and reason. Nothing is written to that file, and the backfill retries with backoff after you fix or remove the line.

The same repair also runs once per workspace when the daemon starts, even if the backfill finished earlier. It runs in the background, one harness at a time, in the content compute worker. When it finishes, it writes `.canonical-transcript-repair-v1` in the transcripts directory, which lists the files it repaired. A line it cannot recover is left unchanged and logged once as `Canonical transcript has unrecoverable lines; left unchanged`, with its path and first line number. If the pass fails or the daemon stops first, the marker is not written and the pass runs again on the next start.
