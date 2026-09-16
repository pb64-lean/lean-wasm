args:
let
  nixpkgs = if (args.system or builtins.currentSystem) == "x86_64-darwin" then fetchTarball {
    url = "https://github.com/NixOS/nixpkgs/archive/8029b6c369415ee1ef02a86f352806348f104db9.tar.gz";
    sha256 = "1gyr2pg6lck6c7lh0bm9fmdyn5cw0n8xsb3bxflqsmqiwr6xjcbi";
  } else fetchTarball {
    url = "https://github.com/NixOS/nixpkgs/archive/02f5696b0e6097e589076d886b317b83ff0437d7.tar.gz";
    sha256 = "1vhwlpyiyj9wlwgsqj3z0wnhr624cdkfmaqkgl1lyw825mn8jlcn";
  };
  mkDriver = pkgs:
    let
      inherit (pkgs) lib;
      system = pkgs.stdenv.hostPlatform.system;
      isLinux = pkgs.stdenv.hostPlatform.isLinux;
      pins = {
        "chromium-headless-shell@aarch64-darwin" = { url = "https://cdn.playwright.dev/builds/cft/153.0.8010.12/mac-arm64/chrome-headless-shell-mac-arm64.zip"; name = "playwright-1.63.0-chromium-headless-shell-aarch64-darwin.zip"; hash = "sha256-idgKbSbM0Mz9UeItnhKXKDhirysM2R3OB0WbNcoAWfI="; };
        "chromium-headless-shell@aarch64-linux" = { url = "https://cdn.playwright.dev/builds/cft/153.0.8010.12/linux-arm64/chrome-headless-shell-linux-arm64.zip"; name = "playwright-1.63.0-chromium-headless-shell-aarch64-linux.zip"; hash = "sha256-1DPEUXLHg244Ek/lRfdnsCIQv7Q6YmLwiil0c6jpHJk="; };
        "chromium-headless-shell@x86_64-darwin" = { url = "https://cdn.playwright.dev/builds/cft/153.0.8010.12/mac-x64/chrome-headless-shell-mac-x64.zip"; name = "playwright-1.63.0-chromium-headless-shell-x86_64-darwin.zip"; hash = "sha256-XC6qGq1iERu1pw3QiJ3TCT8xQid7j3iVeiOCV+6F8Ak="; };
        "chromium-headless-shell@x86_64-linux" = { url = "https://cdn.playwright.dev/builds/cft/153.0.8010.12/linux64/chrome-headless-shell-linux64.zip"; name = "playwright-1.63.0-chromium-headless-shell-x86_64-linux.zip"; hash = "sha256-qdoCiGGgz3if8lwv7UX18ar5ae2SR4NbanghpPevnR0="; };
        "chromium@aarch64-darwin" = { url = "https://cdn.playwright.dev/builds/cft/153.0.8010.12/mac-arm64/chrome-mac-arm64.zip"; name = "playwright-1.63.0-chromium-aarch64-darwin.zip"; hash = "sha256-kw4qLBWt26yh/psHv6UgZnvO1VbXmIcHGGgZy0J57zs="; };
        "chromium@aarch64-linux" = { url = "https://cdn.playwright.dev/builds/cft/153.0.8010.12/linux-arm64/chrome-linux-arm64.zip"; name = "playwright-1.63.0-chromium-aarch64-linux.zip"; hash = "sha256-fYpLT/KJ7+RKBlAaUZ3xQsTBj/96rxwUAaP7sSs70Gk="; };
        "chromium@x86_64-darwin" = { url = "https://cdn.playwright.dev/builds/cft/153.0.8010.12/mac-x64/chrome-mac-x64.zip"; name = "playwright-1.63.0-chromium-x86_64-darwin.zip"; hash = "sha256-ThLiuKKXout5wWJY5Glhxz+Kovpr5rHTzbtVP7XU7xw="; };
        "chromium@x86_64-linux" = { url = "https://cdn.playwright.dev/builds/cft/153.0.8010.12/linux64/chrome-linux64.zip"; name = "playwright-1.63.0-chromium-x86_64-linux.zip"; hash = "sha256-iqw1ARwY9uLRBpYVSviaVyisLd1txvrST/3yQ8P8/Vo="; };
        "ffmpeg@aarch64-darwin" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/ffmpeg/1011/ffmpeg-mac-arm64.zip"; name = "playwright-1.63.0-ffmpeg-aarch64-darwin.zip"; hash = "sha256-fXfrDUS1msxAZfqiR2wN8aJCzJBMNG+CBiaBjJU8Unc="; };
        "ffmpeg@aarch64-linux" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/ffmpeg/1011/ffmpeg-linux-arm64.zip"; name = "playwright-1.63.0-ffmpeg-aarch64-linux.zip"; hash = "sha256-JijAPwUxj/gSyMm6ryB96i3fU+gYwNyTZxSw++OvsAk="; };
        "ffmpeg@x86_64-darwin" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/ffmpeg/1011/ffmpeg-mac.zip"; name = "playwright-1.63.0-ffmpeg-x86_64-darwin.zip"; hash = "sha256-F+0Vovpg08dBgb78sr33ybsojRmyo7mJO5S2PyziYOQ="; };
        "ffmpeg@x86_64-linux" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/ffmpeg/1011/ffmpeg-linux.zip"; name = "playwright-1.63.0-ffmpeg-x86_64-linux.zip"; hash = "sha256-68dPxblIMBdqPCkUrpa9i8f2qR9PM4kCMPhKFy7mHMw="; };
        "firefox@aarch64-darwin" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/firefox/1543/firefox-mac-arm64.zip"; name = "playwright-1.63.0-firefox-aarch64-darwin.zip"; hash = "sha256-EnmOrFfK0zpGbXMV3a4TUKMm3t0WfuSsczB0JfT6jyg="; };
        "firefox@aarch64-linux" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/firefox/1543/firefox-ubuntu-24.04-arm64.zip"; name = "playwright-1.63.0-firefox-aarch64-linux.zip"; hash = "sha256-EKDHFuuT7n5Xqr+NYmvTW1xAB1F8kHCPZ2NPZApHpWk="; };
        "firefox@x86_64-darwin" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/firefox/1543/firefox-mac.zip"; name = "playwright-1.63.0-firefox-x86_64-darwin.zip"; hash = "sha256-cXaTrlDiL2BwiVpzvFVG3IYv/fh+a6mJKl+eQjsxJ0E="; };
        "firefox@x86_64-linux" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/firefox/1543/firefox-ubuntu-24.04.zip"; name = "playwright-1.63.0-firefox-x86_64-linux.zip"; hash = "sha256-sJBehEJ8wWK5puQ5K+FOXlTgrekRyDY5liyAeLJzVl4="; };
        "webkit-mac14@aarch64-darwin" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/2251/webkit-mac-14-arm64.zip"; name = "playwright-1.63.0-webkit-mac14-aarch64-darwin.zip"; hash = "sha256-J1Tspbq4dzprExVSjn2PNCl3rOeZs6kTFOG+DLMk7kk="; };
        "webkit-mac14@x86_64-darwin" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/2251/webkit-mac-14.zip"; name = "playwright-1.63.0-webkit-mac14-x86_64-darwin.zip"; hash = "sha256-UM5dcAQnSwGxBt2lzu5nAwE7e9DQOERXzZOlJM7TQgI="; };
        "webkit@aarch64-darwin" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/2359/webkit-mac-15-arm64.zip"; name = "playwright-1.63.0-webkit-aarch64-darwin.zip"; hash = "sha256-M5AsmPwEQvkW6qHgBq93XwPGXFVOrLp45EZYG6L3H/0="; };
        "webkit@aarch64-linux" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/2359/webkit-ubuntu-24.04-arm64.zip"; name = "playwright-1.63.0-webkit-aarch64-linux.zip"; hash = "sha256-AehLXMK05KOd7ZWMD+RkvQoVbZoP468FPPTPP847YRY="; };
        "webkit@x86_64-darwin" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/2359/webkit-mac-15.zip"; name = "playwright-1.63.0-webkit-x86_64-darwin.zip"; hash = "sha256-udYgbvNMttdk98mr97j6lPoTCUe8XZjdvlLwEapyeS0="; };
        "webkit@x86_64-linux" = { url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/2359/webkit-ubuntu-24.04.zip"; name = "playwright-1.63.0-webkit-x86_64-linux.zip"; hash = "sha256-jBKdmJocSNgmyhG0Wsu6kZA53oEWI9w4Gcy9lbae62I="; };
      };
      version = "1.63.0";
      supported = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      browserData = {
        chromium = { revision = "1243"; browserVersion = "153.0.8010.12"; };
        chromium-headless-shell = { revision = "1243"; browserVersion = "153.0.8010.12"; };
        firefox = { revision = "1543"; browserVersion = "155.0"; };
        webkit = { revision = "2359"; browserVersion = "26.6"; };
        ffmpeg = { revision = "1011"; };
      };
      fetch = key: let pin = pins.${key}; in pkgs.fetchurl { inherit (pin) url name hash; };
      unpackArchive = name: revision: stripRoot:
        let archive = fetch "${name}@${system}";
        in pkgs.runCommand "playwright-${name}-${revision}-source" {
          nativeBuildInputs = [ pkgs.unzip ];
        } ''
          mkdir unpacked "$out"
          unzip -q ${archive} -d unpacked
          ${if stripRoot then ''
            shopt -s dotglob nullglob
            roots=(unpacked/*)
            test "''${#roots[@]}" -eq 1
            test -d "''${roots[0]}"
            cp -a "''${roots[0]}/." "$out/"
          '' else ''
            cp -a unpacked/. "$out/"
          ''}
        '';
      component = name:
        let
          src = unpackArchive name browserData.${name}.revision (isLinux && builtins.elem name [ "chromium" "firefox" ]);
          base = pkgs.callPackage (nixpkgs + "/pkgs/development/web/playwright/${name}.nix") ({
            inherit system;
            throwSystem = throw "Unsupported Playwright system: ${system}";
            inherit (browserData.${name}) revision;
            fetchzip = _: src;
          } // lib.optionalAttrs (builtins.elem name [ "chromium" "chromium-headless-shell" ]) {
            inherit (browserData.${name}) browserVersion;
          } // lib.optionalAttrs (name == "chromium") {
            fontconfig_file = pkgs.makeFontsConf { fontDirectories = []; };
          });
        in if !isLinux || name == "ffmpeg" then src
        else base.overrideAttrs (old: {
          inherit version;
        } // lib.optionalAttrs (name == "webkit") {
          buildInputs = old.buildInputs ++ [ pkgs.wayland pkgs.libmanette ];
        } // lib.optionalAttrs (name == "chromium" && system == "aarch64-linux") {
          installPhase = lib.replaceStrings [ "chrome-linux" ] [ "chrome-linux-arm64" ] old.installPhase;
          postFixup = lib.replaceStrings [ "chrome-linux" ] [ "chrome-linux-arm64" ] old.postFixup;
        });
      components = lib.mapAttrs (name: _: component name) browserData;
      selectBrowsers = {
        withChromium ? true, withChromiumHeadlessShell ? true,
        withFirefox ? true, withWebkit ? true, withFfmpeg ? true,
      }: pkgs.linkFarm "playwright-browsers-${version}" (map (name: {
        name = "${lib.replaceStrings [ "-" ] [ "_" ] name}-${browserData.${name}.revision}";
        path = components.${name};
      }) (lib.optionals withChromium [ "chromium" ]
        ++ lib.optionals withChromiumHeadlessShell [ "chromium-headless-shell" ]
        ++ lib.optionals withFirefox [ "firefox" ]
        ++ lib.optionals withWebkit [ "webkit" ]
        ++ lib.optionals withFfmpeg [ "ffmpeg" ]) ++ lib.optionals (withWebkit && !isLinux) [{
          name = "webkit_mac14${lib.optionalString (system == "aarch64-darwin") "_arm64"}_special-2251";
          path = unpackArchive "webkit-mac14" "2251" false;
        }]);
    in
    assert builtins.elem system supported;
    pkgs.stdenvNoCC.mkDerivation {
      pname = "playwright-core";
      inherit version;
      src = pkgs.fetchurl {
        url = "https://registry.npmjs.org/playwright-core/-/playwright-core-1.63.0.tgz";
        hash = "sha512-rYCsBF/M5HjUch52bbtVONEFjv6Xu8sm8h72dNlR5bzIE1fvC/bxgspzkjSfU+MweEMmPM8KJebG6nnyxo5mCg==";
      };
      dontBuild = true;
      postPatch = ''
        substituteInPlace lib/coreBundle.js \
          --replace-fail '["libGLESv2.so.2", "libx264.so"]' '[]'
      '';
      installPhase = ''
        runHook preInstall
        mkdir -p "$out"
        cp -a . "$out/"
        runHook postInstall
      '';
      passthru = {
        inherit components selectBrowsers;
        browsersJSON = browserData;
        browsers = selectBrowsers {};
      };
      meta = {
        description = "Playwright browser driver";
        homepage = "https://playwright.dev";
        license = lib.licenses.asl20;
        platforms = supported;
      };
    };
in import nixpkgs (args // {
  overlays = (args.overlays or []) ++ [ (final: _: {
    playwright-driver = mkDriver final;
  }) ];
})
