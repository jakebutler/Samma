{
  description = "Samma – privacy-first voice dictation, meeting transcription & notes";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      supportedSystems = [ "x86_64-linux" ];
      forAllSystems = nixpkgs.lib.genAttrs supportedSystems;
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
          samma = pkgs.callPackage ./nix/package.nix { };
        in
        {
          default = samma;
          samma = samma;
        }
      );

      overlays.default = _final: _prev: {
        samma = self.packages.x86_64-linux.samma;
      };

      nixosModules.default = import ./nix/module.nix self;
    };
}
