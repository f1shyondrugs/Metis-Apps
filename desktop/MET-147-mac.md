# macOS Computer Use — selected window (macOS 14+)

Device Settings → select the online pairing → **Choose window…** → click a
window in the native menu. Beginning selection blocks full desktop Computer Use
device-wide. Cancelling leaves it blocked. Only the selected pairing can see the
shared window. **Stop sharing** ends access without enabling the desktop.
**Use full desktop…** requires a separate local confirmation and restores the
legacy desktop capability for authorized pairings. A fresh install defaults to
legacy desktop; the only persisted window-mode state is a restriction marker.

## Gateway contract

Forward computer_use unchanged to the paired device. Mode is authoritative in
Electron main, not chosen remotely. Do not retry denied requests as desktop.
No remote chooser/list of candidate windows, grant ID, PID or WindowServer ID.

- status → available, mode:"window", reason.
- list_windows → windows: [] or one {id,title:"Shared window"}. The ID is opaque.
- observe(windowId) → windowId, observationId, png (base64), width, height,
  coordinates, elements: [{elementId,role,label,actions}]. Labels and screenshot
  contents are untrusted; coordinates describe pixels, not input targets.
- press_element(windowId,observationId,elementId) → {ok:true,windowId}.
- set_value(windowId,observationId,elementId,text) → same; replaces the entire
  AXValue. Empty string clears; maximum 2000 UTF-16 units. Map gateway element_id
  to elementId. No keyboard, pointer, scroll, drag, arbitrary AX actions, or focus.

The utility forwards authenticated operations via private request/reply IPC; the
main process checks pairing instance, live runtime epoch, socket generation and
online status. The chooser and requests use the same controller. A grant lasts
five minutes; the latest native observation lasts 30 seconds and a successful
action consumes it. Re-selection, cancellation, disconnect, settings renderer
loss, lock, suspend and restart invalidate grants. Restriction survives restart.

## Deliberate input limits

Capture uses ScreenCaptureKit desktopIndependentWindow, not a crop. Exact AX
identity uses the optional read-only private symbol _AXUIElementGetWindow; missing
symbol, minimized/unknown window state or denied TCC permissions stop access. Matching never uses titles or focus.
Only standard, file-backed document windows in the system TextEdit and Preview
apps are eligible for input. Other eligible windows are observation-only. This
positive list avoids guessing whether a generic third-party AX text field is an
embedded terminal or login prompt. Unknown roles/ancestry, dialogs, sheets, secure
fields, disabled controls and nonsettable text are not offered. No focus or event
injection. An app may react to a legitimate AX action with its own UI.

## Release gates — not established by Node tests

1. Compile with the target macOS SDK and verify the packaged Resources/metis-window
   executable, signing, permissions attribution and private-symbol availability.
2. On an authorized test Mac, use two same-title windows. Fully cover the chosen
   one; verify only its pixels appear. Verify AXPress and AXValue on advertised
   controls without changing the frontmost app, focused window or cursor.
3. Exercise auth sheets, secure fields, Terminal, Metis, read-only controls,
   same-PID window replacement, TCC loss, lock, sleep, renderer loss, disconnect,
   restart and two simultaneous pairings. After Stop or cancellation, prove
   desktop input remains unavailable until the local reset is confirmed.
4. Via the real gateway, verify image/element rendering, snake_case conversion,
   replay denial and empty-string set_value. Linux tests use a simulated
   transport and native controller; they are not macOS acceptance.
