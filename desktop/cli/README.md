# Metis Remote Client CLI

The Linux CLI is a headless mode of Metis Desktop & Remote Client. It uses the same server pairing and appears in **Remote Devices**, without installing or starting Electron.

1. Download `Metis-Remote-Client-CLI-linux.tar.gz` from the same GitHub release as the desktop installers. Use Node.js 22 or later on Linux (x64 or ARM64). Optionally download the matching `.sha256` file and run `sha256sum -c Metis-Remote-Client-CLI-linux.tar.gz.sha256` before extracting.

   ```sh
   tar -xzf Metis-Remote-Client-CLI-linux.tar.gz
   cd metis-remote-cli
   ```

2. In Metis **Remote Devices**, create a **User** pairing code. As a normal Linux user, run `./metis-remote pair https://your-metis-server` and paste it at the hidden prompt. No code is passed in command arguments. For unattended enrollment, `--stdin` reads one code from a protected input stream.
3. Run `./metis-remote run`; **Remote Devices** should show the device online. `./metis-remote status` checks the pairing's server-side status. Ctrl+C disconnects it.

The client uses the existing device permission policies and the Linux user's own OS permissions. It never uses root or accepts an administrator pairing. No graphical capabilities are advertised, so remote screenshots, overlays and desktop notifications are unavailable. For persistent operation, use your existing process supervisor as the same user; there is no automatic autostart.

The device credential is saved with mode 0600 under `$XDG_CONFIG_HOME/metis-remote` (default: `~/.config/metis-remote`). Keep that directory private. Replacing the program archive does not overwrite the pairing. To remove an enrollment, disconnect the client and revoke that device in Metis. To enroll a different server, use a separate absolute `XDG_CONFIG_HOME` and a new code. If a pairing is interrupted, check the device list and private profile for an existing pairing before removing an abandoned `.pairing-lock` directory and issuing a new code.
