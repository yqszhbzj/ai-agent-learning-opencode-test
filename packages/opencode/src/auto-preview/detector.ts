import { readdir, realpath } from "fs/promises"
import path from "path"

export type Config = {
  enabled?: boolean
  root?: string
  build?: string
  preview?: string
  url?: string
}

export type PreviewCommand = {
  display: string
  command: string
  args: string[]
  cwd: string
}

export type Input = {
  workspaceRoot: string
  changedFiles: string[]
  config?: Config
}

export type Result =
  | {
      status: "detected"
      projectRoot: string
      buildCommand: PreviewCommand
      previewCommand: PreviewCommand
      url?: string
      framework: Framework
    }
  | {
      status: "needs_config"
      projectRoot: string
      reason: string
      configSnippet: string
    }

type Framework = "vite" | "astro" | "next" | "unknown"
type PackageManager = "bun" | "pnpm" | "yarn" | "npm"

type PackageJson = {
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

export async function detect(input: Input): Promise<Result> {
  const workspaceRoot = path.resolve(input.workspaceRoot)
  const projectRoot = input.config?.root
    ? path.resolve(path.isAbsolute(input.config.root) ? input.config.root : path.join(workspaceRoot, input.config.root))
    : await inferProjectRoot(workspaceRoot, input.changedFiles)

  if (input.config?.root && !(await isInsideWorkspace(projectRoot, workspaceRoot))) {
    return needsConfig(projectRoot, "Configured auto_preview.root must stay inside the workspace.")
  }

  const pkg = await readPackage(projectRoot)

  if (!pkg) return needsConfig(projectRoot, "Missing package.json. Configure auto_preview.root.")

  const framework = detectFramework(pkg)
  const manager = await detectPackageManager(projectRoot, workspaceRoot)
  const buildCommand = input.config?.build
    ? commandFromString(input.config.build, projectRoot)
    : pkg.scripts?.build
      ? commandFromScript(manager, "build", projectRoot)
      : undefined

  if (!buildCommand) return needsConfig(projectRoot, "Missing build script. Configure auto_preview.build.")
  if (buildCommand === "unsupported_shell_syntax") {
    return needsConfig(
      projectRoot,
      "Unsupported shell syntax in auto_preview.build. Configure a simple whitespace-separated command without quotes.",
    )
  }

  const previewCommand = input.config?.preview
    ? commandFromString(input.config.preview, projectRoot)
    : pkg.scripts?.preview
      ? commandFromScript(manager, "preview", projectRoot)
      : framework === "next" && pkg.scripts?.start
        ? commandFromScript(manager, "start", projectRoot)
        : undefined

  if (!previewCommand) return needsConfig(projectRoot, "Missing preview script. Configure auto_preview.preview.")
  if (previewCommand === "unsupported_shell_syntax") {
    return needsConfig(
      projectRoot,
      "Unsupported shell syntax in auto_preview.preview. Configure a simple whitespace-separated command without quotes.",
    )
  }

  return {
    status: "detected",
    projectRoot,
    buildCommand,
    previewCommand,
    url: input.config?.url ?? defaultUrl(framework),
    framework,
  }
}

async function inferProjectRoot(workspaceRoot: string, changedFiles: string[]) {
  const packageDirs = await findPackageDirs(workspaceRoot, 0)
  const candidates = packageDirs.length > 0 ? packageDirs : [workspaceRoot]
  const counts = new Map(candidates.map((candidate) => [candidate, 0]))

  changedFiles
    .map((file) => path.resolve(workspaceRoot, file))
    .map((file) =>
      candidates
        .filter((candidate) => file === candidate || file.startsWith(candidate + path.sep))
        .sort((a, b) => b.length - a.length)[0],
    )
    .filter((candidate): candidate is string => candidate !== undefined)
    .forEach((candidate) => counts.set(candidate, (counts.get(candidate) ?? 0) + 1))

  return candidates
    .map((candidate) => ({ candidate, count: counts.get(candidate) ?? 0 }))
    .sort((a, b) => b.count - a.count || a.candidate.length - b.candidate.length)[0]!.candidate
}

async function findPackageDirs(dir: string, depth: number): Promise<string[]> {
  if (depth > 4 || ["node_modules", ".git", ".superpowers"].includes(path.basename(dir))) return []

  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const self = entries.some((entry) => entry.isFile() && entry.name === "package.json") ? [dir] : []
  const children = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .filter((entry) => !["node_modules", ".git", ".superpowers"].includes(entry.name))
      .map((entry) => findPackageDirs(path.join(dir, entry.name), depth + 1)),
  )

  return [...self, ...children.flat()]
}

