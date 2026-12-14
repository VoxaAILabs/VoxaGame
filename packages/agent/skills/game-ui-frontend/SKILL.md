---
name: game-ui-frontend
description: Design a readable, reachable game interface in the creator's visual language.
---

# Interface and controls

Start with what the player needs to see, decide and do. Choose a style that belongs to the game. Minimalist layouts, terminal typography, monochrome graphics, modern vectors, painted panels and in-world objects are all valid. A scalable 9-Slice Frame can preserve illustrated corners when useful.

## Hierarchy and legibility

Keep important actions and current state distinct from secondary information. Test contrast over the brightest and darkest gameplay moments. Use readable type, visible focus, selected and disabled states. Pair color with a shape, label or other cue. Keep live text, numbers and localized labels separate from artwork. Check long translations and changing values.

## Reach and input

At 1280×720 and 390×844, respect safe areas and avoid clipping, overlap and horizontal overflow. Keep touch targets at least 44×44 CSS pixels and verify the actual hit regions. Check that a thumb over a control leaves essential play visible. Match keyboard and touch hints to available input. Clear controls on release, cancellation, blur and restart.

Choose buttons, direct manipulation, `one-thumb-gesture` or `split-gesture-fighter` by interaction needs. See `references/mobile-control-matrix.md` for layouts and `references/in-game-diegetic-ui.md` for optional artwork techniques.

## Verify

Play through start, a busy moment, menus, results and restart. Inspect real screenshots with and without overlays. Confirm modal focus, input isolation, scrolling, dismissal and recovery. Respect reduced motion and flash settings.
