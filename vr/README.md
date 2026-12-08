# AuraVR — the same graph, in the headset

Local server + Three.js/WebXR client. It reads the **`.aura/graph.db`** an Aura
analysis writes and renders it as an immersive scene: files as nodes, imports as
edges, a wrist menu, a detail card, beacons and search.

## It lives here now

AuraVR was its own repository (`monticma/AuraVR`); it was imported into this one
under `vr/` with its history, because the two projects share a contract — the
**database schema**. AuraVisualizer writes `.aura/graph.db`, AuraVR reads it
table by table: when a column or a table changes on one side, the other must
follow. One repository makes that a single commit instead of two that can drift
apart silently.

- Canonical source: **this folder**.
- The old repository is archived; it can still be pulled with
  `git subtree pull --prefix=vr auravr main` (the `auravr` remote points there).
- Everything here is **excluded from the VSIX** (`.vscodeignore`) for now: this
  is a standalone app, not extension code.

## Standalone use

```sh
cd vr
npm install

# HTTPS on the LAN, dev server with HMR — the path used with a headset
npm run vr -- --db /path/to/repo/.aura/graph.db

# built assets only (no Vite), what an embedded server will use
npm run build && npm run vr -- --prod --db /path/to/repo/.aura/graph.db
```

| Variable | Default | What it does |
|----------|---------|--------------|
| `AURAVR_DB` | `<cwd>/.aura/graph.db` | the snapshot to read (`--db` does the same) |
| `AURAVR_PORT` | `8443` | HTTP/HTTPS port |
| `AURAVR_HOST` | `127.0.0.1`, `0.0.0.0` with TLS | bind address |
| `AURAVR_TLS` | off | self-signed certificate covering `localhost` and every LAN address |

The certificate lands in `.auravr/tls/`, the layout cache in `.auravr/layout/`;
both are ignored by git, as is `dist/`.

## Planned: launched from the extension

`Aura: Start VR Server` will spawn this server with `AURAVR_DB` pointing at the
**current workspace's** `.aura/graph.db`, on port 8443 (a setting), with TLS on.
The server already re-reads the database when its revision changes, so a
re-analysis is visible in the headset without restarting anything.

See `docs/Architecture.md` for the scene graph, the layout contract and the XR
subsystems.
