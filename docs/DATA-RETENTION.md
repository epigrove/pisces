[中文](./DATA-RETENTION.zh-CN.md) | English

# Data retention

> This document describes what the current code writes to disk, what survives fading,
> and the operator procedures needed for backup, rotation, and deletion requests. It
> does not define a universal legal retention period.

## 1. Retention in one paragraph

Most durable stores keep source text rather than sanitized or encrypted derivatives.
Memory, chat, and audit files are append-oriented; fading and deprecation change scores,
indexes, or status fields rather than deleting rows. `lexicon.json`, `affect.json`,
`mood-dims.json`, and `stickers.json` are mutable JSON stores, but they retain
superseded, voided, ignored, or archived evidence. The plugin code does not provide a
general retention timer or a cross-store deletion API. A deployment that needs expiry
or erasure must implement and audit that policy itself.

## 2. What is stored

Paths below are relative to the resolved data directory, normally the `.koi` directory
under `KOI_HOME`. A plugin-specific `dir`, `file`, or related override can move an
individual store, so inspect the effective configuration before operating on data.

| Store | Source content retained | Write and retention behavior |
| --- | --- | --- |
| `short/YYYY-MM-DD.jsonl` | Daily message text for **both inbound messages and assistant-generated replies** (`r: "u"` / `r: "b"`), speaker name, short platform-id prefix, session id, and message metadata | Append-only daily files. The in-memory retrieval window is bounded, but older daily files are not deleted automatically. Temporary `.pending-*.jsonl` WAL files may exist until flushed. |
| `medium.jsonl` | Medium-term fact text, reason, subject, source, verification, and curve metadata | Append-only. Fading adds a `stale` mark in the sidecar and stops proactive injection; the source row remains. |
| `long.jsonl` | Long-term fact text, reason, subject, source, verification, and related metadata | Append-only. `obsolete` stops injection but remains recallable; the source row remains. |
| `medium.index.json` | Derived `stale`, recall `touch`, and long-term `obsolete` state | Mutable sidecar, replaced atomically. It is not the source ledger. A corrupt index is backed up and writing may be blocked. |
| `lexicon.json` | Identity anchors, people and things, descriptions, impressions, self-authored entries, curve settings, and history | Mutable structured JSON. Old descriptions can be marked `superseded`, reset impressions `voided`, and self entries `ignored`; these are not automatic physical deletions. Corrupt files are backed up and write-blocked. |
| `affect.json` | Energy, daily state, legacy compatibility fields, and mood-tuning state | Mutable JSON. Legacy fields can remain for compatibility even when no longer written or injected. |
| `mood-dims.json` | Timestamped mood dimensions and reasons | Mutable JSON with active items and an `archived` list. Per-dimension active items are capped by moving older items to the archive, not by erasing them. |
| `pending-tuning.jsonl` | Requested mood-curve changes and reasons | Append-only operator-review queue. It has no automatic rotation. |
| `media/` and `stickers.json` | Kept image bytes plus descriptions, sender labels, timestamps, hashes, and inventory paths | `keep_image` copies accepted images into the inventory directory and adds an index entry. Files are not given an automatic TTL by this plugin. |
| `chat.jsonl` | Messages on the shared operator/owner channel, including sender role, recipient, kind, text, optional file metadata, and signature | Append-only. Corrections are new messages; the store API has no edit or delete operation. |
| `chat.key`, `chat.sign.json`, and related read state | Signing key, legacy signature boundary, cursors, and seen ids | Mutable supporting state. These files matter for backup and deletion verification even though they are not conversation content. |
| `audit.jsonl` | Samples and machine judgments about outbound text, plus delivery and target metadata | Append-only outbound evidence, not a full conversation transcript. It has no automatic rotation. |
| `medium.index.json.corrupt-*`, `lexicon.json.corrupt-*`, `affect.json.broken-*`, `mood-dims.json.corrupt-*`, and similar files | Copies of damaged state made before recovery | The code deliberately keeps these for diagnosis or recovery. They must be included in backup and deletion inventories. |
| Ledger integrity sidecars such as `*.integrity.audit.jsonl` | Fingerprints, timestamps, and ledger-change evidence | Append-oriented operational evidence. Preserve it when ledger integrity matters. |
| `profile.core.md`, `profile.persona.md`, and other operator-authored profile files | Identity and persona source text | Not generated from the ledgers above. They can contain identifiers and must be reviewed separately. |

