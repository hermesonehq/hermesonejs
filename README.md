# hermesone

Installer and updater for [Hermes Desktop](https://github.com/fathah/hermes-desktop). Installing the package detects your OS and architecture, downloads the matching release, and launches the installer.

## Install

```
npm install hermesone
```

On install it will:

- Detect your platform (`darwin`, `win32`, `linux`) and architecture.
- Fetch the latest Hermes Desktop release.
- Download the matching asset (`.dmg` on macOS, `setup.exe` on Windows, `.AppImage` on Linux).
- Launch the installer.

Set `HERMESONE_SKIP_INSTALL=1` to skip the postinstall step.

## Global install

```
npm install -g hermesone
```

Installing globally exposes the `hermesone` command on your `PATH`, so you can run it from any directory:

```
hermesone update
hermesone version
```

## CLI

```
hermesone <command>
```

| Command   | Description                                              |
| --------- | ------------------------------------------------------- |
| `install` | Download and install the latest Hermes Desktop.         |
| `update`  | Update Hermes Desktop if a newer release is available.  |
| `version` | Print the currently installed Hermes Desktop version.   |
| `help`    | Show usage.                                             |

The installed version is tracked in `~/.hermesone/state.json`.

## Programmatic API

```ts
import { install, update, getInstalledVersion } from "hermesone";

await install();
await update();
const current = await getInstalledVersion();
```

## License

ISC
