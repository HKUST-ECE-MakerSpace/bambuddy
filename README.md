# bambuddy

NixOS module for [Bambuddy](https://github.com/maziggy/bambuddy) — the
self-hosted Bambu Lab printer control centre. Runs the upstream pre-built
image under Docker on the lab server (`bambuddy.ecemaker.space`).

## Usage in lab-nixos

`flake.nix`:

```nix
bambuddy = {
  url = "github:HKUST-ECE-MakerSpace/bambuddy";
  inputs.nixpkgs.follows = "nixpkgs";
};
```

`features/bambuddy.nix`:

```nix
{ inputs, ... }: {
  imports = [ inputs.bambuddy.nixosModules.default ];
  services.bambuddy.enable = true;
}
```

## Options

| Option | Default | Meaning |
|---|---|---|
| `services.bambuddy.enable` | `false` | Enable the container + vhost |
| `services.bambuddy.port` | `8100` | Web UI port (host networking; 8000 is procurement) |
| `services.bambuddy.image` | `ghcr.io/maziggy/bambuddy:1.4.1` | Image tag to pin/bump |
| `services.bambuddy.stateDir` | `/var/lib/bambuddy` | Bind-mount root (`data/`, `logs/`) |
| `services.bambuddy.backupsDir` | `/home/ecemakers/bambuddy-backups` | Host dir for scheduled local backups (mounted at `/backups`) |
| `services.bambuddy.uid` / `gid` | `1000` / `100` | Host uid/gid files are written as |
| `services.bambuddy.domain` | `bambuddy.ecemaker.space` | Caddy vhost (`null` disables) |
| `services.bambuddy.slicerApi.{enable,image,port}` | `true`, `ghcr.io/maziggy/orca-slicer-api:bambuddy-1.4.1`, `3003` | OrcaSlicer sidecar for server-side slicing (127.0.0.1 only) |
| `services.bambuddy.bambuStudioApi.{enable,image,port}` | `true`, `ghcr.io/maziggy/bambu-studio-api:bambuddy-1.4.1`, `3101` | Bambu Studio sidecar for server-side slicing (127.0.0.1 only) |
| `services.bambuddy.bambuStudioWeb.{enable,image,port,domain,user,password,configDir,filesDir}` | `false`, `lscr.io/linuxserver/bambustudio:latest`, `3200`, `slicer.ecemaker.space`, `makerspace`, `null`, `/home/ecemakers/bambustudio-config`, `/home/ecemakers/slicer-files` | Full Bambu Studio desktop GUI streamed in browser (Selkies/KasmVNC) behind Caddy |

## Notes

- **Host networking** is required for LAN printer discovery and the virtual
  printer listeners (MQTT 8883, FTPS 990, RTSP 322, ...), so the container
  binds its ports directly on the host.
- State lives in `/var/lib/bambuddy` (`bambuddy.db`, `.jwt_secret`,
  `.mfa_encryption_key`, logs); back it up if printers are configured.
- Upstream docs: <https://github.com/maziggy/bambuddy>.