async function readPackage(projectRoot: string): Promise<PackageJson | undefined> {
  const file = Bun.file(path.join(projectRoot, "package.json"))
  if (!(await file.exists())) return undefined
  return file.json() as Promise<PackageJson>
}

function detectFramework(pkg: PackageJson): Framework {
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  if (deps.next) return "next"
  if (deps.astro) return "astro"
  if (deps.vite || deps["@vitejs/plugin-react"] || deps["vite-plugin-solid"]) return "vite"
  return "unknown"
}

async function detectPackageManager(projectRoot: string, workspaceRoot: string): Promise<PackageManager> {
  const current = path.resolve(projectRoot)
  const workspace = path.resolve(workspaceRoot)
  const hasLock = async (dir: string, name: string) => Bun.file(path.join(dir, name)).exists()

  if ((await hasLock(current, "bun.lock")) || (await hasLock(current, "bun.lockb"))) return "bun"
  if (await hasLock(current, "pnpm-lock.yaml")) return "pnpm"
  if (await hasLock(current, "yarn.lock")) return "yarn"
  if (await hasLock(current, "package-lock.json")) return "npm"
  if (current === workspace || current === path.dirname(current)) return "npm"

  return detectPackageManager(path.dirname(current), workspace)
}

function commandFromScript(manager: PackageManager, script: string, cwd: string): PreviewCommand {
  if (manager === "yarn") {
    return {
      display: `yarn ${script}`,
      command: "yarn",
      args: [script],
      cwd,
    }
  }

  return {
    display: `${manager} run ${script}`,
    command: manager,
    args: ["run", script],
    cwd,
  }
}

async function isInsideWorkspace(projectRoot: string, workspaceRoot: string) {
  if (!isContained(projectRoot, workspaceRoot)) return false

  const realWorkspaceRoot = await realpath(workspaceRoot)
  const realProjectRoot = await realpath(projectRoot).catch(() => projectRoot)
  return isContained(realProjectRoot, realWorkspaceRoot)
}

function isContained(projectRoot: string, workspaceRoot: string) {
  const relative = path.relative(workspaceRoot, projectRoot)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function commandFromString(command: string, cwd: string): PreviewCommand | "unsupported_shell_syntax" {
  if (/[`'"]/.test(command)) return "unsupported_shell_syntax"

  const [first, ...rest] = command.trim().split(/\s+/)
  return {
    display: command,
    command: first ?? command,
    args: rest,
    cwd,
  }
}

function defaultUrl(framework: Framework) {
  if (framework === "vite") return "http://localhost:4173"
  if (framework === "astro") return "http://localhost:4321"
  if (framework === "next") return "http://localhost:3000"
  return undefined
}

function needsConfig(projectRoot: string, reason: string): Result {
  return {
    status: "needs_config",
    projectRoot,
    reason,
    configSnippet: JSON.stringify(
      {
        auto_preview: {
          root: path.relative(process.cwd(), projectRoot) || ".",
          build: "<build command>",
          preview: "<preview command>",
          url: "http://localhost:<port>",
        },
      },
      null,
      2,
    ),
  }
}

export * as AutoPreviewDetector from "./detector"
