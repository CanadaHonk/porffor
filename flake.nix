{
  description = "Porffor JavaScript and TypeScript AOT compiler";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
    # 26.05 is the last Nixpkgs release to support Intel macOS.
    nixpkgs-intel-darwin.url = "github:NixOS/nixpkgs/nixpkgs-26.05-darwin";
  };

  outputs =
    {
      self,
      nixpkgs,
      nixpkgs-intel-darwin,
    }:
    let
      systems = [
        "aarch64-darwin"
        "aarch64-linux"
        "x86_64-darwin"
        "x86_64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      pkgsFor =
        system:
        (if system == "x86_64-darwin" then nixpkgs-intel-darwin else nixpkgs).legacyPackages.${system};
      compilerTools = pkgs: [
        pkgs.stdenv.cc
        pkgs.stdenv.cc.bintools
        pkgs.pkg-config
        pkgs.curl
        pkgs.unzip
        pkgs.gitMinimal
        pkgs.bash
        pkgs.findutils
        pkgs.unixtools.getconf
      ];
      compilerLibraries = pkgs: [
        pkgs.libuv
        pkgs.openssl
        pkgs.zlib
        pkgs.brotli
        pkgs.zstd
      ];
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          pkgConfigPath = pkgs.lib.concatMapStringsSep ":" (
            dir: pkgs.lib.makeSearchPathOutput "dev" dir (compilerLibraries pkgs)
          ) [ "lib/pkgconfig" "share/pkgconfig" ];
          porffor = pkgs.llvmPackages.stdenv.mkDerivation {
            pname = "porffor";
            version = self.shortRev or "unstable";
            src = self;

            nativeBuildInputs = [
              pkgs.makeWrapper
              pkgs.nodejs_24
              pkgs.pkg-config
            ];
            buildInputs = [ pkgs.libuv ];

            buildPhase = ''
              runHook preBuild

              versionLine=$(grep -m1 '^globalThis\.version = ' runtime/index.js) || {
                echo "Porffor version assignment not found in runtime/index.js" >&2
                exit 1
              }
              substituteInPlace runtime/index.js \
                --replace-fail "$versionLine" "globalThis.version = 'Nix build (${self.shortRev or "dirty"})';"
              node --experimental-import-text --disable-warning=ExperimentalWarning \
                runtime/index.js c --compress-data runtime/index.js -o porf.c
              "$CC" -O2 porf.c -o porf $(pkg-config --cflags --libs libuv) -lm \
                ${pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isDarwin "-Wl,-stack_size,0x4000000"}

              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall

              install -Dm755 porf "$out/bin/porf"
              wrapProgram "$out/bin/porf" \
                --prefix PATH : "${pkgs.lib.makeBinPath (compilerTools pkgs)}" \
                --suffix PKG_CONFIG_PATH : "${pkgConfigPath}"

              runHook postInstall
            '';

            meta = {
              description = "Ahead-of-time JavaScript and TypeScript compiler";
              homepage = "https://porffor.dev";
              license = pkgs.lib.licenses.mit;
              mainProgram = "porf";
              platforms = systems;
            };
          };
        in
        {
          inherit porffor;
          default = porffor;
        }
      );

      devShells = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        {
          default = pkgs.mkShell {
            packages = [ self.packages.${system}.porffor ] ++ compilerTools pkgs;
          };
        }
      );
    };
}
