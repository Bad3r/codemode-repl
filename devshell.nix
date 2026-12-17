{ pkgs, formatter }:
pkgs.mkShellNoCC {
  packages = [
    pkgs.bun
    pkgs.nodejs
    pkgs.python3
    pkgs.typescript
    pkgs.typescript-language-server
    formatter
  ];

  shellHook = ''
    export PRJ_ROOT="$PWD"
  '';
}
