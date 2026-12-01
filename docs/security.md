# Security notes

- **`gm solve` sandboxes model-written commands with bubblewrap** whenever `--allow-shell` or `--verify` is used: no home folder, kernel-level `no_new_privs` so `sudo` cannot work, no desktop keyring or service sockets, a cleared environment, and a read-only copy of the harness so an agent cannot change policy or the spending cap. `--verify` additionally has no network and no OpenCode data. `--no-sandbox` removes all of this.
- **What the agent sandbox does not stop.** Agents have network access and can read OpenCode's own sign-in, which the client needs to reach the model. A hostile instruction that took control of an agent could send that token, or the worktree's contents, elsewhere. Agents can also write the harness state folder (ledger, board, other runs), so they could tamper with the local accounting; the provider's usage meter is the independent check. Only run tasks on code you trust.
- **Interactive `opencode` sessions are not sandboxed.** They use OpenCode's permissions, and the text-matching denies for `sudo` and `git push` are easy to get around.
- OpenCode's `build` agent keeps OpenCode's default permissions; the harness restricts only its `gm-*` agents.
- A verify pass is only as strong as the tests. Runs where an agent edited test files are flagged and ranked below others, and detection is by file name.
- Free models are untrusted and may keep your data. `privacy: "strict"` uses only models documented as not training on it. Some still retain data (beam-free: 30 days).
- The Go token comes from OpenCode's plugin API, stays in memory, and goes only to the Go usage endpoint. A key file is optional and must be mode 600. The key variable is removed from agent and verify processes.
- Peer board notes are framed as data. That lowers prompt-injection risk and does not remove it. Board names are not authenticated against a process that writes the database directly.
- The budget stop covers requests made through OpenCode with this plugin loaded. It cannot see other machines in real time beyond what the usage endpoint reports, which is cached.
- A local router URL must be loopback; anything else is ignored.
