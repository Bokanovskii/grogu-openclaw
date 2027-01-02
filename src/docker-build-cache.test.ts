// Tests Docker build cache configuration and dependency cache keys.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const dockerfilePaths = [
  "scripts/docker/sandbox/Dockerfile",
  "scripts/docker/sandbox/Dockerfile.browser",
  "scripts/docker/sandbox/Dockerfile.common",
] as const;
const repoFileCache = new Map<string, Promise<string>>();

async function readRepoFile(path: string): Promise<string> {
  let cached = repoFileCache.get(path);
  if (!cached) {
    cached = readFile(resolve(repoRoot, path), "utf8");
    repoFileCache.set(path, cached);
  }
  return cached;
}

describe("docker build cache layout", () => {
  beforeAll(async () => {
    await Promise.all(dockerfilePaths.map((path) => readRepoFile(path)));
  });

  it("uses apt cache mounts in Dockerfiles that install system packages", async () => {
    for (const path of dockerfilePaths) {
      const dockerfile = await readRepoFile(path);
      expect(dockerfile, `${path} should cache apt package archives`).toContain(
        "target=/var/cache/apt,sharing=locked",
      );
      expect(dockerfile, `${path} should cache apt metadata`).toContain(
        "target=/var/lib/apt,sharing=locked",
      );
    }
  });

  it("does not leave empty shell continuation lines in sandbox-common", async () => {
    const dockerfile = await readRepoFile("scripts/docker/sandbox/Dockerfile.common");
    expect(dockerfile).not.toContain("apt-get install -y --no-install-recommends ${PACKAGES} \\");
    expect(dockerfile).toContain("ARG INSTALL_NODE=1");
    expect(dockerfile).toContain("ARG NODE_MAJOR=24");
    expect(
      dockerfile.match(/curl -fsSL --connect-timeout 10 --max-time 120 -o "\$installer"/gu),
    ).toHaveLength(3);
    expect(dockerfile.match(/installer="\$\(mktemp\)"/gu)).toHaveLength(3);
    expect(dockerfile.match(/bash "\$installer" \|\| exit 1/gu)).toHaveLength(2);
    expect(dockerfile.match(/rm -f "\$installer"/gu)).toHaveLength(3);
    expect(dockerfile).toContain("apt-get install -y --no-install-recommends nodejs");
    expect(dockerfile).toContain('ln -sf "${BUN_INSTALL_DIR}/bin/bun"');
    expect(dockerfile).toMatch(
      /chmod 0644 "\$installer"; \\\n\s+su - linuxbrew -c "NONINTERACTIVE=1 CI=1 \/bin\/bash '\$installer'" \|\| exit 1/u,
    );
    expect(dockerfile).not.toMatch(/curl[^\n]+\|\s*(?:bash|sh)/u);
    expect(dockerfile).toContain("source=package.json,target=/tmp/openclaw-package.json");
    expect(dockerfile).toContain(
      'npm install -g "$pnpm_spec" "--allow-scripts=$pnpm_spec" && pnpm --version;',
    );
  });

  it("does not leave blank lines after shell continuation markers", async () => {
    for (const path of dockerfilePaths) {
      const dockerfile = await readRepoFile(path);
      expect(
        dockerfile,
        `${path} should not have blank lines after a trailing backslash`,
      ).not.toMatch(/\\\n\s*\n/);
    }
  });
});
