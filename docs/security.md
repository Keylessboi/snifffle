# Security notes

- **`gm solve` treats agents as hostile** whenever `--allow-shell` or `--verify` is used (needs `bubblewrap` and `passt`):
  - Each agent works in a **standalone copy** of the repository. The host collects changes with a git directory and index the agent never had access to, with hooks, filesystem monitor and user config disabled, and refuses trees containing a nested git directory.
  - Each agent gets a **throwaway OpenCode profile** holding only a copy of the sign-in's access token. It never sees your OpenCode database, server password, session history or refresh token. The profile is deleted when the agent finishes.
  - **bubblewrap** hides the home folder, makes `sudo` impossible (`no_new_privs`), clears the environment and mounts the harness read-only.
  - **pasta** gives agents internet access but no route to services listening on this machine.
  - **Verification** runs in a fresh copy with only the patch applied, with no network. `--verify-ro` mounts checks that agents cannot see.
  - Patches that add binary files are not auto-selected unless `--allow-binary`.
  - An agent's token ledger is read defensively and re-priced by the host.
- **What this does not stop.** An agent has internet access and can read its access token (long-lived: about a month on the sign-in tested), so a hijacked agent could send the token, or the repository contents, elsewhere. Signing out revokes the sign-in. Agents can reach your local network. An agent can misreport its own token use; the provider's usage meter is the independent check. This is namespace isolation on a shared kernel, not a virtual machine. `--no-sandbox` removes all of it.
- **Fixed 2026-12-01.** Versions before this commit let a sandboxed agent run commands on the host (through git settings read during patch collection) and read the OpenCode server password. Found by an internal review agent, with a working demonstration of the git route. Do not run earlier versions with `--allow-shell` or `--verify`.
- **Interactive `opencode` sessions are not sandboxed.** They use OpenCode's permissions, and the text-matching denies for `sudo` and `git push` are easy to get around.
- OpenCode's `build` agent keeps OpenCode's default permissions; the harness restricts only its `gm-*` agents.
- A verify pass is only as strong as the tests. Runs where an agent edited test files are flagged and ranked below others, and detection is by file name.
- Free models are untrusted and may keep your data. `privacy: "strict"` uses only models documented as not training on it. Some still retain data (beam-free: 30 days).
- The Go token comes from OpenCode's plugin API, stays in memory, and goes only to the Go usage endpoint. A key file is optional and must be mode 600. The key variable is removed from agent and verify processes.
- Peer board notes are framed as data. That lowers prompt-injection risk and does not remove it. Board names are not authenticated against a process that writes the database directly.
- The budget stop covers requests made through OpenCode with this plugin loaded. It cannot see other machines in real time beyond what the usage endpoint reports, which is cached.
- A local router URL must be loopback; anything else is ignored.