No part of this storage layer applies encryption at rest. Filesystem permissions,
disk/volume encryption, backups, and access control are deployment responsibilities.

## 3. What `audit.jsonl` actually contains

`dsh-koi-audit` observes sends but does not block content. A normal schema `3` row can
include:

- Correlation and outcome fields: `schema`, `at`, `sentAt`, `auditId`, `session`,
  `source`, `sendOk`, `dropped`, `status`, `target`, and `sendLen`.
- Text measurements: `chars` is the full generated text length; `sample` is the first
  60 JavaScript string code units.
- Model and visual fields: `provider`, `model`, `hasImageContext`,
  `hasVisualDetail`, and up to 6 entries in `visualHits`.
- Internal-term and quote fields: `bracketInternal`, `bracketHits` (up to 3 entries,
  each clipped to 40 characters), `quotes`, `quoteTiers`, `quoteMisattributed`,
  `olderCorpusReadable`, `quoteUnverified`, and `quoteMisses` (up to 3 entries).
- Quote values are clipped to 400 characters before writing, with an ellipsis marker
  when truncation occurs. `quoteTiers` can contain more than one quote because it
  records the analyzed quote set.
- Ops-channel rows can additionally include corpus counters such as
  `corpusUnsigned`, `corpusBadSignature`, `corpusLegacy`, and `corpusBadLines`.

`auditId` is derived from session, turn, and step; it is not a platform message id.
The file proves that a sample and a set of heuristic judgments were recorded. It does
not preserve every character, every inbound message, or the complete conversation.
Some rows describe generated text that was dropped or failed to send.

The visual and internal-word checks are phrase-list heuristics. They produce evidence
for review; they are not authoritative semantic classifications.

## 4. Prompt-time sanitation is separate from disk storage

The memory prompt path applies a scrubber when `scrubPrivacy` is enabled. It replaces
the configured owner's real name with `〔P1〕`, the owner account number with `〔P2〕`,
32-character hexadecimal user ids with `〔P3〕`, and mainland-China-style 11-digit
mobile numbers with `〔P4〕`. Lexicon recall also applies a simplified prompt-boundary
mask for phone-like numbers, long digit strings, and 32-character hex ids.

The system prompt also tells the model that bracket drafts, ledger/version/field names,
internal columns, idle summaries, and self-review material are internal and must not be
sent. This is prompt discipline. The outbound gate does not classify or remove those
words, and the audit package only records evidence after generation.

None of these prompt rules sanitize the files on disk. The original name, account id,
phone number, message text, memory text, and samples may remain in JSONL or JSON files.
There is no automatic disk-side redaction, encryption, or secure-erasure mechanism.

## 5. Backup guidance

1. Inventory every resolved data directory and override. Include the default data
   directory, plugin-specific locations, profile files, sidecars, WAL files, chat keys,
   read state, audit files, ledger integrity files, corruption backups, and media.
2. Include external copies that are outside the data directory. In particular, vision
   admission can store images in the DSH attachment library; that library is separate
   from `media/` and from the channel's temporary media root.
3. For a consistent copy, stop writers or take a filesystem snapshot that covers the
   ledger, sidecars, WAL, and media together. Copying only `*.jsonl` files can miss
   `medium.index.json`, chat read state, or unflushed short-term WAL data.
4. Encrypt backups at rest and restrict access. The primary files are not encrypted by
   the plugins.
5. Test restoration. Confirm that ledgers, sidecars, signatures, and media paths still
   resolve, and that the runtime does not start from an unexpectedly empty index.

## 6. Rotation and retention guidance

The code has almost no automatic expiry for primary stores. The short-term active
window, memory fading, lexicon display states, and mood archive affect retrieval, not
physical retention. The notable exceptions are the channel plugin's temporary media
root, commonly provisioned with a 24-hour TTL, and the DSH attachment library, which
is treated as persistent and has no deletion API in the vision path.

Define a policy by data class rather than copying arbitrary defaults. For a consent-
based companion deployment, an example policy can use 30-90 days for daily short-term
messages, 90-365 days for chat and outbound audit evidence where incident review is
needed, and 30-180 days for kept media. Medium/long memories, lexicon entries, and
identity files often need to remain until they are corrected, no longer serve their
purpose, or a valid deletion request applies. Treat these ranges as policy examples,
not code defaults or universal legal advice.

Rotation procedure:

