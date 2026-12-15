# NomiFun 0.8.23 — Desktop UX fork release

This release is based on upstream NomiFun 0.8.22 with seven desktop UX
improvements.

## Highlights

1. **Restore window size and center on startup** — the last normal main-window
   size is saved and restored (clamped to the current primary monitor),
   centered before first paint.
2. **Multi-model discussion** — a new “多模型讨论” workspace tab lets several
   models from different providers take part in a roundtable discussion, debate
   or relay on one topic, with the shared transcript passed to every
   participant.
3. **Silent startup on login** — autostart launches minimized to the taskbar
   without showing a desktop window. Toggle under Settings → System → 静默启动.
4. **Circular desktop companion** — 伙伴形象 → 圆形显示 clips the desktop
   companion figure to a circle.
5. **Customizable sidebar** — show/hide and reorder the primary sidebar entries
   from the sidebar footer; preferences persist across restarts.
6. **One-click bulk model import** — a provider action fetches the provider's
   model catalog and adds every missing chat-compatible model, reporting
   added/skipped/failed counts.
7. **Keep-awake setting now persists** — turning keep-awake off survives a
   restart (the read and write keys were mismatched).

## Platform assets

- Windows x64 NSIS installer: `NomiFun_0.8.23_x64-setup.exe`

## Notes

- This build is unsigned.
- Built from source on Windows x64. Upstream automatic-update feed settings are
  unchanged, so this fork is installed manually.
