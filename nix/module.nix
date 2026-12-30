# Bambuddy (https://github.com/maziggy/bambuddy): self-hosted command centre
# for Bambu Lab printers. Runs the upstream pre-built image under Docker;
# host networking is required for LAN printer discovery and the virtual
# printer listeners (MQTT 8883, FTPS 990, RTSP 322, ...). The web UI must not
# use 8000 on a host that already runs procurement, hence port 8100 by
# default; caddy fronts it as the configured domain. State lives in
# /var/lib/bambuddy (bind mounts); the image entrypoint chowns it to PUID:PGID.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.bambuddy;
in
{
  options.services.bambuddy = {
    enable = lib.mkEnableOption "Bambuddy Bambu Lab printer control centre";

    port = lib.mkOption {
      type = lib.types.port;
      default = 8100;
      description = "Port the Bambuddy web UI listens on (host networking).";
    };

    image = lib.mkOption {
      type = lib.types.str;
      default = "ghcr.io/maziggy/bambuddy:1.4.1";
      description = "Container image to run.";
    };

    stateDir = lib.mkOption {
      type = lib.types.str;
      default = "/var/lib/bambuddy";
      description = "Host directory holding the data and logs bind mounts.";
    };

    backupsDir = lib.mkOption {
      type = lib.types.str;
      default = "/home/ecemakers/bambuddy-backups";
      description = "Host directory for scheduled local backups (mounted at /backups).";
    };

    uid = lib.mkOption {
      type = lib.types.int;
      default = 1000;
      description = "Host uid the container writes files as.";
    };

    gid = lib.mkOption {
      type = lib.types.int;
      default = 100;
      description = "Host gid the container writes files as.";
    };

    domain = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = "bambuddy.ecemaker.space";
      description = "Caddy virtual host to expose the UI on; null disables the vhost.";
    };

    slicerApi = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Run the OrcaSlicer sidecar for server-side slicing.";
      };
      image = lib.mkOption {
        type = lib.types.str;
        default = "ghcr.io/maziggy/orca-slicer-api:bambuddy-1.4.1";
        description = "OrcaSlicer API sidecar image.";
      };
      port = lib.mkOption {
        type = lib.types.port;
        default = 3003;
        description = "Loopback port the sidecar listens on.";
      };
    };

    bambuStudioWeb = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = "Run the full Bambu Studio desktop GUI streamed in the browser (linuxserver/bambustudio).";
      };
      image = lib.mkOption {
        type = lib.types.str;
        default = "lscr.io/linuxserver/bambustudio@sha256:249ce317403dae972aa567d92472ab04dae87e057cfbe62c6d8b262e08ba72c1";
        description = "Bambu Studio web-GUI container image.";
      };
      port = lib.mkOption {
        type = lib.types.port;
        default = 3200;
        description = "Loopback HTTP port KasmVNC/Selkies is mapped to.";
      };
      domain = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = "slicer.ecemaker.space";
        description = "Caddy virtual host for the web GUI; null disables the vhost.";
      };
      user = lib.mkOption {
        type = lib.types.str;
        default = "makerspace";
        description = "Login user for the web GUI (KasmVNC basic auth).";
      };
      password = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Login password for the web GUI; null disables auth (do NOT expose without it).";
      };
      configDir = lib.mkOption {
        type = lib.types.str;
        default = "/home/ecemakers/bambustudio-config";
        description = "Host directory mounted at /config (Bambu Studio profiles/settings).";
      };
      filesDir = lib.mkOption {
        type = lib.types.str;
        default = "/home/ecemakers/slicer-files";
        description = "Host directory mounted at /files (shared model exchange).";
      };
    };

    bambuStudioApi = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Run the Bambu Studio sidecar for server-side slicing.";
      };
      image = lib.mkOption {
        type = lib.types.str;
        default = "ghcr.io/maziggy/bambu-studio-api:bambuddy-1.4.1";
        description = "Bambu Studio API sidecar image.";
      };
      port = lib.mkOption {
        type = lib.types.port;
        default = 3101;
        description = "Loopback port the Bambu Studio sidecar listens on.";
      };
    };
  };

  config = lib.mkIf cfg.enable {
    virtualisation.docker.enable = true;
    virtualisation.oci-containers.backend = "docker";
    virtualisation.oci-containers.containers.bambuddy = {
      image = cfg.image;
      autoStart = true;
      extraOptions = [
        "--network=host"
        "--cap-add=NET_BIND_SERVICE"
      ];
      volumes = [
        "${cfg.stateDir}/data:/app/data"
        "${cfg.stateDir}/logs:/app/logs"
        "${cfg.backupsDir}:/backups"
        # Local patch: upload to internal eMMC over :6000 (BambuTunnelLocal)
        # for printers with no SD card / USB stick (H2-series, P2S, X2D), so
        # the queue can dispatch to a slot-less H2C instead of holding it for
        # "No SD card" (upstream issue #2762). Files are copied from the repo
        # into stateDir by tmpfiles below and bind-mounted over the image's
        # Python modules.
        "${cfg.stateDir}/patches/bambu_tunnel.py:/app/backend/app/services/bambu_tunnel.py:ro"
        "${cfg.stateDir}/patches/print_scheduler.py:/app/backend/app/services/print_scheduler.py:ro"
        "${cfg.stateDir}/patches/print_queue.py:/app/backend/app/api/routes/print_queue.py:ro"
        "${cfg.stateDir}/patches/printer_manager.py:/app/backend/app/services/printer_manager.py:ro"
        "${cfg.stateDir}/patches/bambu_mqtt.py:/app/backend/app/services/bambu_mqtt.py:ro"
        "${cfg.stateDir}/patches/printer_models.py:/app/backend/app/utils/printer_models.py:ro"
        "${cfg.stateDir}/patches/main.py:/app/backend/app/main.py:ro"
        # Local patch: filament barcode scanner on the Inventory page
        # (Open Filament Database lookup endpoint + injected UI/static files).
        "${cfg.stateDir}/patches/barcode_scan.py:/app/backend/app/api/routes/barcode_scan.py:ro"
        # Local patch: group-scoped private filament (spool privacy API + UI).
        "${cfg.stateDir}/patches/spool_privacy.py:/app/backend/app/api/routes/spool_privacy.py:ro"
        "${cfg.stateDir}/patches/inventory.py:/app/backend/app/api/routes/inventory.py:ro"
        # Local patch: admin-only "Sync Members" button on Settings -> Users,
        # creates missing accounts from MakerSpace signups card-access users.
        "${cfg.stateDir}/patches/member_sync.py:/app/backend/app/api/routes/member_sync.py:ro"
        "/var/lib/private/signups/users:/signups/users:ro"
        "${cfg.stateDir}/patches/index.html:/app/static/index.html:ro"
        # Mount under /assets: only /assets (plus img/icons/fonts) is served as
        # static files; other root files fall through to the SPA catch-all.
        "${cfg.stateDir}/patches/bambuddy-scan.js:/app/static/assets/bambuddy-scan.js:ro"
        "${cfg.stateDir}/patches/bambuddy-member-sync.js:/app/static/assets/bambuddy-member-sync.js:ro"
        "${cfg.stateDir}/patches/bambuddy-private.js:/app/static/assets/bambuddy-private.js:ro"
        "${cfg.stateDir}/patches/zxing.min.js:/app/static/assets/bambuddy-zxing.min.js:ro"
      ];
      environment = {
        TZ = "Asia/Hong_Kong";
        PORT = toString cfg.port;
        PUID = toString cfg.uid;
        PGID = toString cfg.gid;
        SIGNUPS_USERS_DIR = "/signups/users";
      };
    };

    virtualisation.oci-containers.containers.bambuddy-orca-slicer = lib.mkIf cfg.slicerApi.enable {
      image = cfg.slicerApi.image;
      autoStart = true;
      ports = [ "127.0.0.1:${toString cfg.slicerApi.port}:3000" ];
      volumes = [
        "${cfg.stateDir}/slicer-orca:/app/data"
      ];
      environment = {
        NODE_ENV = "production";
        PORT = "3000";
        MAX_MODEL_UPLOAD_MB = "512";
      };
    };

    virtualisation.oci-containers.containers.bambuddy-bambu-slicer = lib.mkIf cfg.bambuStudioApi.enable {
      image = cfg.bambuStudioApi.image;
      autoStart = true;
      ports = [ "127.0.0.1:${toString cfg.bambuStudioApi.port}:3000" ];
      volumes = [
        "${cfg.stateDir}/slicer-bambu:/app/data"
      ];
      environment = {
        NODE_ENV = "production";
        PORT = "3000";
        MAX_MODEL_UPLOAD_MB = "512";
      };
    };

    virtualisation.oci-containers.containers.bambu-studio-web = lib.mkIf cfg.bambuStudioWeb.enable {
      image = cfg.bambuStudioWeb.image;
      autoStart = true;
      ports = [ "127.0.0.1:${toString cfg.bambuStudioWeb.port}:3000" ];
      volumes = [
        "${cfg.bambuStudioWeb.configDir}:/config"
        "${cfg.bambuStudioWeb.filesDir}:/files"
      ];
      extraOptions = [ "--shm-size=1g" ];
      environment = {
        PUID = toString cfg.uid;
        PGID = toString cfg.gid;
        TZ = "Asia/Hong_Kong";
        DARK_MODE = "true";
        CUSTOM_USER = cfg.bambuStudioWeb.user;
      } // lib.optionalAttrs (cfg.bambuStudioWeb.password != null) {
        PASSWORD = cfg.bambuStudioWeb.password;
      };
    };

    systemd.tmpfiles.rules = [
      "d ${cfg.stateDir} 0750 root root -"
      "d ${cfg.stateDir}/data 0750 ${toString cfg.uid} ${toString cfg.gid} -"
      "d ${cfg.stateDir}/logs 0750 ${toString cfg.uid} ${toString cfg.gid} -"
      "d ${cfg.backupsDir} 0750 ${toString cfg.uid} ${toString cfg.gid} -"
      "d ${cfg.stateDir}/slicer-orca 0755 root root -"
      "d ${cfg.stateDir}/slicer-bambu 0755 root root -"
      "d ${cfg.stateDir}/patches 0755 root root -"
      # tmpfiles type C skips an existing file whose mtime equals the store
      # source (both epoch), so remove old copies first to force refresh.
      "r ${cfg.stateDir}/patches/main.py"
      "r ${cfg.stateDir}/patches/print_queue.py"
      "r ${cfg.stateDir}/patches/barcode_scan.py"
      "r ${cfg.stateDir}/patches/spool_privacy.py"
      "r ${cfg.stateDir}/patches/inventory.py"
      "r ${cfg.stateDir}/patches/bambuddy-private.js"
      "r ${cfg.stateDir}/patches/index.html"
      "r ${cfg.stateDir}/patches/bambuddy-scan.js"
      "r ${cfg.stateDir}/patches/bambuddy-member-sync.js"
      "r ${cfg.stateDir}/patches/member_sync.py"
      "r ${cfg.stateDir}/patches/zxing.min.js"
      "C ${cfg.stateDir}/patches/bambu_tunnel.py 0644 root root - ${../patches/bambu_tunnel.py}"
      "C ${cfg.stateDir}/patches/print_scheduler.py 0644 root root - ${../patches/print_scheduler.py}"
      "C ${cfg.stateDir}/patches/print_queue.py 0644 root root - ${../patches/print_queue.py}"
      "C ${cfg.stateDir}/patches/printer_manager.py 0644 root root - ${../patches/printer_manager.py}"
      "C ${cfg.stateDir}/patches/bambu_mqtt.py 0644 root root - ${../patches/bambu_mqtt.py}"
      "C ${cfg.stateDir}/patches/printer_models.py 0644 root root - ${../patches/printer_models.py}"
      "C ${cfg.stateDir}/patches/main.py 0644 root root - ${../patches/main.py}"
      "C ${cfg.stateDir}/patches/barcode_scan.py 0644 root root - ${../patches/barcode_scan.py}"
      "C ${cfg.stateDir}/patches/spool_privacy.py 0644 root root - ${../patches/spool_privacy.py}"
      "C ${cfg.stateDir}/patches/inventory.py 0644 root root - ${../patches/inventory.py}"
      "C ${cfg.stateDir}/patches/bambuddy-private.js 0644 root root - ${../patches/bambuddy-private.js}"
      "C ${cfg.stateDir}/patches/index.html 0644 root root - ${../patches/index.html}"
      "C ${cfg.stateDir}/patches/bambuddy-scan.js 0644 root root - ${../patches/bambuddy-scan.js}"
      "C ${cfg.stateDir}/patches/bambuddy-member-sync.js 0644 root root - ${../patches/bambuddy-member-sync.js}"
      "C ${cfg.stateDir}/patches/member_sync.py 0644 root root - ${../patches/member_sync.py}"
      "C ${cfg.stateDir}/patches/zxing.min.js 0644 root root - ${../patches/zxing.min.js}"
    ]
    ++ lib.optionals cfg.bambuStudioWeb.enable [
      "d ${cfg.bambuStudioWeb.configDir} 0750 ${toString cfg.uid} ${toString cfg.gid} -"
      "d ${cfg.bambuStudioWeb.filesDir} 0750 ${toString cfg.uid} ${toString cfg.gid} -"
    ];

    services.caddy.virtualHosts = lib.mkMerge [
      (lib.mkIf (cfg.domain != null) {
        "${cfg.domain}".extraConfig = ''
          reverse_proxy localhost:${toString cfg.port}
        '';
      })
      (lib.mkIf (cfg.bambuStudioWeb.enable && cfg.bambuStudioWeb.domain != null) {
        "${cfg.bambuStudioWeb.domain}".extraConfig = ''
          reverse_proxy localhost:${toString cfg.bambuStudioWeb.port}
        '';
      })
    ];
  };
}
