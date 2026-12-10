# Large changes in checked stages

A cheap model loses its way in one long session (see the forgetting experiments in the notebook). It does much
better on a short task with a check it can run. `gm stages` turns a large change into a row of short ones:

```bash
node src/cli.ts stages plan.json
```

Each stage is one `solve` with its own check. A stage that passes is applied and committed, under your git identity,
before the next one starts. Each stage's check also runs every earlier stage's check, so a later stage cannot quietly
break an earlier one (set `"keepEarlier": false` to turn that off). The plan stops at the first stage that does not
pass; run it again and it resumes there, skipping stages that passed at a commit still in the history. Progress is
kept next to the plan, in `plan.json.state.json`.

## A plan

Paths are relative to the plan's folder. Keep the checks outside the repository and pass them with `verifyRo`, where
agents cannot see or edit them. `gpu` passes the graphics devices through (see `--gpu` in the README); `mounts` puts
data read-only at a fixed path.

For example, adding neural texture compression to a game with both decoding paths:

```json
{
  "repo": "../game",
  "stages": [
    { "name": "encoder", "task": "Add a tool that compresses the game's material textures with neural texture compression and writes them next to the originals. Research the published methods and libraries first.",
      "verify": "checks/encoder.sh", "verifyRo": ["checks"], "mounts": ["assets:/data/assets"] },
    { "name": "load-time", "task": "When the game loads a compressed texture, decode it to the usual GPU block format, keeping the original path as a fallback.",
      "verify": "checks/load-time.sh", "verifyRo": ["checks"], "gpu": true },
    { "name": "shader", "task": "Decode compressed textures in the shaders when sampling, on GPUs that support it, falling back to decode-on-load elsewhere.",
      "verify": "checks/shader.sh", "verifyRo": ["checks"], "gpu": true, "rounds": 4 }
  ]
}
```

Write the checks before the stages run, and try them with `check-checker` on a known-good and a known-bad change.
A rendering check can render a fixed scene to a PNG and compare it with a reference rendered from the original
textures:

```bash
node /path/to/harness/src/cli.ts image-check reference.png out.png --min-psnr 38
```

`image-check` reads PNG (8 or 16 bits, any color type, not interlaced) and binary PPM/PGM, prints the PSNR, the
largest per-channel difference and how many pixels differ, and exits 1 when a limit (`--min-psnr`, `--max-diff`) is
missed. Frame time and GPU memory checks are game-specific: have the check run the game's own benchmark mode and
compare against numbers recorded before the change.
