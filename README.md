# Window Switcher

A [Decky Loader](https://github.com/SteamDeckHomebrew/decky-loader) plugin that
allows you to quickly switch between windows in Game Mode using the back
buttons on your Steam Deck or Steam Controller.

<img src="./assets/preview.png" width="200" />

## Features

- Bind Steam/QAM + A, B (short tap), L4, L5, R4, R5, or either stick click to
  the same actions, and
  optionally cycle windows with Steam/QAM + Left Stick left/right. SteamOS still
  sees these inputs, so any shortcut of its own for a combo also runs.
- Bind L4, L5, R4, and R5 to focus a specific window, or to cycle to the
  next/previous open window.
- Works with the Steam Deck's built-in controls and the Steam Controller (2026),
  wired, Bluetooth, or through the puck. L4/R4 are the upper back buttons and
  L5/R5 the lower ones on both.
- Two-button mappings: bind any pair of back buttons held together (e.g.
  L5 + R5). A single button that is part of a mapped pair triggers when it is
  released instead of when it is pressed, so pressing the pair doesn't also
  trigger the single buttons.
- Exclude windows from cycling by title. Patterns are not case-sensitive and
  must match the whole title; use `*` as a wildcard (`*Tracker*`, `Steam*`). The
  list applies to all games and can be overridden per game: open the plugin
  while the game is running and choose "Override for this game".
- Everything is saved and restored across restarts. Bindings to a specific
  window are matched again by app and window title, so they keep working when
  the window is reopened.

## Notes

- The cycle order is the order in which windows were first seen.
- Per-game overrides apply to the game you are cycling _from_.
- The plugin reads the controllers over HID, so the "Controllers" line at the
  top of the plugin menu shows what was detected. Check the Decky logs if the
  Steam Controller shows "no input yet".
