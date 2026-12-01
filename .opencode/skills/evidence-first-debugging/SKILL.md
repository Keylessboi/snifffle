---
name: evidence-first-debugging
description: Use for bugs, failing tests and unexpected behaviour.
---

1. Reproduce the failure and keep the exact command and output.
2. Read the whole error. Check recent changes.
3. State one hypothesis and the observation that would disprove it. Test that before editing.
4. Fix the cause, then rerun the original reproduction and the surrounding tests.
5. If two fixes fail, stop editing and revisit the assumptions behind both.
