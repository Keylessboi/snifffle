---
name: failure-recovery
description: Use after crashes, interrupted work, or repeated failures.
---

Inspect the real state first: git status, the diff, the last test output. Do not trust memory of it.
Do not discard changes you did not make. Retry only when something has changed.
Ask the user when progress needs a decision, credentials, or anything destructive.
