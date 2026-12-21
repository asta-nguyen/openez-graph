import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Command } from "commander";

import { compareVersions } from "@openez-graph/config";
import { createRegistryRepository, resolveRegistryDbPath } from "@openez-graph/db";

import { describeIndexVersion, indexVersionStatus } from "./index-version";
import { currentInstall, packageManagerInstallCommand, type InstallInfo } from "./install-channel";

// ── openez upgrade ──
// Updates openez through the channel it was installed from (npm, Scoop, or the standalone
// executable from install.sh / install.ps1), then lists project indexes that an older release
// last updated.

export const REPO = "asta-nguyen/openez-graph";
const NPM_PACKAGE = "@openez-graph/cli";
/** Last release published without build provenance attestations (as in install.sh). */
const LAST_UNATTESTED_VERSION = "1.8.0";

const SUPPORTED_TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"];

/** The release asset for this machine: a .tar.gz holding `openez`, or a .zip holding `openez.exe`. */
export function releaseArchiveName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const target = `${platform}-${arch}`;
  if (!SUPPORTED_TARGETS.includes(target)) return null;
  return platform === "win32" ? `openez-${target}.zip` : `openez-${target}.tar.gz`;
}

/**
 * A release version as npm and the GitHub tags spell it: `1.11.0`, `1.11.0-beta.2`, `1.0.0+build.5`.
 * The version goes into a download URL, a `gh attestation` argument and, on Windows, a package
 * manager command run through the shell, so nothing else may get in: not a `/` or `..` that would
 * change the URL, and not `&`, `|` or a quote that cmd.exe would read.
 */
const RELEASE_VERSION =
  /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,64})?(?:\+[0-9A-Za-z.-]{1,64})?$/;

export function isUpgradeVersion(version: string): boolean {
  return RELEASE_VERSION.test(version) && !version.includes("..");
}

/** Parses `sha256sum` output ("<hex>  <file>" per line) into file name → hash. */
export function parseSha256Sums(text: string): Record<string, string> {
  const sums: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line.trim());
    if (match) sums[path.basename(match[2]!)] = match[1]!.toLowerCase();
  }
  return sums;
}

