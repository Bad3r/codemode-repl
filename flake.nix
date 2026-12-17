{
  description = "Standalone, hardened JavaScript Code Mode REPL library and CLI";

  nixConfig = {
    allow-import-from-derivation = false;
  };

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { self, nixpkgs }:
    let
      supportedSystems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs supportedSystems;
      pkgsFor = forAllSystems (system: import nixpkgs { inherit system; });
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = pkgsFor.${system};
        in
        rec {
          codemode-repl = pkgs.callPackage ./package.nix { };
          default = codemode-repl;
        }
      );

      apps = forAllSystems (
        system:
        let
          package = self.packages.${system}.default;
          app = {
            type = "app";
            program = nixpkgs.lib.getExe package;
            meta.description = package.meta.description;
          };
        in
        {
          codemode-repl = app;
          default = app;
        }
      );

      overlays.default = final: _prev: {
        codemode-repl = final.callPackage ./package.nix { };
      };

      formatter = forAllSystems (system: pkgsFor.${system}.treefmt.withConfig ./treefmt.nix);

      devShells = forAllSystems (system: {
        default = import ./devshell.nix {
          pkgs = pkgsFor.${system};
          formatter = self.formatter.${system};
        };
      });

      checks = forAllSystems (
        system:
        let
          pkgs = pkgsFor.${system};
          package = self.packages.${system}.codemode-repl;
        in
        {
          package = pkgs.runCommand "check-codemode-repl" { } ''
            for f in ${package}/* ${package}/.[!.]*; do
              case "$(basename "$f")" in
                bin|sbin|lib|lib64|libexec|share|include|etc|opt|Applications|nix-support|'*'|'.[!.]*') ;;
                *) echo "codemode-repl: $f is not FHS-like"; exit 1 ;;
              esac
            done
            ln -s ${package} "$out"
          '';

          cli-smoke =
            pkgs.runCommand "codemode-repl-cli-smoke"
              {
                nativeBuildInputs = [
                  package
                  pkgs.coreutils
                  pkgs.gnugrep
                ];
              }
              ''
                export HOME="$TMPDIR"
                test "$(codemode-repl -e '21 * 2')" = "42"
                codemode-repl -e 'await $`printf ok`.text()' | grep -qx 'ok'
                codemode-repl --xml -e "self.log('hi'); ({ ok: true })" | grep -q '<log>hi</log>'
                codemode-repl --print-declarations | grep -q 'declare function file'
                codemode-repl --print-prompt | grep -q '<repl-output>'
                touch "$out"
              '';

          treefmt =
            pkgs.runCommand "treefmt-check"
              {
                nativeBuildInputs = [ self.formatter.${system} ];
              }
              ''
                cp -r ${self} source
                chmod -R +w source
                cd source
                HOME="$TMPDIR" treefmt --no-cache --fail-on-change
                touch "$out"
              '';

          devshell-default = self.devShells.${system}.default;
        }
      );
    };
}
