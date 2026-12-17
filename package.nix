{
  bash,
  bun,
  coreutils,
  gnugrep,
  lib,
  makeWrapper,
  python3,
  stdenvNoCC,
}:

let
  packageJson = lib.importJSON ./package.json;
in
stdenvNoCC.mkDerivation {
  pname = "codemode-repl";
  version = packageJson.version;

  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./LICENSE
      ./README.md
      ./assets
      ./package.json
      ./src
      ./tests
      ./tsconfig.json
    ];
  };

  strictDeps = true;
  dontBuild = true;

  nativeBuildInputs = [ makeWrapper ];
  nativeCheckInputs = [
    bash
    bun
    coreutils
    gnugrep
    python3
  ];

  doCheck = true;
  checkPhase = ''
    runHook preCheck

    HOME="$TMPDIR" bun test

    runHook postCheck
  '';

  installPhase = ''
    runHook preInstall

    mkdir -p "$out/lib/codemode-repl" "$out/bin"
    cp -r assets package.json src "$out/lib/codemode-repl/"

    makeWrapper "${lib.getExe bun}" "$out/bin/codemode-repl" \
      --add-flags "$out/lib/codemode-repl/src/cli.ts" \
      --suffix PATH : "${lib.makeBinPath [ bash ]}"

    install -Dm644 README.md "$out/share/doc/codemode-repl/README.md"
    install -Dm644 LICENSE "$out/share/licenses/codemode-repl/LICENSE"

    runHook postInstall
  '';

  doInstallCheck = true;
  nativeInstallCheckInputs = [ gnugrep ];
  installCheckPhase = ''
    runHook preInstallCheck

    HOME="$TMPDIR" "$out/bin/codemode-repl" --help | grep -q "codemode-repl"
    test "$(cd "$TMPDIR" && HOME="$TMPDIR" "$out/bin/codemode-repl" -e "21 * 2")" = "42"
    HOME="$TMPDIR" "$out/bin/codemode-repl" --print-declarations | grep -q "declare function file"

    runHook postInstallCheck
  '';

  passthru = {
    runtimeInputs = [
      bash
      bun
    ];
  };

  meta = {
    description = packageJson.description;
    homepage = "https://github.com/Bad3r/codemode-repl";
    license = lib.licenses.agpl3Plus;
    sourceProvenance = [ lib.sourceTypes.fromSource ];
    mainProgram = "codemode-repl";
    platforms = bun.meta.platforms;
  };
}
