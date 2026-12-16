# Install Mau for the current user

1. On Apple Silicon macOS or x64 Linux, use the release installer below. A local CI release with `MAU_ARCHIVE_DIR` set uses `sh "$MAU_ARCHIVE_DIR/install.sh"` instead. The installer verifies the platform archive against its SHA-256 checksum. It does not need a checkout, Node, Docker or administrator access. Leave `MAU_VERSION` unset for the latest stable download, with automatic fallback to the newest published release (including a pre-release) with both platform files. Use `MAU_VERSION=v…` to pin a tag for installation. On macOS the installer places the bundled Mau.app in `${MAU_APP_DIR:-$HOME/Applications}`.
2. Put `$HOME/.local/bin` on PATH in the current shell. Run `mau doctor`. Installed commands, authentication and model discovery have separate statuses. Unknown means unverified. Ask the user to sign in interactively if required. Never copy credentials or test quota with a model call.
3. Tell the user that native partners run without container isolation, using their files, network and existing logins. Start with `mau up --wait` or add `--no-open` on headless machines. On macOS this uses a per-user LaunchAgent and opens Mau.app by default. Use `--browser` to open the browser instead. If the app is missing, Mau opens the browser automatically. Linux supports a background process for the current login. Add `--temporary` for an isolated test without launchd.
4. Verify `mau status` reports both running and healthy. A saved remote login is preserved. Use `export MAU_TARGET=native` for local commands. Never paste a sign-in link, token or service log in chat.
5. For an optional team, run `mau team init --template starter --dry-run`. Show the proposed roles and any missing sign-ins. When requested, run `mau team init --template starter`, then `mau partner list`. Retry the same command to finish partial setup. One available kernel creates two partners. The remaining seat can be filled after another supported kernel becomes available. A blank room stays empty.
6. Use `mau config list` to inspect settings, `mau config set ui.fontSize large` to change one, and `mau config reset ui.fontSize` to restore it. Bypass as a default requires human confirmation in Web settings. Use `mau up --restart --wait` to drain and restart the macOS service, or `mau stop` to stop an idle managed service.

```sh
curl --proto '=https' -fsSL https://raw.githubusercontent.com/Olorinm/mau/main/scripts/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
mau doctor
```

Installed runtimes check for updates after startup and every six hours. Turn off automatic downloads in General settings or with `mau config set updates.auto false`. Run `mau update --check` to inspect, `mau update` to prepare a verified newer runtime, or `mau update --restart` to also request an idle restart. When a managed service can restart into the prepared version, the download icon appears in the Mau.app title bar or in the navigation rail in a browser. Source checkouts are skipped.

Commands emit JSON. Use `--pretty` for indentation. On failure read the last JSON line of stderr. Only execute a non-null `fixCommand` after checking its relevance. If `requiresHuman` is true, describe `humanAction` to the user. Source installations retain the foreground `mau local` and Docker deployment workflows.
