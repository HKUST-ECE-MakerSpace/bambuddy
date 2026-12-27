{
  description = "Bambuddy — self-hosted Bambu Lab printer control centre for the ECE MakerSpace";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
  };

  outputs =
    { self, nixpkgs }:
    {
      nixosModules.default = import ./nix/module.nix;
      nixosModules.bambuddy = import ./nix/module.nix;
    };
}
