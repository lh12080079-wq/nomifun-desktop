# Fork additions: desktop UX improvements (7 items)

This branch implements seven desktop-focused UX requests on top of upstream
`nomifun-desktop` (base `98be137`).

## 1. Restore last window size and center at startup

- `apps/desktop/src/window_state.rs` persists the main window's logical inner
  size to `{data_dir}/window-state.json` when a resize settles (maximized and
  minimized states are not persisted so the next launch restores the previous
  normal size). `load` falls back to the 1280×832 default when the file is
  missing or malformed.
- `apps/desktop/src/main.rs` reads the saved size before building the window,
  clamps it to the primary monitor's logical size, applies `.inner_size(...)`
  and `.center()` at creation time so there is no visible first-paint jump or
  off-center correction.
- `min_inner_size(880, 600)` is unchanged.

## 2. Multi-model discussion / debate / relay

- New workspace tab "多模型讨论" (conversation right-hand rail) implemented in
  `ui/src/renderer/pages/conversation/Discussion/`.
  - Pick any number of chat-capable models across providers.
  - Three modes: `discuss` (roundtable), `debate` (alternating opening /
    rebuttal / closing) and `relay` (continuation).
  - Each participant receives the shared transcript of earlier turns, so
    models react to each other around one topic. State persists per
    conversation in `localStorage`.
  - Transcript can be inserted into the conversation composer to continue in
    the normal Agent chat.
- Backend endpoint `POST /api/discussion/complete`
  (`crates/backend/nomifun-app/src/router/discussion.rs`) performs one
  tool-free stateless Chat completion for a selected provider/model using the
  existing `ModelInvokeService::transform_text`, behind the same auth and
  owner checks as other authenticated routes.

## 3. Silent start on login

- Autostart is registered by `tauri-plugin-autostart` with the `--silent`
  argument (Windows Run entry / macOS LaunchAgent / Linux desktop entry).
- A `--silent` launch creates the main window hidden (`visible(false)`),
  places it minimized in the taskbar without showing a desktop window, and
  leaves the tray icon for restoring it. Manual launches are unchanged.
- Settings → System gains a "静默启动" switch (persisted as
  `system.startSilently`, mirrored to `{data_dir}/start-silent.json` so the
  shell can read it before the backend starts). Default: enabled.

## 4. Circular desktop companion shape

- `appearance.circular` (optional bool, backend
  `CompanionWindowConfig.circular`) is exposed in 伙伴形象 → "圆形显示".
- The desktop window and companion avatars clip the figure to a circle via
  `CompanionAvatar circular` / `CustomFigure circular`; custom figures are
  displayed in a square canvas centered inside the circle. Off keeps the
  original transparent silhouette.

## 5. Reorder / show / hide sidebar entries

- "自定义侧边栏" button in the sidebar footer opens `SiderCustomizer`: every
  primary entry has a visibility switch and up/down ordering buttons, plus
  "恢复默认".
- Persisted in `client_preferences` as `system.siderCustomization`
  (`{ order: string[], hidden: string[] }`), applied at runtime via
  `resolveSiderLayout` in `ui/src/common/config/siderCustomization.ts`.
  New entries added in later releases are appended automatically instead of
  disappearing.

## 6. One-click add all provider models

- Provider header gains an "一键添加全部模型" button next to "+".
  `bulkAddProviderModels` fetches the provider's catalog, skips existing
  models, resolves the chat protocol recommendation per model and saves each
  model through the normal `providerModel.save` upsert; per-model failures are
  isolated and reported as added / skipped / failed counts.

## 7. Keep-awake off now survives restart

- The bug: `useKeepAwake` stored `system.keepAwake`, while the native
  `setKeepAwake` bridge wrote a different key (`keepAwake`). On every restart
  `system.keepAwake` was unset, so the boot default (`?? true`) re-enabled keep
  awake.
- Fix in `ui/src/common/adapter/ipcBridge.ts`: `getKeepAwake` / `setKeepAwake`
  now use the single canonical key `system.keepAwake` (the same key the boot
  restore in `ThemeContext` reads). Turning it off, closing the app, and
  reopening now leaves it off until enabled again.

## Validation

Frontend (Bun 1.4.5, Windows):

- `bun run --filter=./ui typecheck` passes.
- `bun run --filter=./ui build` succeeds.
- `bun run check:desktop-ui-boundary` and `check:i18n` pass.
- UI test suites: sidebar (42 pass), companion (179 pass), model/system
  settings (17 pass), plus new unit tests for `discussionModel` and
  `siderCustomization` (9 pass).

Rust (Rust 1.100.1, MSVC Build Tools + Windows SDK 10.0.26100):

- `cargo check -p nomifun-companion --lib` — pass.
- `cargo test -p nomifun-companion --lib profile::tests` — 33 passed.
- `cargo check -p nomifun-app --lib` — pass (includes the new
  `router::discussion` route + `ModuleStates.discussion_invoke`).
- `cargo check -p nomifun-desktop --bin nomifun-desktop` — pass (includes
  `window_state.rs`, `set_start_silent`, window sizing/centering, silent
  launch, autostart args and resize persistence).
- `cargo test -p nomifun-desktop --bin nomifun-desktop window_state::tests`
  — 5 passed; `start_silent_tests` — 1 passed.
- `cargo fmt --check` on all changed Rust files — clean.

A note on the local setup: this sandbox had no preinstalled Rust/CMake/MSVC;
they were installed into `D:\dsh-data` for validation. No project
build-system files were changed to accommodate that.
