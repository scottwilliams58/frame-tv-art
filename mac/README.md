# Frame TV Art for Mac

A self-contained app: no Python, Terminal or browser. Rust talks to the TV, and the window shows the Gallery layout from the Python app, which still works on its own.

| | |
|---|---|
| `src/art.rs` | One connection to the TV: requests, thumbnails, uploads |
| `src/tv.rs` | Keeping that connection healthy: idle checks, retries, time limits |
| `src/settings.rs`, `src/token.rs` | Settings and mattes; the saved permission tokens |
| `src/main.rs` | The window, its menu, and the commands the page can call |
| `ui/` | The page. `vendor/` holds Cropper.js 1.6.1 and Lucide 0.575.0, so it works offline |

## Build

Needs Rust, Xcode's command line tools, and `cargo install tauri-cli --version "^2" --locked`. In this folder:

```
cargo test
cargo tauri build
```

The app is then in `target/release/bundle/macos/`. Drag it to Applications.

`tests/` uses a pretend TV. To check a real one without changing anything on it:

```
cargo run --example probe -- 192.168.1.100
```

## Good to know

- **"This Mac can't reach the TV"** usually means macOS is blocking the app. Turn it on in System Settings, Privacy & Security, Local Network. After a rebuild macOS may ask again.
- Permission tokens are shared with the Python app, in `~/.cache/frame-tv-art`.
- The log is in `~/Library/Logs/com.scottwilliams.frametvart/`.
- Unlike the Python app, it can't upload to TVs with the oldest Art Mode version (0.97).
