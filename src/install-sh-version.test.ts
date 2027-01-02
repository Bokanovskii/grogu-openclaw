// Tests install shell script version references stay aligned with package metadata.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../test/helpers/temp-dir.js";

const tempRoots: string[] = [];
const installerPath = path.join(process.cwd(), "scripts", "install.sh");
// The stdin installer cannot re-exec before its invoking shell materializes the heredoc.
const installerBash = process.platform === "darwin" ? "/bin/bash" : "bash";
const installerSource = fs.readFileSync(installerPath, "utf-8");
const versionHelperStart = installerSource.indexOf("load_install_version_helpers() {");
const versionHelperEnd = installerSource.indexOf("\nis_gateway_daemon_loaded() {");

if (versionHelperStart < 0 || versionHelperEnd < 0) {
  throw new Error("install.sh version helper block not found");
}

const versionHelperSource = installerSource.slice(versionHelperStart, versionHelperEnd);

function resolveInstallerVersionCases(params: { stdinCwd: string }): string[] {
  const output = execFileSync(
    installerBash,
    [
      "-c",
      `${versionHelperSource}
fake_openclaw_decorated() { printf '%s\\n' 'OpenClaw 2026.3.10 (abcdef0)'; }
fake_openclaw_raw() { printf '%s\\n' "OpenClaw dev's build"; }
OPENCLAW_BIN=fake_openclaw_decorated resolve_openclaw_version
OPENCLAW_BIN=fake_openclaw_raw resolve_openclaw_version
(
  cd "$1"
  source /dev/stdin <<'OPENCLAW_STDIN_INSTALLER'
${versionHelperSource}
fake_openclaw_stdin() { printf '%s\\n' 'OpenClaw 2026.3.10 (abcdef0)'; }
OPENCLAW_BIN=fake_openclaw_stdin
resolve_openclaw_version
OPENCLAW_STDIN_INSTALLER
)`,
      "openclaw-version-test",
      params.stdinCwd,
    ],
    {
      cwd: process.cwd(),
      encoding: "utf-8",
      env: {
        ...process.env,
        OPENCLAW_INSTALL_SH_NO_RUN: "1",
      },
    },
  );
  return output.trimEnd().split("\n");
}

describe("install.sh version resolution", () => {
  afterEach(() => {
    cleanupTempDirs(tempRoots);
  });

  it.runIf(process.platform !== "win32")(
    "finishes a fresh interactive install without launching the CLI",
    () => {
      const home = makeTempDir(tempRoots, "openclaw-install-fresh-");
      try {
        const output = execFileSync(
          installerBash,
          [
            "-c",
            `source "$1"
  HELP=0
  DRY_RUN=0
  VERIFY_INSTALL=0
  NO_ONBOARD=0
  INSTALL_METHOD=npm
  bootstrap_gum_temp() { :; }
  print_installer_banner() { :; }
  print_gum_status() { :; }
  detect_os_or_die() { OS=darwin; }
  detect_openclaw_checkout() { return 1; }
  show_install_plan() { :; }
  check_existing_openclaw() { return 1; }
  load_nvm_for_node_detection() { :; }
  node_binary_is_supported() { :; }
  check_node() { :; }
  ensure_default_node_active_shell() { :; }
  check_git() { :; }
  fix_npm_permissions() { :; }
  prepare_git_wrapper_backup_for_npm() { :; }
  install_openclaw() { :; }
  commit_openclaw_bin_backup() { :; }
  retire_git_wrapper_after_npm_install() { :; }
  resolve_installed_openclaw_bin() { printf '%s\\n' fake_openclaw; }
  fake_openclaw() { [[ "$*" == "--version" ]]; }
  warn_duplicate_openclaw_global_installs() { :; }
  npm_global_bin_dir() { :; }
  warn_shell_path_missing_dir() { :; }
  has_openclaw_config() { return 1; }
  is_promptable() { :; }
  openclaw_command_for_user() { printf '%s\\n' openclaw; }
  resolve_openclaw_version() { printf '%s\\n' '2026.3.10'; }
  main`,
            "openclaw-fresh-install-test",
            installerPath,
          ],
          {
            encoding: "utf-8",
            env: { ...process.env, HOME: home, OPENCLAW_INSTALL_SH_NO_RUN: "1" },
            timeout: 5_000,
          },
        );
        expect(output).toContain("Run openclaw configure to set up the CLI.");
      } finally {
        cleanupTempDirs(tempRoots);
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "parses CLI versions and keeps stdin helpers isolated from cwd",
    () => {
      const hostileCwd = makeTempDir(tempRoots, "openclaw-install-stdin-");
      const hostileHelper = path.join(
        hostileCwd,
        "docker",
        "install-sh-common",
        "version-parse.sh",
      );
      fs.mkdirSync(path.dirname(hostileHelper), { recursive: true });
      fs.writeFileSync(
        hostileHelper,
        `#!/usr/bin/env bash
extract_openclaw_semver() {
  printf '%s' 'poisoned'
}
`,
        "utf-8",
      );

      expect(
        resolveInstallerVersionCases({
          stdinCwd: hostileCwd,
        }),
      ).toEqual(["2026.3.10", "OpenClaw dev's build", "2026.3.10"]);
    },
  );
});
