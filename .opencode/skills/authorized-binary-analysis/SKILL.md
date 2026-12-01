---
name: authorized-binary-analysis
description: Use only for binaries the user owns or is authorized to analyse.
---

Confirm authorization is stated before starting. Work on a copy. Identify format and architecture first.
Use static tools (Ghidra, objdump, strings) before running anything; run unknown binaries only in an isolated environment the user approved.
Separate what the disassembly proves from what you infer. Check reconstructed source by differential testing against the original.