/** The version of the latest GitHub release, from the redirect of /releases/latest. */
async function latestGithubVersion(init: RequestInit = {}): Promise<string> {
  const response = await fetch(`https://github.com/${REPO}/releases/latest`, {
    ...init,
    redirect: "manual",
  });
  const location = response.headers.get("location") ?? response.url;
  const match = /\/releases\/tag\/v([^/?#]+)$/.exec(location ?? "");
  if (!match) throw new Error(`Could not find the latest release of ${REPO}.`);
  return match[1]!;
}

/** The version npm installs as `latest`. */
async function latestNpmVersion(init: RequestInit = {}): Promise<string> {
  const response = await fetch(`https://registry.npmjs.org/${NPM_PACKAGE}/latest`, init);
  if (!response.ok) throw new Error(`npm registry answered ${response.status} for ${NPM_PACKAGE}.`);
  const body = (await response.json()) as { version?: string };
  if (!body.version) throw new Error(`npm registry gave no version for ${NPM_PACKAGE}.`);
  return body.version;
}

/** The latest version for this channel; `init` passes options such as an abort signal to fetch. */
export async function latestVersionFor(
  install: InstallInfo,
  init: RequestInit = {},
): Promise<string> {
  return install.channel === "npm" || install.channel === "npx"
    ? latestNpmVersion(init)
    : latestGithubVersion(init);
}

async function download(url: string, file: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
}

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function run(command: string, args: string[], options: { quiet?: boolean; shell?: boolean } = {}) {
  return spawnSync(command, args, {
    encoding: "utf8",
    stdio: options.quiet ? "pipe" : "inherit",
    // Only for commands whose arguments need no quoting: a shell joins them with spaces.
    shell: options.shell ?? false,
  });
}

/**
 * Checks the archive's GitHub build provenance the way install.sh does: a failed check stops the
 * upgrade; without a signed-in `gh` that supports it, the SHA-256 check stands alone.
 */
function verifyProvenance(archive: string, version: string): string {
  const gh = (args: string[]) => run("gh", args, { quiet: true });
  if (gh(["--version"]).status !== 0) {
    return "GitHub CLI (gh) not found; build provenance not checked (SHA-256 only).";
  }
  if (compareVersions(version, LAST_UNATTESTED_VERSION) <= 0) {
    return `v${version} predates build attestations; checked SHA-256 only.`;
  }
  if (gh(["auth", "status", "--hostname", "github.com"]).status !== 0) {
    return "gh is not signed in to github.com; build provenance not checked (SHA-256 only).";
  }
  const help = gh(["attestation", "verify", "--help"]);
  if (help.status !== 0 || !`${help.stdout}${help.stderr}`.includes("--source-ref")) {
    return "gh is too old to verify build provenance; checked SHA-256 only.";
  }
  const verify = gh([
    "attestation",
    "verify",
    archive,
    "--hostname",
    "github.com",
    "--repo",
    REPO,
    "--signer-workflow",
    `${REPO}/.github/workflows/release.yml`,
    `--source-ref=refs/tags/v${version}`,
  ]);
  if (verify.status !== 0) {
    throw new Error(
      `Build provenance check failed for ${path.basename(archive)}; not installing.\n${verify.stderr ?? ""}`.trim(),
    );
  }
  return "Build provenance verified (gh attestation verify).";
}

/** Swaps `next` in for the running executable at `target`, keeping a way back on failure. */
export function replaceExecutable(next: string, target: string): void {
  const dir = path.dirname(target);
  const staged = path.join(dir, `.${path.basename(target)}.new-${process.pid}`);
  fs.copyFileSync(next, staged);
  fs.chmodSync(staged, 0o755);
  try {
    if (process.platform === "win32") {
      // Windows cannot replace a running .exe, but it can rename it out of the way.
      const old = `${target}.old`;
      fs.rmSync(old, { force: true });
      fs.renameSync(target, old);
      try {
        fs.renameSync(staged, target);
      } catch (error) {
        fs.renameSync(old, target);
        throw error;
      }
    } else {
      fs.renameSync(staged, target);
    }
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

/** Downloads, verifies and installs the standalone executable of `version` over `target`. */
export async function installReleaseBinary(version: string, target: string): Promise<void> {
  if (!isUpgradeVersion(version)) throw new Error(`'${version}' is not a release version.`);
  const archive = releaseArchiveName();
  if (!archive) {
    throw new Error(
      `There is no standalone executable for ${process.platform}-${process.arch}. Install with npm: npm install -g ${NPM_PACKAGE}`,
    );
  }
  try {
    fs.accessSync(path.dirname(target), fs.constants.W_OK);
  } catch {
    throw new Error(
      `Cannot write to ${path.dirname(target)}. Rerun the install script with OPENEZ_INSTALL_DIR=${path.dirname(target)}, or run openez upgrade as the user who owns that folder.`,
    );
  }
  const base =
    process.env.OPENEZ_DOWNLOAD_BASE?.replace(/\/+$/, "") ||
    `https://github.com/${REPO}/releases/download/v${version}`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "openez-upgrade-"));
  try {
    const archivePath = path.join(work, archive);
    console.log(`Downloading ${archive} (v${version})...`);
    await download(`${base}/${archive}`, archivePath);
    await download(`${base}/SHA256SUMS`, path.join(work, "SHA256SUMS"));
    const expected = parseSha256Sums(fs.readFileSync(path.join(work, "SHA256SUMS"), "utf8"))[
      archive
    ];
    if (!expected || expected !== sha256(archivePath)) {
      throw new Error(`SHA-256 mismatch for ${archive}; not installing.`);
    }
    console.log("✓ Checksum verified");
    console.log(verifyProvenance(archivePath, version));

    const extracted = path.join(work, "out");
    fs.mkdirSync(extracted);
    // bsdtar (macOS, Windows 10+) and GNU tar both read .tar.gz; bsdtar also reads .zip.
    const tar = run("tar", ["-xf", archivePath, "-C", extracted], { quiet: true });
    if (tar.status !== 0)
      throw new Error(`Could not extract ${archive}: ${tar.stderr ?? ""}`.trim());
    const exe = path.join(extracted, process.platform === "win32" ? "openez.exe" : "openez");
    if (!fs.existsSync(exe)) throw new Error(`${archive} holds no ${path.basename(exe)}.`);
    fs.chmodSync(exe, 0o755);

    // Refuse an executable that does not run or reports another version.
    const check = spawnSync(exe, ["--version"], { encoding: "utf8" });
    if (check.status !== 0 || !check.stdout.includes(version)) {
      throw new Error(
        `The downloaded openez did not report version ${version} (${(check.stdout || check.stderr || "no output").trim()}); not installing.`,
      );
    }
    replaceExecutable(exe, target);
    console.log(`✓ Installed openez ${version} to ${target}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** Registered projects whose index an older minor or major release last updated. */
export async function staleIndexes(
  version: string,
): Promise<Array<{ rootPath: string; built: string }>> {
  if (!fs.existsSync(resolveRegistryDbPath())) return [];
  const workspaces = await createRegistryRepository().listWorkspaces();
  const stale: Array<{ rootPath: string; built: string }> = [];
  for (const workspace of workspaces) {
    if (!fs.existsSync(workspace.rootPath)) continue;
    const status = indexVersionStatus(workspace.rootPath, version);
    if (status.indexed && status.stale) {
      stale.push({ rootPath: workspace.rootPath, built: describeIndexVersion(status) });
    }
  }
  return stale;
}

function printStaleIndexes(stale: Array<{ rootPath: string; built: string }>, version: string) {
  if (stale.length === 0) return;
  console.log("");
  console.log(`These project indexes were last updated by an older release than ${version}:`);
  for (const entry of stale) console.log(`  ${entry.rootPath} (${entry.built})`);
  console.log(
    "They update changed files the next time an agent opens them or you run 'openez index'. " +
      "Run 'openez reindex <path>' for a full rebuild when the CHANGELOG asks for one.",
  );
}

/** What upgrading through this channel runs, or the instruction to print instead. */
export function upgradePlan(
  install: InstallInfo,
  version: string,
  platform: NodeJS.Platform = process.platform,
): { run?: string[]; instruction?: string; selfReplace?: boolean } {
  switch (install.channel) {
    case "npm": {
      const command = packageManagerInstallCommand(install.packageManager ?? "npm", version);
      // npm cannot replace the executable this process runs from on Windows.
      if (platform === "win32") {
        return {
          instruction: `Close every program that runs openez (agents included), then run: ${command.join(" ")}`,
        };
      }
      return { run: command };
    }
    case "npx":
      return {
        instruction: `npx runs the version you ask for: npx -y ${NPM_PACKAGE}@${version} <command>`,
      };
    case "scoop":
      return { run: ["scoop", "update", "openez"] };
    case "binary":
      return { selfReplace: true };
    case "source":
      return {
        instruction:
          "This is a source checkout: git pull, then pnpm install and pnpm build:cli in the repository.",
      };
  }
}

export function registerUpgradeCommand(program: Command, currentVersion: string): void {
  program
    .command("upgrade")
    .description(
      "Update openez through the channel it was installed from (npm, Scoop or install script)",
    )
    .option("--check", "only report the installed and latest versions")
    .option("--to <version>", "install this version instead of the latest")
    .action(async (options: { check?: boolean; to?: string }) => {
      const install = currentInstall();
      const requested = options.to?.replace(/^v/, "");
      if (requested !== undefined && !isUpgradeVersion(requested)) {
        console.error(`Error: '${options.to}' is not a version such as 1.10.0.`);
        process.exit(1);
      }
      const target = requested ?? (await latestVersionFor(install));
      if (!isUpgradeVersion(target)) {
        console.error(
          `Error: the latest version was reported as '${target}', which is not a release version; not upgrading.`,
        );
        process.exit(1);
      }
      const plan = upgradePlan(install, target);
      const how =
        install.packageManager && install.packageManager !== "npm"
          ? ` via ${install.packageManager}`
          : "";

      console.log(
        `Installed: openez ${currentVersion} (${install.channel}${how}, ${install.location})`,
      );
      console.log(`${(requested ? "Requested:" : "Latest:").padEnd(10)} openez ${target}`);

      const newer = compareVersions(target, currentVersion) > 0;
      if (!requested && !newer) {
        console.log("Already up to date.");
        printStaleIndexes(await staleIndexes(currentVersion), currentVersion);
        return;
      }
      if (options.check) {
        if (plan.run) console.log(`Upgrade runs: ${plan.run.join(" ")}`);
        else if (plan.selfReplace) console.log(`Upgrade replaces ${install.location}.`);
        else if (plan.instruction) console.log(plan.instruction);
        printStaleIndexes(await staleIndexes(target), target);
        return;
      }

      if (plan.instruction) {
        console.log(plan.instruction);
        return;
      }
      if (plan.run) {
        console.log(`Running: ${plan.run.join(" ")}`);
        // Scoop and the package managers are .cmd/.ps1 shims on Windows, which only a shell
        // resolves; their arguments here are fixed words and a version number.
        const result = run(plan.run[0]!, plan.run.slice(1), {
          shell: process.platform === "win32",
        });
        if (result.status !== 0) {
          console.error(
            `Error: '${plan.run.join(" ")}' failed${result.error ? `: ${result.error.message}` : ""}.`,
          );
          process.exit(1);
        }
      } else if (plan.selfReplace) {
        await installReleaseBinary(target, install.location);
      }
      console.log("Restart your agents so they start the new openez.");
      printStaleIndexes(await staleIndexes(target), target);
    });
}
