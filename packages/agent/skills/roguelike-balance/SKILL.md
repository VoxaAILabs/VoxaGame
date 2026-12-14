---
name: roguelike-balance
description: Roguelike wave pacing, DPS/HP scaling curves, auto-shooter feel, upgrade synergies, magnet/XP economy, and run-scoped state isolation.
---

# Roguelike & Survivor Balance Craft

## Wave pacing and economy

Choose pacing by the intended run length. Test crowd density and progression on several seeds. Compare weak and strong builds, confirm that choices meaningfully change play and that threats are legible before damage. Make tradeoffs and costs readable in the game's chosen interface.

## State Isolation & Determinism (Press Make Hard Rules)
- **Never mutate base `src/config.json` tuning values** during in-run upgrades! Store temporary run bonuses (extra projectiles, magnet bonus, damage multiplier, speed buff) in ephemeral run state and reset them cleanly on `restart()`.
- Drive all enemy spawns, drops, and upgrade rolls from a seeded random source so identical seeds produce reproducible opening runs.
- Check the opening with idle and active inputs so the player has time to react.
