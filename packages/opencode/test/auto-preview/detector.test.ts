import { describe, expect, test } from "bun:test"
import { symlink } from "fs/promises"
import path from "path"
import { AutoPreviewDetector } from "../../src/auto-preview/detector"
import { tmpdir } from "../fixture/fixture"

async function writePackage(dir: string, pkg: object) {
  await Bun.write(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2))
}

async function writeFile(file: string, contents = "") {
  await Bun.write(file, contents)
}

function requireDetected(result: AutoPreviewDetector.Result) {
  expect(result.status).toBe("detected")
  if (result.status !== "detected") throw new Error("expected detected result")
  return result
}

function requireNeedsConfig(result: AutoPreviewDetector.Result) {
  expect(result.status).toBe("needs_config")
  if (result.status !== "needs_config") throw new Error("expected needs_config result")
  return result
}

describe("auto-preview detector", () => {
  test("detects bun build and preview scripts and Vite default URL", async () => {
    await using tmp = await tmpdir()
    await writePackage(tmp.path, {
      scripts: {
        build: "vite build",
        preview: "vite preview",
      },
      devDependencies: {
        vite: "^7.0.0",
      },
    })
    await writeFile(path.join(tmp.path, "bun.lock"))

    const result = await AutoPreviewDetector.detect({
      workspaceRoot: tmp.path,
      changedFiles: [path.join(tmp.path, "src", "app.tsx")],
    })

    expect(result).toEqual({
      status: "detected",
      projectRoot: tmp.path,
      buildCommand: {
        display: "bun run build",
        command: "bun",
        args: ["run", "build"],
        cwd: tmp.path,
      },
      previewCommand: {
        display: "bun run preview",
        command: "bun",
        args: ["run", "preview"],
        cwd: tmp.path,
      },
      url: "http://localhost:4173",
      framework: "vite",
    })
  })

  test("returns needs_config without build script", async () => {
    await using tmp = await tmpdir()
    await writePackage(tmp.path, {
      scripts: {
        preview: "vite preview",
      },
      devDependencies: {
        vite: "^7.0.0",
      },
    })

    const result = await AutoPreviewDetector.detect({
      workspaceRoot: tmp.path,
      changedFiles: [path.join(tmp.path, "src", "app.tsx")],
    })

    const needsConfig = requireNeedsConfig(result)
    expect(needsConfig.projectRoot).toBe(tmp.path)
    expect(needsConfig.reason).toBe("Missing build script. Configure auto_preview.build.")
    expect(needsConfig.configSnippet).toContain('"auto_preview"')
    expect(needsConfig.configSnippet).toContain('"build"')
    expect(needsConfig.configSnippet).toContain('"preview"')
    expect(needsConfig.configSnippet).toContain('"url"')
  })

  test("allows Next start only for Next projects", async () => {
    await using tmp = await tmpdir()
    await writePackage(tmp.path, {
      scripts: {
        build: "next build",
        start: "next start",
      },
      dependencies: {
        next: "^16.0.0",
      },
    })

    const result = await AutoPreviewDetector.detect({
      workspaceRoot: tmp.path,
      changedFiles: [path.join(tmp.path, "app", "page.tsx")],
    })

    const detected = requireDetected(result)
    expect(detected.previewCommand).toEqual({
      display: "npm run start",
      command: "npm",
      args: ["run", "start"],
      cwd: tmp.path,
    })
    expect(detected.url).toBe("http://localhost:3000")
    expect(detected.framework).toBe("next")
  })

  test("rejects non-Next start script", async () => {
    await using tmp = await tmpdir()
    await writePackage(tmp.path, {
      scripts: {
        build: "vite build",
        start: "vite --host 0.0.0.0",
      },
      devDependencies: {
        vite: "^7.0.0",
      },
    })

    const result = await AutoPreviewDetector.detect({
      workspaceRoot: tmp.path,
      changedFiles: [path.join(tmp.path, "src", "app.tsx")],
    })

    const needsConfig = requireNeedsConfig(result)
    expect(needsConfig.projectRoot).toBe(tmp.path)
    expect(needsConfig.reason).toBe("Missing preview script. Configure auto_preview.preview.")
  })

  test("config root and commands override detection", async () => {
    await using tmp = await tmpdir()
    const app = path.join(tmp.path, "apps", "web")
    await writePackage(tmp.path, {
      scripts: {
        build: "root-build",
        preview: "root-preview",
      },
      devDependencies: {
        vite: "^7.0.0",
      },
    })
    await writePackage(app, {
      scripts: {},
      dependencies: {
        astro: "^5.0.0",
      },
    })

    const result = await AutoPreviewDetector.detect({
      workspaceRoot: tmp.path,
      changedFiles: [path.join(tmp.path, "package.json")],
      config: {
        root: "apps/web",
        build: "bun run custom:build -- --mode test",
        preview: "bunx serve ./dist",
        url: "http://localhost:9999",
      },
    })

    expect(result).toEqual({
      status: "detected",
      projectRoot: app,
      buildCommand: {
        display: "bun run custom:build -- --mode test",
        command: "bun",
        args: ["run", "custom:build", "--", "--mode", "test"],
        cwd: app,
      },
      previewCommand: {
        display: "bunx serve ./dist",
        command: "bunx",
        args: ["serve", "./dist"],
        cwd: app,
      },
      url: "http://localhost:9999",
      framework: "astro",
    })
  })

  test("returns needs_config when config root resolves outside workspace", async () => {
    await using tmp = await tmpdir()
    await writePackage(tmp.path, {
      scripts: {
        build: "vite build",
        preview: "vite preview",
      },
      devDependencies: {
        vite: "^7.0.0",
      },
    })

    const relative = await AutoPreviewDetector.detect({
      workspaceRoot: tmp.path,
      changedFiles: [path.join(tmp.path, "src", "app.tsx")],
      config: {
        root: "../../other",
      },
    })
    const absolute = await AutoPreviewDetector.detect({
      workspaceRoot: tmp.path,
      changedFiles: [path.join(tmp.path, "src", "app.tsx")],
      config: {
        root: path.dirname(tmp.path),
      },
    })

    expect(requireNeedsConfig(relative).reason).toBe("Configured auto_preview.root must stay inside the workspace.")
    expect(requireNeedsConfig(absolute).reason).toBe("Configured auto_preview.root must stay inside the workspace.")
  })

  test("returns needs_config when config root symlink escapes workspace", async () => {
    await using tmp = await tmpdir()
    await using external = await tmpdir()
    await writePackage(external.path, {
      scripts: {
        build: "vite build",
        preview: "vite preview",
      },
      devDependencies: {
        vite: "^7.0.0",
      },
    })
    await Bun.write(path.join(external.path, "bun.lock"), "")
    await symlink(external.path, path.join(tmp.path, "linked-app"), "dir")

    const result = await AutoPreviewDetector.detect({
      workspaceRoot: tmp.path,
      changedFiles: [path.join(tmp.path, "src", "app.tsx")],
      config: {
        root: "linked-app",
      },
    })

    const needsConfig = requireNeedsConfig(result)
    expect(needsConfig.reason).toBe("Configured auto_preview.root must stay inside the workspace.")
  })

  test.each([
    {
      name: "single quote in build command",
      config: {
        build: "bun run build -- --mode 'test env'",
        preview: "bunx serve ./dist",
      },
      reason: "Unsupported shell syntax in auto_preview.build. Configure a simple whitespace-separated command without quotes.",
    },
    {
      name: "double quote in build command",
      config: {
        build: 'bun run build -- --mode "test env"',
        preview: "bunx serve ./dist",
      },
      reason: "Unsupported shell syntax in auto_preview.build. Configure a simple whitespace-separated command without quotes.",
    },
    {
      name: "backtick in build command",
      config: {
        build: "bun run build -- --outdir `pwd`/dist",
        preview: "bunx serve ./dist",
      },
      reason: "Unsupported shell syntax in auto_preview.build. Configure a simple whitespace-separated command without quotes.",
    },
    {
      name: "single quote in preview command",
      config: {
        build: "bun run build",
        preview: "bunx serve './dist path'",
      },
      reason: "Unsupported shell syntax in auto_preview.preview. Configure a simple whitespace-separated command without quotes.",
    },
    {
      name: "double quote in preview command",
      config: {
        build: "bun run build",
        preview: 'bunx serve "./dist path"',
      },
      reason: "Unsupported shell syntax in auto_preview.preview. Configure a simple whitespace-separated command without quotes.",
    },
    {
      name: "backtick in preview command",
      config: {
        build: "bun run build",
        preview: "bunx serve `pwd`/dist",
      },
      reason: "Unsupported shell syntax in auto_preview.preview. Configure a simple whitespace-separated command without quotes.",
    },
  ])("returns needs_config for quoted config commands: $name", async ({ config, reason }) => {
    await using tmp = await tmpdir()
    await writePackage(tmp.path, {
      scripts: {},
      devDependencies: {
        vite: "^7.0.0",
      },
    })

    const result = await AutoPreviewDetector.detect({
      workspaceRoot: tmp.path,
      changedFiles: [path.join(tmp.path, "src", "app.tsx")],
      config,
    })

    const needsConfig = requireNeedsConfig(result)
    expect(needsConfig.projectRoot).toBe(tmp.path)
    expect(needsConfig.reason).toBe(reason)
  })

  test("detects pnpm, yarn, and npm lockfile package managers", async () => {
    await using tmp = await tmpdir()
    const pnpmApp = path.join(tmp.path, "apps", "pnpm-app")
    const yarnApp = path.join(tmp.path, "apps", "yarn-app")
    const npmApp = path.join(tmp.path, "apps", "npm-app")

    await Promise.all([
      writePackage(pnpmApp, {
        scripts: { build: "vite build", preview: "vite preview" },
        devDependencies: { vite: "^7.0.0" },
      }),
      writePackage(yarnApp, {
        scripts: { build: "vite build", preview: "vite preview" },
        devDependencies: { vite: "^7.0.0" },
      }),
      writePackage(npmApp, {
        scripts: { build: "vite build", preview: "vite preview" },
        devDependencies: { vite: "^7.0.0" },
      }),
      writeFile(path.join(pnpmApp, "pnpm-lock.yaml")),
      writeFile(path.join(yarnApp, "yarn.lock")),
      writeFile(path.join(npmApp, "package-lock.json")),
    ])

    const pnpm = await AutoPreviewDetector.detect({
      workspaceRoot: tmp.path,
      changedFiles: [path.join(pnpmApp, "src", "app.tsx")],
    })
    const yarn = await AutoPreviewDetector.detect({
      workspaceRoot: tmp.path,
      changedFiles: [path.join(yarnApp, "src", "app.tsx")],
    })
    const npm = await AutoPreviewDetector.detect({
      workspaceRoot: tmp.path,
      changedFiles: [path.join(npmApp, "src", "app.tsx")],
    })

    const detectedPnpm = requireDetected(pnpm)
    expect(detectedPnpm.buildCommand.display).toBe("pnpm run build")
    expect(detectedPnpm.buildCommand.command).toBe("pnpm")
    expect(detectedPnpm.buildCommand.args).toEqual(["run", "build"])

    const detectedYarn = requireDetected(yarn)
    expect(detectedYarn.buildCommand.display).toBe("yarn build")
    expect(detectedYarn.buildCommand.command).toBe("yarn")
    expect(detectedYarn.buildCommand.args).toEqual(["build"])

    const detectedNpm = requireDetected(npm)
    expect(detectedNpm.buildCommand.display).toBe("npm run build")
    expect(detectedNpm.buildCommand.command).toBe("npm")
    expect(detectedNpm.buildCommand.args).toEqual(["run", "build"])
  })
})
