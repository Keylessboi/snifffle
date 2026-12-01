# Shared board

`src/board/index.ts` is the coordination store for agents working on one task. Several processes may open the same SQLite file.

## Credit

The protocol idea comes from DeLM (https://github.com/yuzhenmao/DeLM, MIT licence; paper arXiv:2606.10662): an append-only event log, a claimable work queue and FACT/FAIL notes. The code here was written independently.

Taken from the DeLM protocol: queue states `open -> claimed(owner) -> done(summary, owner)`; items keyed by normalized subject (lowercase, whitespace collapsed), so republishing reuses the item; one winner per claim and the loser learns the owner; one unfinished item per actor; only the owner completes; notes are FACT or FAIL with `text`, `scope`, `basis`; immutable entries; optional `requestId` for retries; reads from a sequence number.

Added by this project:

- **Claim leases.** Default 10 minutes, maximum 24 hours. `renew` extends by the original duration unless given a new one. A lease is dead from the instant `leaseUntil` is reached. The next operation that looks at the queue logs an `expire` event and reopens the item. A late `complete` is refused even if nobody else has claimed the item; claim it again first.
- **FACT needs a basis.** An empty basis is refused. The board cannot check that the basis is true.
- **Size limits** (characters): subject 200, detail 4000, summary 2000, note text 2000, scope 300, basis 1000, actor 120, requestId 200. Oversized input is refused, not cut.
- **`digest(sinceSeq, maxChars, excludeActor?)`** for prompt injection of peer findings.

The board does not share or apply files between workspaces.

## Behaviour

- Expected refusals return `{ ok: false, reason, message }`; claim refusals also carry `won: false` and `owner`. Database failures (disk, a lock held for over 5 s) throw.
- Claiming an item you already hold returns `won: false`, `already_claimed`, with yourself as owner. Use `renew` to extend.
- Repeating `complete` with the same actor and summary succeeds with `replayed: true`.
- `requestId` is scoped to an actor. Reusing it with different content gives `request_id_conflict`. Refused requests are not remembered.
- Writes, including check-then-write, run in `BEGIN IMMEDIATE` transactions. A partial unique index also enforces one claim per actor.
- Triggers reject `UPDATE` and `DELETE` on the event log. The `items` table is a projection written in the same transaction as its event. This guards against bugs, not against a process that edits the file deliberately.
- Actor names are not authenticated. The caller must assign them.
- `queueEmpty()` is also true for a board that never had items.

## Digest

The digest contains notes and completion summaries, one line each, inside `<peer-board-data>` with a statement that the content is data and not instructions. Every peer string is JSON-quoted, with `<`, `>`, invisible characters and bidirectional controls escaped, so an entry cannot add lines or close the frame. This framing lowers the risk of prompt injection but cannot remove it: a model may still follow text it was told to treat as data. Tool permissions are the real control.

`text.length <= maxChars` always. Pass the returned `lastSeq` to the next call. Entries that do not fit come next time; one larger than the whole budget is clipped and marked so the cursor cannot stall. If `maxChars` cannot hold the frame plus a useful line (the frame is about 230 characters), the result is empty and `lastSeq` does not move.
