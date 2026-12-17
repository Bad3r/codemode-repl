{ pkgs, ... }:
{
  runtimeInputs = [
    pkgs.deadnix
    pkgs.nixfmt
    pkgs.shellcheck
    pkgs.shfmt
  ];

  settings.tree-root-file = "flake.lock";

  settings.formatter = {
    deadnix = {
      command = "deadnix";
      options = [ "--edit" ];
      includes = [ "*.nix" ];
      pipeline = "nix";
      priority = 1;
    };
    nixfmt = {
      command = "nixfmt";
      includes = [ "*.nix" ];
      pipeline = "nix";
      priority = 2;
    };
    shellcheck = {
      command = "shellcheck";
      includes = [
        "*.sh"
        "*.envrc"
      ];
      pipeline = "shell";
      priority = 1;
    };
    shfmt = {
      command = "shfmt";
      options = [
        "-w"
        "-i"
        "2"
      ];
      includes = [
        "*.sh"
        "*.envrc"
      ];
      pipeline = "shell";
      priority = 2;
    };
  };
}
