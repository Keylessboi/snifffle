# Moving to the server

Developed on an Intel N150 VM with 6 GB of RAM and no NVIDIA GPU. The target is about 100 GB of RAM and 8 GB of VRAM.

1. Copy this folder. Install Node 24+, git and `@opencode/cli`.
2. `npm test`, then `node src/cli.ts doctor`.
3. `node src/cli.ts install && node src/cli.ts timer`; sign in with `opencode auth login`.
4. Optionally copy `~/.local/share/deepseek-god-mode/` to keep the ledger and probe results.
5. `export GODMODE_PROFILE=server` allows four agents (also set it in the service: `opencode service set env GODMODE_PROFILE server`).
6. For headless use, `loginctl enable-linger` keeps the timer running after logout. Repeat [phone access](remote.md).

## Local models

Measured on the dev VM with llama.cpp b12859 and LFM2.5-1.2B-Instruct Q4_K_M on CPU, while other work was running:
a six-word title took 13 s, and a request to quote the error line from a 1,000-token log took 59 s and returned the wrong line.
It used 1.2 GB of RAM. Local models are therefore off by default. Re-measure speed **and accuracy** on the server before routing anything to them.
No code connects a local utility model yet. The router hook needs an adapter service (see README).
