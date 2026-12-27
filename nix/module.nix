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
        default = "lscr.io/linuxserver/bambustudio:latest";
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
      ];
      environment = {
        TZ = "Asia/Hong_Kong";
        PORT = toString cfg.port;
        PUID = toString cfg.uid;
        PGID = toString cfg.gid;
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
