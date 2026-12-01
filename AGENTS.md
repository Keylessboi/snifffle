# Working on this repository

- `npm test` and `npm run typecheck` must pass. Node 24+, zero runtime dependencies.
- Code runs under both Node type stripping and OpenCode's Bun runtime: erasable TypeScript only, `.ts` import paths.
- Never patch or fork OpenCode. Use its plugin API, and add any new dependency on its behaviour to `src/doctor.ts`.
- Anything rewriting request history must keep earlier bytes stable, or DeepSeek's prompt cache is lost.
- No code that works around provider rate limits (proxies, IP or account rotation, spoofed clients).
- Contracts shared between modules live in `src/shared/`.
