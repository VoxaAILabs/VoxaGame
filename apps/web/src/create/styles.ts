/**
 * Apple Craft Web Studio Workbench stylesheet.
 * Strictly adheres to the tonal elevation ladder, glass hierarchy, zero nested bordered boxes,
 * zero neon badges, borderless typographic metadata, tabular numerals, and native SF Pro / PingFang stack.
 */
export const CREATE_STUDIO_CSS = `
:root {
  --vs-canvas: #0d0e11;
  --vs-pane: #13151a;
  --vs-stage: #090a0d;
  --vs-surface: rgba(255, 255, 255, 0.045);
  --vs-surface-hover: rgba(255, 255, 255, 0.085);
  --vs-surface-active: rgba(255, 255, 255, 0.12);
  --vs-glass: rgba(28, 30, 36, 0.84);
  --vs-glass-highlight: rgba(255, 255, 255, 0.10);
  --vs-divider: rgba(255, 255, 255, 0.07);
  --vs-text: rgba(255, 255, 255, 0.92);
  --vs-text-2: rgba(255, 255, 255, 0.56);
  --vs-text-3: rgba(255, 255, 255, 0.34);
  --vs-accent-bg: rgba(255, 255, 255, 0.92);
  --vs-accent-fg: #0d0e11;
  --vs-danger: #ff6961;
  --vs-danger-wash: rgba(255, 105, 97, 0.12);
  --vs-font: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", sans-serif;
  --vs-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
  --vs-spring: cubic-bezier(0.22, 1, 0.36, 1);
}

[data-theme="light"] {
  --vs-canvas: #f4f4f2;
  --vs-pane: #f9f9f8;
  --vs-stage: #111216;
  --vs-surface: rgba(15, 20, 28, 0.045);
  --vs-surface-hover: rgba(15, 20, 28, 0.085);
  --vs-surface-active: rgba(15, 20, 28, 0.12);
  --vs-glass: rgba(250, 250, 249, 0.88);
  --vs-glass-highlight: rgba(255, 255, 255, 0.65);
  --vs-divider: rgba(15, 20, 28, 0.08);
  --vs-text: rgba(20, 22, 26, 0.92);
  --vs-text-2: rgba(20, 22, 26, 0.58);
  --vs-text-3: rgba(20, 22, 26, 0.38);
  --vs-accent-bg: #14161a;
  --vs-accent-fg: #ffffff;
}

.vs-shell {
  display: grid;
  grid-template-rows: 52px minmax(0, 1fr);
  height: 100dvh;
  width: 100%;
  background: var(--vs-canvas);
  color: var(--vs-text);
  font-family: var(--vs-font);
  -webkit-font-smoothing: antialiased;
  overflow: hidden;
}

.vs-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 0 20px;
  background: var(--vs-canvas);
  border-bottom: 1px solid var(--vs-divider);
}

.vs-topbar-left,
.vs-topbar-right {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.vs-title-input {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--vs-text);
  font: 600 14px/1.3 var(--vs-font);
  letter-spacing: -0.015em;
  padding: 4px 8px;
  border-radius: 7px;
  min-width: 140px;
  max-width: 280px;
  transition: background 160ms var(--vs-spring);
}

.vs-title-input:hover,
.vs-title-input:focus {
  outline: none;
  background: var(--vs-surface);
}

.vs-meta-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--vs-text-2);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.vs-meta-dot::before {
  content: "\\00B7";
  margin-right: 8px;
  color: var(--vs-text-3);
}

.vs-btn {
  appearance: none;
  border: 0;
  border-radius: 8px;
  padding: 6px 12px;
  min-height: 30px;
  font: 500 12.5px/1.2 var(--vs-font);
  color: var(--vs-text-2);
  background: var(--vs-surface);
  cursor: pointer;
  transition: background 180ms var(--vs-spring), color 160ms ease, transform 180ms var(--vs-spring);
  font-variant-numeric: tabular-nums;
}

.vs-btn:hover:not(:disabled) {
  background: var(--vs-surface-hover);
  color: var(--vs-text);
}

.vs-btn[aria-pressed="true"],
.vs-btn[aria-expanded="true"],
.vs-btn.is-active {
  background: var(--vs-surface-active);
  color: var(--vs-text);
}

.vs-btn-primary {
  background: var(--vs-accent-bg);
  color: var(--vs-accent-fg);
  font-weight: 600;
}

.vs-btn-primary:hover:not(:disabled) {
  background: #ffffff;
  color: #0d0e11;
}

.vs-btn-ghost {
  background: transparent;
}

.vs-btn-danger-ghost {
  background: transparent;
  color: var(--vs-danger);
}

.vs-btn-danger-ghost:hover:not(:disabled) {
  background: var(--vs-danger-wash);
  color: var(--vs-danger);
}

.vs-btn:disabled {
  opacity: 0.42;
  cursor: default;
}

.vs-workspace {
  display: grid;
  grid-template-columns: minmax(340px, 420px) minmax(0, 1fr);
  min-height: 0;
}

@media (max-width: 900px) {
  .vs-workspace {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(280px, 48%) minmax(0, 1fr);
  }
}

.vs-chat-pane {
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  background: var(--vs-pane);
  border-right: 1px solid var(--vs-divider);
  min-height: 0;
}

.vs-stream {
  overflow-y: auto;
  padding: 20px 20px 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.vs-entry-hero {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 0 8px;
}

.vs-entry-title {
  margin: 0;
  font-size: 20px;
  font-weight: 620;
  letter-spacing: -0.024em;
  color: var(--vs-text);
}

.vs-entry-subhead {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--vs-text-2);
}

.vs-template-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(156px, 1fr));
  gap: 16px;
  padding-top: 4px;
}

.vs-template-tile {
  appearance: none;
  border: 0;
  padding: 0;
  background: transparent;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 8px;
  transition: transform 200ms var(--vs-spring);
}

.vs-template-tile:hover {
  transform: scale(1.02);
}

.vs-template-art {
  width: 100%;
  aspect-ratio: 16 / 9;
  border-radius: 10px;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.08), 0 8px 24px rgba(0, 0, 0, 0.28);
}

.vs-template-name {
  font-size: 13px;
  font-weight: 560;
  color: var(--vs-text);
  letter-spacing: -0.01em;
}

.vs-template-desc {
  font-size: 11.5px;
  color: var(--vs-text-2);
  line-height: 1.4;
}

.vs-remix-banner {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border-radius: 12px;
  background: var(--vs-surface);
}

.vs-remix-heading {
  font-size: 11.5px;
  font-weight: 560;
  color: var(--vs-text-2);
  letter-spacing: 0.01em;
}

.vs-remix-source {
  font-size: 14px;
  font-weight: 600;
  color: var(--vs-text);
}

.vs-remix-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.vs-msg-user {
  align-self: flex-end;
  max-width: 88%;
  padding: 10px 14px;
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.075);
  color: var(--vs-text);
  font-size: 13px;
  line-height: 1.55;
}

.vs-msg-assistant,
.vs-msg-system {
  font-size: 13px;
  line-height: 1.58;
  color: var(--vs-text);
}

.vs-msg-system {
  font-size: 12px;
  color: var(--vs-text-2);
}

.vs-progress-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--vs-surface);
  font-size: 12px;
  color: var(--vs-text-2);
  font-variant-numeric: tabular-nums;
}

.vs-logs-wrap {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.vs-logs-panel {
  margin: 0;
  padding: 10px 12px;
  border-radius: 10px;
  background: rgba(0, 0, 0, 0.24);
  font: 11px/1.55 var(--vs-mono);
  color: var(--vs-text-2);
  max-height: 180px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

.vs-composer {
  padding: 12px 16px 16px;
  border-top: 1px solid var(--vs-divider);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.vs-composer-input {
  width: 100%;
  min-height: 64px;
  max-height: 180px;
  resize: vertical;
  border: 0;
  border-radius: 12px;
  padding: 10px 12px;
  background: var(--vs-surface);
  color: var(--vs-text);
  font: 13px/1.5 var(--vs-font);
  box-sizing: border-box;
}

.vs-composer-input:focus {
  outline: none;
  background: var(--vs-surface-hover);
}

.vs-composer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.vs-stage-pane {
  position: relative;
  display: flex;
  flex-direction: column;
  background: var(--vs-stage);
  min-height: 0;
  overflow: hidden;
}

.vs-stage-frame-wrap {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

.vs-stage-iframe {
  width: 100%;
  height: 100%;
  border: 0;
  background: #000000;
}

.vs-stage-empty {
  text-align: center;
  max-width: 340px;
  padding: 24px;
}

.vs-stage-empty h2 {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 580;
  color: var(--vs-text);
}

.vs-stage-empty p {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--vs-text-2);
}

.vs-glass-bar {
  position: absolute;
  top: 16px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 14px;
  border-radius: 12px;
  background: var(--vs-glass);
  backdrop-filter: blur(24px) saturate(180%);
  box-shadow: inset 0 1px 0 var(--vs-glass-highlight), 0 12px 32px rgba(0, 0, 0, 0.36);
  z-index: 4;
}

.vs-compare-panel {
  border-top: 1px solid var(--vs-divider);
  padding: 14px 20px;
  background: var(--vs-glass);
  backdrop-filter: blur(24px) saturate(180%);
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.vs-compare-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.vs-compare-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}

.vs-compare-side {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--vs-surface);
  font-variant-numeric: tabular-nums;
}

.vs-popover[hidden] { display: none; }
.vs-popover {
  position: absolute;
  top: 56px;
  right: 20px;
  width: min(300px, calc(100vw - 40px));
  max-height: calc(100dvh - 76px);
  overflow-y: auto;
  box-sizing: border-box;
  padding: 14px;
  border-radius: 14px;
  background: var(--vs-glass);
  backdrop-filter: blur(24px) saturate(180%);
  box-shadow: inset 0 1px 0 var(--vs-glass-highlight), 0 18px 44px rgba(0, 0, 0, 0.45);
  display: flex;
  flex-direction: column;
  gap: 10px;
  z-index: 10;
}

.vs-model-option {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  padding: 8px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--vs-text);
  text-align: left;
  cursor: pointer;
}

.vs-model-option:disabled { opacity: 0.6; cursor: not-allowed; }
.vs-model-efforts { display: flex; gap: 6px; }
.vs-model-efforts .vs-btn { flex: 1; }
.vs-model-efforts [aria-pressed="true"] { background: var(--vs-surface-active); }
.vs-model-option:hover:not(:disabled),
.vs-model-option[aria-selected="true"] {
  background: var(--vs-surface-active);
}

.vs-notice {
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--vs-surface);
  font-size: 12px;
  color: var(--vs-text-2);
}

.vs-notice[data-kind="error"] {
  color: var(--vs-danger);
}
`;
