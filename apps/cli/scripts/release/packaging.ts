// Release packaging for the standalone openez executables: the Scoop manifest and the npm
// platform packages, generated from one release's executables and archives. The release workflow
// (.github/workflows/release.yml) runs it; nothing here uploads or publishes.
//   bun apps/cli/scripts/release/packaging.ts scoop <version> <SHA256SUMS>     > openez.json
//   bun apps/cli/scripts/release/packaging.ts npm <version> <binDir> <outDir>
// <binDir> holds the executables as the build writes them (openez-<target>[.exe]). `npm` writes
// one package per platform into <outDir> and sets the version and optionalDependencies of
// apps/cli/package.json, the existing @openez-graph/cli package.
import fs from "node:fs";
import path from "node:path";

export const REPO = "asta-nguyen/openez-graph";

export const TARGETS = [
  { target: "darwin-arm64", os: "darwin", cpu: "arm64" },
  { target: "darwin-x64", os: "darwin", cpu: "x64" },
  { target: "linux-arm64", os: "linux", cpu: "arm64" },
  { target: "linux-x64", os: "linux", cpu: "x64" },
  { target: "win32-x64", os: "win32", cpu: "x64" },
] as const;
export type Target = (typeof TARGETS)[number]["target"];

/** Release asset for a target: a .tar.gz holding `openez`, or a .zip holding `openez.exe`. */
export function archiveName(target: Target): string {
  return target.startsWith("win32") ? `openez-${target}.zip` : `openez-${target}.tar.gz`;
}

export function executableName(target: Target): string {
  return target.startsWith("win32") ? "openez.exe" : "openez";
}

function releaseUrl(version: string, file: string): string {
  return `https://github.com/${REPO}/releases/download/v${version}/${file}`;
}

/** Parses `sha256sum` output: "<hex>  <file>" per line. */
export function parseSums(text: string): Record<string, string> {
  const sums: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (match) sums[path.basename(match[2]!)] = match[1]!;
  }
  return sums;
}

function sumFor(sums: Record<string, string>, target: Target): string {
  const sum = sums[archiveName(target)];
  if (!sum) throw new Error(`No SHA-256 for ${archiveName(target)}`);
  return sum;
}

function checkVersion(version: string): void {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) {
    throw new Error(`Version '${version}' is not semver (no leading v)`);
  }
}

/** Scoop manifest, installable with `scoop install <url of openez.json>` or from a bucket. */
export function scoopManifest(version: string, sums: Record<string, string>): string {
  checkVersion(version);
  const manifest = {
    version,
    description: "Local-first code intelligence MCP server for coding agents",
    homepage: `https://github.com/${REPO}`,
    license: "MIT",
    architecture: {
      "64bit": {
        url: releaseUrl(version, archiveName("win32-x64")),
        hash: sumFor(sums, "win32-x64"),
      },
    },
    bin: "openez.exe",
    checkver: { github: `https://github.com/${REPO}` },
    autoupdate: {
      architecture: {
        "64bit": { url: releaseUrl("$version", archiveName("win32-x64")) },
      },
    },
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export const NPM_SCOPE = "@openez-graph";
export const npmPlatformPackage = (target: Target) => `${NPM_SCOPE}/cli-${target}`;

/**
 * Writes one npm package per platform into <outDir>, each holding that platform's executable and
 * installed only on a matching os/cpu (the esbuild and Biome pattern). Returns their directories.
 */
/** README for a platform package, shown on its npm page. */
export function platformReadme(target: Target): string {
  return [
    `# ${npmPlatformPackage(target)}`,
    "",
    `The \`openez\` executable for ${target}. Do not install this package directly: install`,
    "[@openez-graph/cli](https://www.npmjs.com/package/@openez-graph/cli), which picks the package",
    "for your platform.",
    "",
    "```bash",
    "npm install -g @openez-graph/cli",
    "```",
    "",
    `Documentation: https://github.com/${REPO}`,
    "",
  ].join("\n");
}

export function writePlatformPackages(version: string, binDir: string, outDir: string): string[] {
  checkVersion(version);
  return TARGETS.map(({ target, os, cpu }) => {
    const exe = executableName(target);
    const source = path.join(binDir, `openez-${target}${target.startsWith("win32") ? ".exe" : ""}`);
    if (!fs.existsSync(source)) throw new Error(`Missing executable ${source}`);
    const dir = path.join(outDir, `cli-${target}`);
    fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    fs.copyFileSync(source, path.join(dir, "bin", exe));
    fs.chmodSync(path.join(dir, "bin", exe), 0o755);
    const pkg = {
      name: npmPlatformPackage(target),
      version,
      description: `The openez executable for ${target}, used by @openez-graph/cli.`,
      license: "MIT",
      author: "Asta Nguyen",
      homepage: `https://github.com/${REPO}`,
      repository: { type: "git", url: `git+https://github.com/${REPO}.git` },
      os: [os],
      cpu: [cpu],
      files: ["bin", "README.md"],
      preferUnplugged: true,
    };
    fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
    fs.writeFileSync(path.join(dir, "README.md"), platformReadme(target));
    return dir;
  });
}

/**
 * Prepares the @openez-graph/cli package.json for publishing: the release version and every
 * platform package as an optional dependency of the same version. Kept out of the repository's
 * package.json because the platform packages do not exist in the workspace.
 */
export function withPlatformDependencies(
  cliPackage: Record<string, unknown>,
  version: string,
): Record<string, unknown> {
  checkVersion(version);
  return {
    ...cliPackage,
    version,
    optionalDependencies: {
      ...(cliPackage.optionalDependencies as Record<string, string> | undefined),
      ...Object.fromEntries(TARGETS.map(({ target }) => [npmPlatformPackage(target), version])),
    },
  };
}

if (import.meta.main) {
  const [command, version, a, b] = process.argv.slice(2);
  if (command === "scoop" && version && a) {
    process.stdout.write(scoopManifest(version, parseSums(fs.readFileSync(a, "utf8"))));
  } else if (command === "npm" && version && a && b) {
    for (const dir of writePlatformPackages(version, a, b)) console.log(dir);
    const cliJson = path.join(import.meta.dir, "../../package.json");
    const cliPackage = JSON.parse(fs.readFileSync(cliJson, "utf8"));
    fs.writeFileSync(
      cliJson,
      `${JSON.stringify(withPlatformDependencies(cliPackage, version), null, 2)}\n`,
    );
    console.log(path.dirname(cliJson));
  } else {
    console.error(
      "usage: packaging.ts scoop <version> <SHA256SUMS> | npm <version> <binDir> <outDir>",
    );
    process.exit(2);
  }
}
