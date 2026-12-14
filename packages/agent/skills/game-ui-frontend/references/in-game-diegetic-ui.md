---
name: in-game-diegetic-ui
description: Optional world-themed controls, scalable artwork and accessible labels.
triggers: [card, cards, upgrade, shop, reward, relic, blessing, badge, icon, dialog, plaque, saas, nine-slice, 9-slice, 卡牌, 强化, 商店, 徽章, 图标, 结算]
---

# Interface artwork

Use a physical surface when it helps someone understand the interaction. For example, a dial can show its available range through tick marks. A plain vector indicator or a text command can serve the same purpose in a different world.

- Keep decoration behind the interactive content. Lay out the action, its cost and consequence before adding ornament.
- For a scalable illustrated frame, preserve corners with nine-slice insets and stretch the center. Keep text, focus rings, values and states in separate layers.
- A glyph, silhouette, full-color illustration or text label can identify the action. Provide accessible names and distinguish selected, disabled and unavailable states without relying solely on color.
- Test the longest label and smallest viewport. Check contrast, safe areas and hit regions while the scene moves behind the panel.
