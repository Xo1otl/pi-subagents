# pi-subagents

Async, hierarchical subagents for pi with a TUI switcher.

## Install

```sh
pi install ./tools/pi-subagents
```

Or load directly: `pi -e ./tools/pi-subagents/index.ts`.

## Tools

- `subagent(instructions, model?, effort?)` — Starts an async child session in the same workspace; delivers its result when done.
- `report_to_parent(result)` — Subagents only. Submits the final result once children and tracked jobs settle.

## Controls & Config

- **Switcher** (fullscreen `tuiMode`): `/subagents [id]`, `Ctrl+Shift+A`, or `← ←` at editor start. Steer running agents, continue finished ones, or press `Ctrl+C` to interrupt (twice to stop with descendants).
- **Nesting depth**: `subagents.maxDepth` in `settings.json` (positive integer, default unlimited). Override for the session with `/subagents-depth [N|unlimited|reset]`.

## Development

```sh
bun install
bun run test && bun run typecheck && bun run lint
```

Layers: `runtime/` ← `agent/` ← `ui/` (via `agent/protocol.ts`), enforced by Biome.
