---
name: repository-exploration
description: Use before changing unfamiliar code.
---

Search before reading: grep for names, glob for structure, language-server lookups where available.
Read the ranges you need, not whole directories. Delegate broad sweeps to the gm-explore agent.
Check callers of anything whose behaviour you change. Do not re-read a file that has not changed.
