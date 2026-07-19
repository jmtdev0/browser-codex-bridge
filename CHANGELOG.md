# Changelog

All notable changes to Browser-Codex Bridge are documented here.

## 0.6.1 - 2026-07-19

### Added

- A dedicated Browser-Codex Bridge logo and Chrome extension icons at 16, 32, 48, and 128 pixels.

## 0.6.0 - 2026-07-19

### Added

- Trusted mouse and keyboard input through Chrome DevTools Protocol for framework-controlled interfaces.
- Tab duplication, closing, back, forward, and cache-aware reload operations.
- Safe local file selection for `input[type=file]` controls without automatic form submission.
- One-shot, filtered network request interception that records and aborts one matching request.
- Focused helpers for SAP UI5 date controls and CodeMirror editors.

### Changed

- Expanded capture and interaction result metadata while keeping sanitized HTML as the default.
- Network sessions now stop automatically when their tab closes, always detach the debugger when stopped, and remain bounded by event and body limits.
- Documentation now distinguishes DOM-generated input from trusted browser input.

### Security

- The server remains bound to localhost and requires the bridge token for HTTP and WebSocket access.
- Same-origin requests continue to reject browser-controlled headers.
- Network capture remains opt-in, supports URL filtering and redaction, and is stored only in memory.
- Release checks reject known private paths, target-specific domains, local configuration, and capture artifacts.

## 0.5.2 - 2026-07-12

- Added deliberate same-origin requests using the selected tab's browser session.
- Added opt-in filtered network capture with bounded storage and sensitive-value redaction.

## 0.3.1 - 2026-07-09

- First public release with tab discovery, sanitized HTML capture, screenshots, navigation, clicks, and typing.