- Pause writers and take a consistent snapshot.
- Rotate chat, audit, and other append-only files at a line boundary, preserving the
  relationship between chat keys/signature metadata and the retained rows.
- Do not casually truncate or rewrite `medium.jsonl` or `long.jsonl`; recall and
  history semantics assume their rows remain. Removing rows is an explicit data-
  governance action, not routine housekeeping.
- Update indexes, read cursors, and integrity baselines after any approved rewrite.
- Verify that the running process reopened the intended files, then remove expired
  copies according to the same policy, including temporary and backup copies.

## 7. Responding to a deletion request

There is no supported one-command deletion that covers every store. Use a controlled,
repeatable procedure:

1. Verify the requester and define the scope in placeholders such as
   `<platform>:<stable-id>`, `<display-name>`, or `<time-range>`.
2. Stop all writers or enter a maintenance window. Record the request and actions in
   an out-of-band operations log that follows the same privacy policy.
3. Take a rollback snapshot only if policy permits it. Give that snapshot the same
   deletion deadline and access controls as the live data.
4. Inventory the stores below and search both direct identifiers and derived content.
5. Modify mutable JSON stores only while writers are stopped, then replace them
   atomically and update dependent indexes/state. Rebuild or verify signatures and
   fingerprints where applicable.
6. For append-only stores, create an approved filtered generation if erasure is
   required. This breaks the normal append-only property and may invalidate integrity
   evidence, so preserve an operations record of the exception without retaining the
   erased payload in ordinary backups.
7. Recheck corruption backups, temporary media, attachment copies, exports, and all
   replicas. Removing only the live row is not sufficient.
8. Restart, run health checks, verify that the identifiers no longer resolve in the
   authorized scope, and send a completion response.

Direct-filter starting points:

| Store | Fields to inspect | Limitation |
| --- | --- | --- |
| `short/*.jsonl` | `o` (short platform-id prefix), `w` (display name), `sid`, `r` (`u` = inbound, `b` = assistant-generated), and `x` (text) | The durable id is a prefix, and the body may mention the person without storing their id. Review text and sessions as well. |
| `medium.jsonl`, `long.jsonl` | `who`, `body.text`, `why`, and `id` | There is usually no stable platform id in the row. Search display names and content, then decide whether the record is truly about that person. |
| `lexicon.json` | People-map key, `people.*.oid`, `identity.value`, `display`, names, descriptions, impressions, `why`, and mentions | Name-keyed people and indirect mentions elsewhere in the file require review. |
| `affect.json` | Legacy `affection.people` keys, `lastPerson`, residue text, and related reasons | Current mood storage is separate and may refer to a person only in free text. |
| `mood-dims.json` | Dimension names, `why`, active items, and archived items | There is no per-person id field. Use content review. |
| `media/` and `stickers.json` | `from`, `desc`, `path`, `hash`, timestamps, and image bytes | Sender is a display string only; identity must be established from surrounding evidence. |
| `chat.jsonl` | `from`, `to`, `text`, `file`, timestamps, and signatures | `from` is normally a role such as operator or agent, not a person's platform id. Treat the shared channel as content requiring scope review. |
| `audit.jsonl` | `target`, `session`, `sample`, quote fields, visual/internal hits, and timestamps | It has samples, not the complete text. Some rows may contain no stable person id. |

Append-oriented stores with no normal delete API include `short/*.jsonl`,
`medium.jsonl`, `long.jsonl`, `chat.jsonl`, `audit.jsonl`, and
`pending-tuning.jsonl`. Their integrity and replay assumptions differ, so do not
rewrite them while producers are running. If policy requires post-hoc erasure, stop
the writers, produce a reviewed replacement, update dependent state, and document that
the append-only guarantee was intentionally broken for this request.

## 8. Media TTL versus durable copies

There are three distinct lifetimes:

1. The channel's temporary media root is transient, conventionally purged after about
   24 hours. It is not an inventory and is not a backup.
2. `keep_image` copies a file into `media/` with a content hash and records it in
   `stickers.json`. This is the durable inventory copy. If copying fails, the index may
   contain only a description and no usable image file.
3. Vision admission can save a separate copy in the DSH attachment library. It is
   content-deduplicated and has no deletion API in the current path. A media deletion
   procedure must address that library separately from `media/`.

When deleting inventory media, remove or update the index entry and every associated
file/replica under an approved procedure. Also scan `media/` for unindexed legacy files,
which `recall_image` can discover even though they have no inventory description.

