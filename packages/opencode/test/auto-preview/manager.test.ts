import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { afterEach, describe, expect, mock, spyOn } from "bun:test"
import { mkdir } from "fs/promises"
import path from "path"
import { Config } from "../../src/config/config"
import { Session } from "../../src/session/session"
import { AutoPreviewDetector } from "../../src/auto-preview/detector"
import { AutoPreview } from "../../src/auto-preview/manager"
import { AutoPreviewProcess } from "../../src/auto-preview/process"
import { testEffect } from "../lib/effect"
import { tmpdirScoped } from "../fixture/fixture"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Deferred, Effect, Fiber, Layer } from "effect"

const it = testEffect(CrossSpawnSpawner.defaultLayer)
const sessionID = "ses_auto_preview" as SessionV1.SessionInfo["id"]
const messageID = SessionV1.MessageID.ascending("msg_auto_preview")

function writeProject(dir: string, input?: { previewScript?: string; dependencies?: Record<string, string> }) {
  return Effect.promise(() =>
    Promise.all([
      mkdir(dir, { recursive: true }),
      Bun.write(
        path.join(dir, "package.json"),
        JSON.stringify(
          {
            scripts: {
              build: "vite build",
              preview: input?.previewScript ?? "vite preview",
            },
            devDependencies: input?.dependencies ?? {
              vite: "^7.0.0",
            },
          },
          null,
          2,
        ),
      ),
      Bun.write(path.join(dir, "bun.lock"), ""),
    ]),
  ).pipe(Effect.asVoid)
}

function makeConfigLayer(
  auto_preview: ConfigV1.Info["auto_preview"] | Effect.Effect<ConfigV1.Info["auto_preview"]> = {},
) {
  return Layer.mock(Config.Service)({
    get: () =>
      (Effect.isEffect(auto_preview) ? auto_preview : Effect.succeed(auto_preview)).pipe(
        Effect.map((auto_preview) => ({ auto_preview }) as ConfigV1.Info),
      ),
  })
}

function makeSessionLayer(parts: SessionV1.Part[] = []) {
  const updates: SessionV1.Part[] = []
  const current = new Map(parts.map((part) => [part.id, part]))
  const layer = Layer.mock(Session.Service)({
    updatePart: (part) =>
      Effect.sync(() => {
        const copy = structuredClone(part) as SessionV1.Part
        updates.push(copy)
        current.set(copy.id, copy)
        return part
      }),
    getPart: (input) => Effect.sync(() => current.get(input.partID)),
  })

  return { layer, updates, current }
}

function makeProcessLayer(input?: {
  build?: Effect.Effect<AutoPreviewProcess.BuildResult>
  previewUrl?: string | null
  previewLogs?: string
  start?: Effect.Effect<AutoPreviewProcess.PreviewHandle, Error>
}) {
  const calls: string[] = []
  const stops: string[] = []
  const startedCommands: string[] = []
  const layer = Layer.succeed(
    AutoPreviewProcess.Service,
    AutoPreviewProcess.Service.of({
      build: () =>
        Effect.gen(function* () {
          calls.push("build")
          if (input?.build) return yield* input.build
          return { status: "success", stdout: "built", stderr: "", durationMs: 1 }
        }),
      start: (command) =>
        Effect.gen(function* () {
          calls.push("start")
          startedCommands.push(command.display)
          if (input?.start) return yield* input.start
          return {
            url: input?.previewUrl === null ? undefined : (input?.previewUrl ?? "http://localhost:5173"),
            logs: () => input?.previewLogs ?? "ready",
            stop: () =>
              Effect.sync(() => {
                stops.push(command.display)
              }),
          }
        }),
    }),
  )
  return { layer, calls, stops, startedCommands }
}

function managerLayer(input: {
  sessionLayer: Layer.Layer<Session.Service>
  processLayer: Layer.Layer<AutoPreviewProcess.Service>
  configLayer?: Layer.Layer<Config.Service>
}) {
  return AutoPreview.layer.pipe(
    Layer.provide(input.sessionLayer),
    Layer.provide(input.processLayer),
    Layer.provide(input.configLayer ?? makeConfigLayer()),
  )
}

function withManager<A, E, R>(
  input: {
    sessionLayer: Layer.Layer<Session.Service>
    processLayer: Layer.Layer<AutoPreviewProcess.Service>
    configLayer?: Layer.Layer<Config.Service>
  },
  effect: Effect.Effect<A, E, R | AutoPreview.Service>,
) {
  return effect.pipe(Effect.provide(managerLayer(input)))
}

describe("auto-preview manager", () => {
  afterEach(() => {
    mock.restore()
  })

  it.instance("detects, builds, starts, and marks preview ready", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir)
      const session = makeSessionLayer()
      const process = makeProcessLayer({ previewUrl: "http://localhost:4173", previewLogs: "vite ready" })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({
            sessionID,
            messageID,
            workspaceRoot: dir,
            changedFiles: [path.join(dir, "src", "app.tsx")],
          })
        }),
      )

      expect(session.updates.map((part) => part.type === "preview" && part.status)).toEqual([
        "detecting",
        "building",
        "starting",
        "ready",
      ])
      const ready = session.updates.at(-1)
      expect(ready).toMatchObject({
        type: "preview",
        status: "ready",
        projectRoot: dir,
        buildCommand: "bun run build",
        previewCommand: "bun run preview",
        url: "http://localhost:4173",
        logs: { build: "built", preview: "vite ready" },
      })
      expect(process.calls).toEqual(["build", "start"])
    }),
  )

  it.instance("does not create a preview part when auto preview is disabled", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir)
      const session = makeSessionLayer()
      const process = makeProcessLayer()

      yield* withManager(
        {
          sessionLayer: session.layer,
          processLayer: process.layer,
          configLayer: makeConfigLayer({ enabled: false }),
        },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/app.tsx"] })
        }),
      )

      expect(session.updates).toEqual([])
      expect(process.calls).toEqual([])
    }),
  )

  it.instance("marks needs_config without process calls", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const session = makeSessionLayer()
      const process = makeProcessLayer()

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({
            sessionID,
            messageID,
            workspaceRoot: dir,
            changedFiles: [path.join(dir, "src", "app.tsx")],
          })
        }),
      )

      expect(session.updates.map((part) => part.type === "preview" && part.status)).toEqual(["detecting", "needs_config"])
      const part = session.updates.at(-1)
      expect(part).toMatchObject({ type: "preview", status: "needs_config", projectRoot: dir })
      if (part?.type !== "preview") throw new Error("expected preview part")
      expect(part.error?.message).toBe("Missing package.json. Configure auto_preview.root.")
      expect(part.configSnippet).toContain("auto_preview")
      expect(part.time.completed).toBeNumber()
      expect(process.calls).toEqual([])
    }),
  )

  it.instance("allows workspace retry after nested project needs_config is fixed", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "packages", "app")
      yield* Effect.promise(() => mkdir(project, { recursive: true }))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(project, "package.json"),
          JSON.stringify(
            {
              scripts: {},
              devDependencies: { vite: "^7.0.0" },
            },
            null,
            2,
          ),
        ),
      )
      yield* Effect.promise(() => Bun.write(path.join(project, "bun.lock"), ""))
      const session = makeSessionLayer()
      const process = makeProcessLayer({ previewUrl: "http://localhost:4173" })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({
            sessionID,
            messageID,
            workspaceRoot: workspace,
            changedFiles: ["packages/app/src/one.tsx"],
          })
          yield* writeProject(project)
          yield* manager.start({
            sessionID,
            messageID,
            workspaceRoot: workspace,
            changedFiles: ["packages/app/src/two.tsx"],
          })
        }),
      )

      expect(session.updates.map((part) => part.type === "preview" && part.status)).toEqual([
        "detecting",
        "needs_config",
        "detecting",
        "building",
        "starting",
        "ready",
      ])
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", status: "ready", projectRoot: project })
      expect(process.calls).toEqual(["build", "start"])
    }),
  )

  it.instance("marks build_failed when build command fails", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir)
      const session = makeSessionLayer()
      const process = makeProcessLayer({
        build: Effect.succeed({
          status: "failed",
          stdout: "partial",
          stderr: "compile failed",
          exitCode: 2,
          durationMs: 1,
          message: "Build command failed with exit code 2.",
        }),
      })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/app.tsx"] })
        }),
      )

      expect(session.updates.map((part) => part.type === "preview" && part.status)).toEqual([
        "detecting",
        "building",
        "build_failed",
      ])
      const failed = session.updates.at(-1)
      expect(failed).toMatchObject({
        type: "preview",
        status: "build_failed",
        logs: { build: "partial\ncompile failed" },
        error: { message: "Build command failed with exit code 2.", exitCode: 2 },
      })
      expect(process.calls).toEqual(["build"])
    }),
  )

  it.instance("marks preview_failed when preview start fails", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir)
      const session = makeSessionLayer()
      const process = makeProcessLayer({ start: Effect.fail(new Error("port unavailable")) })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/app.tsx"] })
        }),
      )

      expect(session.updates.map((part) => part.type === "preview" && part.status)).toEqual([
        "detecting",
        "building",
        "starting",
        "preview_failed",
      ])
      expect(session.updates.at(-1)).toMatchObject({
        type: "preview",
        status: "preview_failed",
        logs: { build: "built" },
        error: { message: "port unavailable" },
      })
    }),
  )

  it.instance("marks preview_failed when no preview URL is available", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir, { dependencies: {} })
      const session = makeSessionLayer()
      const process = makeProcessLayer({ previewUrl: null, previewLogs: "listening without URL" })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/app.tsx"] })
        }),
      )

      expect(session.updates.map((part) => part.type === "preview" && part.status)).toEqual([
        "detecting",
        "building",
        "starting",
        "preview_failed",
      ])
      expect(session.updates.at(-1)).toMatchObject({
        type: "preview",
        status: "preview_failed",
        logs: { build: "built", preview: "listening without URL" },
        error: { message: "Preview started but no URL was detected. Configure auto_preview.url." },
      })
      expect(process.calls).toEqual(["build", "start"])
      expect(process.stops).toEqual(["bun run preview"])
    }),
    35_000,
  )

  it.instance("waits for preview handle URL discovered after start", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir, { dependencies: {} })
      const session = makeSessionLayer()
      const firstUrlCheck = yield* Deferred.make<void>()
      let url: string | undefined
      const process = makeProcessLayer({
        start: Effect.succeed({
          get url() {
            Effect.runFork(Deferred.succeed(firstUrlCheck, undefined))
            return url
          },
          logs: () => "url discovered",
          stop: () => Effect.void,
        }),
      })

      yield* withManager(
        {
          sessionLayer: session.layer,
          processLayer: process.layer,
          configLayer: makeConfigLayer({ url: undefined }),
        },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const run = yield* manager
            .start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/app.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(firstUrlCheck)
          url = "http://localhost:5173"
          yield* Fiber.await(run)
        }),
      )

      expect(session.updates.map((part) => part.type === "preview" && part.status)).toEqual([
        "detecting",
        "building",
        "starting",
        "ready",
      ])
      expect(session.updates.at(-1)).toMatchObject({
        type: "preview",
        status: "ready",
        url: "http://localhost:5173",
        logs: { build: "built", preview: "url discovered" },
      })
      expect(process.calls).toEqual(["build", "start"])
    }),
  )

  it.instance("polls for preview handle URL beyond the old ten attempts", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir, { dependencies: {} })
      const session = makeSessionLayer()
      let urlChecks = 0
      const process = makeProcessLayer({
        start: Effect.succeed({
          get url() {
            urlChecks++
            return urlChecks > 10 ? "http://localhost:5173" : undefined
          },
          logs: () => "url discovered after startup",
          stop: () => Effect.void,
        }),
      })

      yield* withManager(
        {
          sessionLayer: session.layer,
          processLayer: process.layer,
          configLayer: makeConfigLayer({ url: undefined }),
        },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/app.tsx"] })
        }),
      )

      expect(urlChecks).toBeGreaterThan(10)
      expect(session.updates.map((part) => part.type === "preview" && part.status)).toEqual([
        "detecting",
        "building",
        "starting",
        "ready",
      ])
      expect(session.updates.at(-1)).toMatchObject({
        type: "preview",
        status: "ready",
        url: "http://localhost:5173",
        logs: { build: "built", preview: "url discovered after startup" },
      })
      expect(process.calls).toEqual(["build", "start"])
    }),
  )

  it.instance("nested project ready terminal state does not block later workspace run", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "packages", "app")
      yield* writeProject(project)
      const session = makeSessionLayer()
      const process = makeProcessLayer({ previewUrl: "http://localhost:4173" })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({
            sessionID,
            messageID,
            workspaceRoot: workspace,
            changedFiles: ["packages/app/src/ready-one.tsx"],
          })
          yield* manager.start({
            sessionID,
            messageID,
            workspaceRoot: workspace,
            changedFiles: ["packages/app/src/ready-two.tsx"],
          })
        }),
      )

      expect(session.updates.map((part) => part.type === "preview" && part.status)).toEqual([
        "detecting",
        "building",
        "starting",
        "ready",
        "detecting",
        "building",
        "starting",
        "ready",
      ])
      expect(process.calls).toEqual(["build", "start", "build"])
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", status: "ready", projectRoot: project })
    }),
  )

  it.instance("nested project build_failed terminal state does not block later workspace run", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "packages", "app")
      yield* writeProject(project)
      const session = makeSessionLayer()
      let buildCount = 0
      const process = makeProcessLayer({
        build: Effect.sync(() => {
          buildCount++
          if (buildCount === 1) {
            return {
              status: "failed",
              stdout: "old stdout",
              stderr: "old stderr",
              exitCode: 1,
              durationMs: 1,
              message: "old build failed",
            } as const
          }
          return { status: "success", stdout: "built", stderr: "", durationMs: 1 } as const
        }),
      })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({
            sessionID,
            messageID,
            workspaceRoot: workspace,
            changedFiles: ["packages/app/src/build-one.tsx"],
          })
          yield* manager.start({
            sessionID,
            messageID,
            workspaceRoot: workspace,
            changedFiles: ["packages/app/src/build-two.tsx"],
          })
        }),
      )

      expect(session.updates.map((part) => part.type === "preview" && part.status)).toEqual([
        "detecting",
        "building",
        "build_failed",
        "detecting",
        "building",
        "starting",
        "ready",
      ])
      expect(process.calls).toEqual(["build", "build", "start"])
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", status: "ready", projectRoot: project })
    }),
  )

  it.instance("nested project preview_failed terminal state does not block later workspace run", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "packages", "app")
      yield* writeProject(project, { dependencies: {} })
      const session = makeSessionLayer()
      let startCount = 0
      const process = makeProcessLayer({
        start: Effect.sync(() => {
          startCount++
          if (startCount === 1) throw new Error("port unavailable")
          return {
            url: "http://localhost:5173",
            logs: () => "ready",
            stop: () => Effect.void,
          }
        }),
      })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({
            sessionID,
            messageID,
            workspaceRoot: workspace,
            changedFiles: ["packages/app/src/preview-one.tsx"],
          })
          yield* manager.start({
            sessionID,
            messageID,
            workspaceRoot: workspace,
            changedFiles: ["packages/app/src/preview-two.tsx"],
          })
        }),
      )

      expect(session.updates.map((part) => part.type === "preview" && part.status)).toEqual([
        "detecting",
        "building",
        "starting",
        "preview_failed",
        "detecting",
        "building",
        "starting",
        "ready",
      ])
      expect(process.calls).toEqual(["build", "start", "build", "start"])
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", status: "ready", projectRoot: project })
    }),
  )

  it.instance("newer parent workspace run still detecting prevents older project-root rebuild from publishing terminal status", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "app")
      yield* writeProject(project)
      const partID = SessionV1.PartID.ascending("prt_existing_preview")
      const existing: SessionV1.PreviewPart = {
        id: partID,
        sessionID,
        messageID,
        type: "preview",
        runID: "previous",
        status: "ready",
        action: "auto",
        projectRoot: project,
        buildCommand: "bun run build",
        previewCommand: "bun run preview",
        url: "http://localhost:4173",
        time: { created: Date.now(), updated: Date.now(), completed: Date.now() },
      }
      const session = makeSessionLayer([existing])
      const secondDetectStarted = yield* Deferred.make<void>()
      const releaseSecondDetect = yield* Deferred.make<void>()
      const firstBuildStarted = yield* Deferred.make<void>()
      const releaseFirstBuild = yield* Deferred.make<void>()
      const originalDetect = AutoPreviewDetector.detect
      let detectCount = 0
      let buildCount = 0
      spyOn(AutoPreviewDetector, "detect").mockImplementation(async (input) => {
        detectCount++
        if (detectCount === 2) {
          Effect.runFork(Deferred.succeed(secondDetectStarted, undefined))
          await Effect.runPromise(Deferred.await(releaseSecondDetect))
        }
        return originalDetect(input)
      })
      const process = makeProcessLayer({
        build: Effect.gen(function* () {
          buildCount++
          if (buildCount === 1) {
            yield* Deferred.succeed(firstBuildStarted, undefined)
            yield* Deferred.await(releaseFirstBuild)
            return {
              status: "failed",
              stdout: "old stdout",
              stderr: "old stderr",
              exitCode: 1,
              durationMs: 1,
              message: "old build failed",
            } as const
          }
          return { status: "success", stdout: "new built", stderr: "", durationMs: 1 } as const
        }),
      })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const older = yield* manager
            .rebuild({ sessionID, messageID, partID })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(firstBuildStarted)
          const newer = yield* manager
            .start({ sessionID, messageID, workspaceRoot: workspace, changedFiles: ["app/src/new.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(secondDetectStarted)
          yield* Deferred.succeed(releaseFirstBuild, undefined)
          yield* Fiber.await(older)
          yield* Deferred.succeed(releaseSecondDetect, undefined)
          yield* Fiber.await(newer)
        }),
      )

      const statuses = session.updates.map((part) => part.type === "preview" && part.status)
      expect(statuses).not.toContain("build_failed")
      expect(statuses).toContain("ready")
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", action: "auto", status: "ready", projectRoot: project })
    }),
  )

  it.instance("newer workspace run supersedes older project-root rebuild run after detection", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "packages", "app")
      yield* writeProject(project)
      const partID = SessionV1.PartID.ascending("prt_existing_preview")
      const existing: SessionV1.PreviewPart = {
        id: partID,
        sessionID,
        messageID,
        type: "preview",
        runID: "previous",
        status: "ready",
        action: "auto",
        projectRoot: project,
        buildCommand: "bun run build",
        previewCommand: "bun run preview",
        url: "http://localhost:4173",
        time: { created: Date.now(), updated: Date.now(), completed: Date.now() },
      }
      const session = makeSessionLayer([existing])
      const olderDetectStarted = yield* Deferred.make<void>()
      const releaseOlderDetect = yield* Deferred.make<void>()
      const originalDetect = AutoPreviewDetector.detect
      let detectCount = 0
      spyOn(AutoPreviewDetector, "detect").mockImplementation(async (input) => {
        detectCount++
        if (detectCount === 1) {
          Effect.runFork(Deferred.succeed(olderDetectStarted, undefined))
          await Effect.runPromise(Deferred.await(releaseOlderDetect))
        }
        return originalDetect(input)
      })
      const process = makeProcessLayer()

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const older = yield* manager
            .rebuild({ sessionID, messageID, partID })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(olderDetectStarted)
          yield* manager.start({
            sessionID,
            messageID,
            workspaceRoot: workspace,
            changedFiles: ["packages/app/src/newer.tsx"],
          })
          yield* Deferred.succeed(releaseOlderDetect, undefined)
          yield* Fiber.await(older)
        }),
      )

      expect(process.calls).toEqual(["build", "start"])
      expect(session.updates.some((part) => part.type === "preview" && part.action === "rebuild" && part.status === "superseded")).toBe(
        true,
      )
      expect(session.updates).toContainEqual(
        expect.objectContaining({ type: "preview", action: "auto", status: "ready", projectRoot: project }),
      )
    }),
  )

  it.instance("reuses cached server for repeated starts with the same preview command", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir)
      const session = makeSessionLayer()
      const process = makeProcessLayer({ previewUrl: "http://localhost:4173" })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/one.tsx"] })
          yield* manager.start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/two.tsx"] })
        }),
      )

      expect(process.calls).toEqual(["build", "start", "build"])
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", status: "ready", url: "http://localhost:4173" })
      expect(process.stops).toEqual(["bun run preview"])
    }),
  )

  it.instance("newer parent workspace run supersedes older project-root run left in building", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "app")
      yield* writeProject(project)
      const session = makeSessionLayer()
      const buildStarted = yield* Deferred.make<void>()
      const releaseBuild = yield* Deferred.make<void>()
      const newerDetectStarted = yield* Deferred.make<void>()
      const releaseNewerDetect = yield* Deferred.make<void>()
      const originalDetect = AutoPreviewDetector.detect
      spyOn(AutoPreviewDetector, "detect").mockImplementation(async (input) => {
        if (input.workspaceRoot === workspace) {
          Effect.runFork(Deferred.succeed(newerDetectStarted, undefined))
          await Effect.runPromise(Deferred.await(releaseNewerDetect))
        }
        return originalDetect(input)
      })
      const process = makeProcessLayer({
        build: Effect.gen(function* () {
          yield* Deferred.succeed(buildStarted, undefined)
          yield* Deferred.await(releaseBuild)
          return { status: "success", stdout: "old built", stderr: "", durationMs: 1 } as const
        }),
      })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const older = yield* manager
            .start({ sessionID, messageID, workspaceRoot: project, changedFiles: ["src/old.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(buildStarted)
          const olderPartID = session.updates.find(
            (part) => part.type === "preview" && part.action === "auto" && part.projectRoot === project,
          )?.id
          if (!olderPartID) throw new Error("expected older preview part")
          const newer = yield* manager
            .start({ sessionID, messageID, workspaceRoot: workspace, changedFiles: ["app/src/new.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(newerDetectStarted)
          yield* Deferred.succeed(releaseBuild, undefined)
          yield* Fiber.await(older)
          expect(session.current.get(olderPartID)).toMatchObject({ type: "preview", status: "superseded" })
          yield* Deferred.succeed(releaseNewerDetect, undefined)
          yield* Fiber.await(newer)
        }),
      )

      const statuses = session.updates.map((part) => part.type === "preview" && part.status)
      expect(statuses).toContain("superseded")
      expect(statuses).not.toContain("build_failed")
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", status: "ready", projectRoot: project })
    }),
  )

  it.instance("newer parent workspace run supersedes older project-root run left in starting", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "app")
      yield* writeProject(project)
      const session = makeSessionLayer()
      const startEntered = yield* Deferred.make<void>()
      const releaseStart = yield* Deferred.make<void>()
      const newerDetectStarted = yield* Deferred.make<void>()
      const releaseNewerDetect = yield* Deferred.make<void>()
      const originalDetect = AutoPreviewDetector.detect
      spyOn(AutoPreviewDetector, "detect").mockImplementation(async (input) => {
        if (input.workspaceRoot === workspace) {
          Effect.runFork(Deferred.succeed(newerDetectStarted, undefined))
          await Effect.runPromise(Deferred.await(releaseNewerDetect))
        }
        return originalDetect(input)
      })
      const process = makeProcessLayer({
        start: Effect.gen(function* () {
          yield* Deferred.succeed(startEntered, undefined)
          yield* Deferred.await(releaseStart)
          return {
            url: "http://localhost:4173",
            logs: () => "old ready",
            stop: () => Effect.void,
          }
        }),
      })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const older = yield* manager
            .start({ sessionID, messageID, workspaceRoot: project, changedFiles: ["src/old.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(startEntered)
          const olderPartID = session.updates.find(
            (part) => part.type === "preview" && part.action === "auto" && part.projectRoot === project,
          )?.id
          if (!olderPartID) throw new Error("expected older preview part")
          const newer = yield* manager
            .start({ sessionID, messageID, workspaceRoot: workspace, changedFiles: ["app/src/new.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(newerDetectStarted)
          yield* Deferred.succeed(releaseStart, undefined)
          yield* Fiber.await(older)
          expect(session.current.get(olderPartID)).toMatchObject({ type: "preview", status: "superseded" })
          yield* Deferred.succeed(releaseNewerDetect, undefined)
          yield* Fiber.await(newer)
        }),
      )

      const statuses = session.updates.map((part) => part.type === "preview" && part.status)
      expect(statuses).toContain("superseded")
      expect(statuses.filter((status) => status === "ready")).toHaveLength(1)
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", status: "ready", projectRoot: project })
    }),
  )

  it.instance("stale detection error from older project-root run does not publish preview_failed", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "app")
      yield* writeProject(project)
      const session = makeSessionLayer()
      const olderDetectStarted = yield* Deferred.make<void>()
      const releaseOlderDetect = yield* Deferred.make<void>()
      const newerDetectStarted = yield* Deferred.make<void>()
      const releaseNewerDetect = yield* Deferred.make<void>()
      spyOn(AutoPreviewDetector, "detect").mockImplementation(async (input) => {
        if (input.workspaceRoot === project) {
          Effect.runFork(Deferred.succeed(olderDetectStarted, undefined))
          await Effect.runPromise(Deferred.await(releaseOlderDetect))
          throw new Error("old detection failed")
        }
        if (input.workspaceRoot === workspace) {
          Effect.runFork(Deferred.succeed(newerDetectStarted, undefined))
          await Effect.runPromise(Deferred.await(releaseNewerDetect))
        }
        return {
          status: "detected",
          projectRoot: project,
          buildCommand: { display: "bun run build", command: "bun", args: ["run", "build"], cwd: project },
          previewCommand: { display: "bun run preview", command: "bun", args: ["run", "preview"], cwd: project },
          url: "http://localhost:4173",
          framework: "vite",
        }
      })
      const process = makeProcessLayer()

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const older = yield* manager
            .start({ sessionID, messageID, workspaceRoot: project, changedFiles: ["src/old.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(olderDetectStarted)
          const olderPartID = session.updates.find(
            (part) => part.type === "preview" && part.action === "auto" && part.projectRoot === project,
          )?.id
          if (!olderPartID) throw new Error("expected older preview part")
          const newer = yield* manager
            .start({ sessionID, messageID, workspaceRoot: workspace, changedFiles: ["app/src/new.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(newerDetectStarted)
          yield* Deferred.succeed(releaseOlderDetect, undefined)
          yield* Fiber.await(older)
          expect(session.current.get(olderPartID)).toMatchObject({ type: "preview", status: "superseded" })
          yield* Deferred.succeed(releaseNewerDetect, undefined)
          yield* Fiber.await(newer)
        }),
      )

      const statuses = session.updates.map((part) => part.type === "preview" && part.status)
      expect(statuses).not.toContain("preview_failed")
      expect(statuses).toContain("superseded")
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", status: "ready", projectRoot: project })
    }),
  )

  it.instance("stale public restart does not stop cached server while newer ancestor run is detecting", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "app")
      yield* writeProject(project)
      const partID = SessionV1.PartID.ascending("prt_existing_preview")
      const session = makeSessionLayer()
      const process = makeProcessLayer({ previewUrl: "http://localhost:4173" })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({ sessionID, messageID, partID, workspaceRoot: project, changedFiles: ["src/ready.tsx"] })

          const olderDetectStarted = yield* Deferred.make<void>()
          const releaseOlderDetect = yield* Deferred.make<void>()
          const newerDetectStarted = yield* Deferred.make<void>()
          const releaseNewerDetect = yield* Deferred.make<void>()
          const originalDetect = AutoPreviewDetector.detect
          spyOn(AutoPreviewDetector, "detect").mockImplementation(async (input) => {
            if (input.workspaceRoot === project) {
              Effect.runFork(Deferred.succeed(olderDetectStarted, undefined))
              await Effect.runPromise(Deferred.await(releaseOlderDetect))
            } else if (input.workspaceRoot === workspace) {
              Effect.runFork(Deferred.succeed(newerDetectStarted, undefined))
              await Effect.runPromise(Deferred.await(releaseNewerDetect))
            }
            return originalDetect(input)
          })

          const older = yield* manager
            .restart({ sessionID, messageID, partID })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(olderDetectStarted)
          const newer = yield* manager
            .start({ sessionID, messageID, workspaceRoot: workspace, changedFiles: ["app/src/newer.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(newerDetectStarted)
          yield* Deferred.succeed(releaseOlderDetect, undefined)
          yield* Fiber.await(older)
          expect(process.stops).toEqual([])
          expect(session.current.get(partID)).toMatchObject({ type: "preview", action: "restart", status: "superseded" })
          yield* Deferred.succeed(releaseNewerDetect, undefined)
          yield* Fiber.await(newer)
        }),
      )

      expect(process.calls).toEqual(["build", "start", "build"])
      expect(process.stops).toEqual(["bun run preview"])
    }),
  )

  it.instance("newer Windows ancestor run with trailing separator prevents older child from publishing terminal status", () =>
    Effect.gen(function* () {
      const workspace = "C:\\repo\\"
      const project = "C:\\repo\\app"
      const session = makeSessionLayer()
      const secondDetectStarted = yield* Deferred.make<void>()
      const releaseSecondDetect = yield* Deferred.make<void>()
      const firstBuildStarted = yield* Deferred.make<void>()
      const releaseFirstBuild = yield* Deferred.make<void>()
      let detectCount = 0
      spyOn(AutoPreviewDetector, "detect").mockImplementation(async (input) => {
        detectCount++
        if (detectCount === 2) {
          Effect.runFork(Deferred.succeed(secondDetectStarted, undefined))
          await Effect.runPromise(Deferred.await(releaseSecondDetect))
        }
        return {
          status: "detected",
          projectRoot: input.workspaceRoot === workspace ? project : input.workspaceRoot,
          buildCommand: { display: "bun run build", command: "bun", args: ["run", "build"], cwd: project },
          previewCommand: { display: "bun run preview", command: "bun", args: ["run", "preview"], cwd: project },
          url: "http://localhost:4173",
          framework: "vite",
        }
      })
      const process = makeProcessLayer({
        build: Effect.gen(function* () {
          yield* Deferred.succeed(firstBuildStarted, undefined)
          yield* Deferred.await(releaseFirstBuild)
          return {
            status: "failed",
            stdout: "old stdout",
            stderr: "old stderr",
            exitCode: 1,
            durationMs: 1,
            message: "old build failed",
          } as const
        }),
      })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const older = yield* manager
            .start({ sessionID, messageID, workspaceRoot: project, changedFiles: ["src/old.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(firstBuildStarted)
          const newer = yield* manager
            .start({ sessionID, messageID, workspaceRoot: workspace, changedFiles: ["app\\src\\new.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(secondDetectStarted)
          yield* Deferred.succeed(releaseFirstBuild, undefined)
          yield* Fiber.await(older)
          yield* Fiber.interrupt(newer)
        }),
      )

      const statuses = session.updates.map((part) => part.type === "preview" && part.status)
      expect(statuses).not.toContain("build_failed")
    }),
  )

  it.instance("stops stale cached server when preview command changes for same project root", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir)
      const session = makeSessionLayer()
      const process = makeProcessLayer()
      let preview = "bun run preview -- --port 4173"

      yield* withManager(
        {
          sessionLayer: session.layer,
          processLayer: process.layer,
          configLayer: makeConfigLayer(Effect.sync(() => ({ preview }))),
        },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/one.tsx"] })
          preview = "bun run preview -- --port 5173"
          yield* manager.start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/two.tsx"] })
        }),
      )

      expect(process.startedCommands).toEqual(["bun run preview -- --port 4173", "bun run preview -- --port 5173"])
      expect(process.stops).toEqual(["bun run preview -- --port 4173", "bun run preview -- --port 5173"])
    }),
  )

  it.instance("latest run supersedes older run for same project root", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir)
      const session = makeSessionLayer()
      const buildGate = yield* Deferred.make<void>()
      const firstBuildStarted = yield* Deferred.make<void>()
      let buildCount = 0
      const process = makeProcessLayer({
        build: Effect.gen(function* () {
          buildCount++
          if (buildCount === 1) {
            yield* Deferred.succeed(firstBuildStarted, undefined)
            yield* Deferred.await(buildGate)
          }
          return { status: "success", stdout: "built", stderr: "", durationMs: 1 } as const
        }),
      })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const first = yield* manager
            .start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/one.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(firstBuildStarted)
          yield* manager.start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/two.tsx"] })
          yield* Deferred.succeed(buildGate, undefined)
          yield* Fiber.await(first)
        }),
      )

      expect(session.updates.some((part) => part.type === "preview" && part.status === "superseded")).toBe(true)
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", status: "ready" })
    }),
  )

  it.instance("newer completed workspace run prevents older run from publishing stale terminal status", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "packages", "app")
      yield* writeProject(project)
      const session = makeSessionLayer()
      const firstBuildStarted = yield* Deferred.make<void>()
      const releaseFirstBuild = yield* Deferred.make<void>()
      let buildCount = 0
      const process = makeProcessLayer({
        build: Effect.gen(function* () {
          buildCount++
          if (buildCount === 1) {
            yield* Deferred.succeed(firstBuildStarted, undefined)
            yield* Deferred.await(releaseFirstBuild)
            return {
              status: "failed",
              stdout: "old stdout",
              stderr: "old stderr",
              exitCode: 1,
              durationMs: 1,
              message: "old build failed",
            } as const
          }
          return { status: "success", stdout: "new built", stderr: "", durationMs: 1 } as const
        }),
      })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const older = yield* manager
            .start({ sessionID, messageID, workspaceRoot: workspace, changedFiles: ["packages/app/src/old.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(firstBuildStarted)
          yield* manager.start({ sessionID, messageID, workspaceRoot: workspace, changedFiles: ["packages/app/src/new.tsx"] })
          yield* Deferred.succeed(releaseFirstBuild, undefined)
          yield* Fiber.await(older)
        }),
      )

      const statuses = session.updates.map((part) => part.type === "preview" && part.status)
      expect(statuses).not.toContain("build_failed")
      expect(statuses.filter((status) => status === "ready")).toHaveLength(1)
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", status: "ready", projectRoot: project })
      expect(process.calls).toEqual(["build", "build", "start"])
    }),
  )

  it.instance("stops started handle when manager scope closes while waiting for URL", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir, { dependencies: {} })
      const session = makeSessionLayer()
      const firstUrlCheck = yield* Deferred.make<void>()
      const stopCalled = yield* Deferred.make<void>()
      let stopped = false
      const process = makeProcessLayer({
        start: Effect.succeed({
          get url() {
            Effect.runFork(Deferred.succeed(firstUrlCheck, undefined))
            return undefined
          },
          logs: () => "waiting for URL",
          stop: () =>
            Effect.gen(function* () {
              stopped = true
              yield* Deferred.succeed(stopCalled, undefined)
            }),
        }),
      })

      yield* withManager(
        {
          sessionLayer: session.layer,
          processLayer: process.layer,
          configLayer: makeConfigLayer({ url: undefined }),
        },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const run = yield* manager
            .start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/app.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(firstUrlCheck)
          yield* Fiber.interrupt(run)
        }),
      )

      yield* Deferred.await(stopCalled)
      expect(stopped).toBe(true)
      expect(session.updates.map((part) => part.type === "preview" && part.status)).toEqual([
        "detecting",
        "building",
        "starting",
      ])
    }),
  )

  it.instance("superseded run stops handle and does not publish after URL wait", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir, { dependencies: {} })
      const session = makeSessionLayer()
      const firstUrlCheck = yield* Deferred.make<void>()
      const firstStopCalled = yield* Deferred.make<void>()
      let startCount = 0
      let firstStopped = false
      const process = makeProcessLayer({
        start: Effect.sync(() => {
          startCount++
          if (startCount === 1) {
            return {
              get url() {
                Effect.runFork(Deferred.succeed(firstUrlCheck, undefined))
                return undefined
              },
              logs: () => "old preview logs",
              stop: () =>
                Effect.gen(function* () {
                  firstStopped = true
                  yield* Deferred.succeed(firstStopCalled, undefined)
                }),
            }
          }
          return {
            url: "http://localhost:5173",
            logs: () => "new preview logs",
            stop: () => Effect.void,
          }
        }),
      })

      yield* withManager(
        {
          sessionLayer: session.layer,
          processLayer: process.layer,
          configLayer: makeConfigLayer({ url: undefined }),
        },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const older = yield* manager
            .start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/old.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(firstUrlCheck)
          const newer = yield* manager
            .start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/new.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(firstStopCalled)
          yield* Fiber.await(older)
          yield* Fiber.await(newer)
        }),
      )

      const statuses = session.updates.map((part) => part.type === "preview" && part.status)
      expect(firstStopped).toBe(true)
      expect(statuses.filter((status) => status === "ready")).toHaveLength(1)
      expect(session.updates.at(-1)).toMatchObject({
        type: "preview",
        status: "ready",
        url: "http://localhost:5173",
        logs: { build: "built", preview: "new preview logs" },
      })
    }),
  )

  it.instance("newer workspace run still detecting prevents older nested run from publishing terminal status", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "packages", "app")
      yield* writeProject(project)
      const session = makeSessionLayer()
      const secondDetectStarted = yield* Deferred.make<void>()
      const releaseSecondDetect = yield* Deferred.make<void>()
      const firstBuildStarted = yield* Deferred.make<void>()
      const releaseFirstBuild = yield* Deferred.make<void>()
      const originalDetect = AutoPreviewDetector.detect
      let detectCount = 0
      spyOn(AutoPreviewDetector, "detect").mockImplementation(async (input) => {
        detectCount++
        if (detectCount === 2) {
          Effect.runFork(Deferred.succeed(secondDetectStarted, undefined))
          await Effect.runPromise(Deferred.await(releaseSecondDetect))
        }
        return originalDetect(input)
      })
      const process = makeProcessLayer({
        build: Effect.gen(function* () {
          yield* Deferred.succeed(firstBuildStarted, undefined)
          yield* Deferred.await(releaseFirstBuild)
          return {
            status: "failed",
            stdout: "old stdout",
            stderr: "old stderr",
            exitCode: 1,
            durationMs: 1,
            message: "old build failed",
          } as const
        }),
      })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const older = yield* manager
            .start({ sessionID, messageID, workspaceRoot: workspace, changedFiles: ["packages/app/src/old.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(firstBuildStarted)
          yield* manager
            .start({ sessionID, messageID, workspaceRoot: workspace, changedFiles: ["packages/app/src/new.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(secondDetectStarted)
          yield* Deferred.succeed(releaseFirstBuild, undefined)
          yield* Fiber.await(older)
        }),
      )

      const statuses = session.updates.map((part) => part.type === "preview" && part.status)
      expect(statuses).not.toContain("build_failed")
      expect(statuses).not.toContain("ready")
    }),
  )

  it.instance("newer run still detecting prevents older run from publishing terminal status", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir)
      const session = makeSessionLayer()
      const secondDetectStarted = yield* Deferred.make<void>()
      const releaseSecondDetect = yield* Deferred.make<void>()
      const firstBuildStarted = yield* Deferred.make<void>()
      const releaseFirstBuild = yield* Deferred.make<void>()
      const originalDetect = AutoPreviewDetector.detect
      let detectCount = 0
      let buildCount = 0
      spyOn(AutoPreviewDetector, "detect").mockImplementation(async (input) => {
        detectCount++
        if (detectCount === 2) {
          Effect.runFork(Deferred.succeed(secondDetectStarted, undefined))
          await Effect.runPromise(Deferred.await(releaseSecondDetect))
        }
        return originalDetect(input)
      })
      const process = makeProcessLayer({
        build: Effect.gen(function* () {
          buildCount++
          if (buildCount === 1) {
            yield* Deferred.succeed(firstBuildStarted, undefined)
            yield* Deferred.await(releaseFirstBuild)
            return {
              status: "failed",
              stdout: "old stdout",
              stderr: "old stderr",
              exitCode: 1,
              durationMs: 1,
              message: "old build failed",
            } as const
          }
          return { status: "success", stdout: "new built", stderr: "", durationMs: 1 } as const
        }),
      })

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const older = yield* manager
            .start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/old.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(firstBuildStarted)
          const newer = yield* manager
            .start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/new.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(secondDetectStarted)
          yield* Deferred.succeed(releaseFirstBuild, undefined)
          yield* Fiber.await(older)
          yield* Deferred.succeed(releaseSecondDetect, undefined)
          yield* Fiber.await(newer)
        }),
      )

      const statuses = session.updates.map((part) => part.type === "preview" && part.status)
      expect(statuses).not.toContain("build_failed")
      expect(statuses).toContain("ready")
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", status: "ready" })
    }),
  )

  it.instance("older workspace auto run can proceed after newer project-root rebuild when no newer project generation exists", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "app")
      yield* writeProject(project)
      const partID = SessionV1.PartID.ascending("prt_existing_preview")
      const existing: SessionV1.PreviewPart = {
        id: partID,
        sessionID,
        messageID,
        type: "preview",
        runID: "previous",
        status: "ready",
        action: "auto",
        projectRoot: project,
        buildCommand: "bun run build",
        previewCommand: "bun run preview",
        url: "http://localhost:4173",
        time: { created: Date.now(), updated: Date.now(), completed: Date.now() },
      }
      const session = makeSessionLayer([existing])
      const olderDetectStarted = yield* Deferred.make<void>()
      const releaseOlderDetect = yield* Deferred.make<void>()
      const originalDetect = AutoPreviewDetector.detect
      let detectCount = 0
      spyOn(AutoPreviewDetector, "detect").mockImplementation(async (input) => {
        detectCount++
        if (detectCount === 1) {
          Effect.runFork(Deferred.succeed(olderDetectStarted, undefined))
          await Effect.runPromise(Deferred.await(releaseOlderDetect))
        }
        return originalDetect(input)
      })
      const process = makeProcessLayer()

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          const older = yield* manager
            .start({ sessionID, messageID, workspaceRoot: workspace, changedFiles: ["app/src/old.tsx"] })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(olderDetectStarted)
          yield* manager.rebuild({ sessionID, messageID, partID })
          yield* Deferred.succeed(releaseOlderDetect, undefined)
          yield* Fiber.await(older)
        }),
      )

      expect(process.calls).toEqual(["build", "start", "build"])
      expect(session.updates).toContainEqual(
        expect.objectContaining({ type: "preview", action: "rebuild", status: "ready", projectRoot: project }),
      )
      expect(session.updates).toContainEqual(
        expect.objectContaining({ type: "preview", action: "auto", status: "ready", projectRoot: project }),
      )
    }),
  )

  it.instance("restart reuses existing preview part ID and stops the old server", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir)
      const partID = SessionV1.PartID.ascending("prt_existing_preview")
      const existing: SessionV1.PreviewPart = {
        id: partID,
        sessionID,
        messageID,
        type: "preview",
        runID: "previous",
        status: "ready",
        action: "auto",
        projectRoot: dir,
        buildCommand: "bun run build",
        previewCommand: "bun run preview",
        url: "http://localhost:4173",
        time: { created: Date.now(), updated: Date.now(), completed: Date.now() },
      }
      const session = makeSessionLayer([existing])
      const process = makeProcessLayer()

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({ sessionID, messageID, partID, workspaceRoot: dir, changedFiles: ["src/app.tsx"] })
          yield* manager.restart({ sessionID, messageID, partID })
        }),
      )

      expect(session.updates.length).toBeGreaterThan(0)
      expect(session.updates.every((part) => part.id === partID)).toBe(true)
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", action: "restart", projectRoot: dir })
      expect(process.calls).toEqual(["build", "start", "build", "start"])
      expect(process.stops).toEqual(["bun run preview", "bun run preview"])
    }),
  )

  it.instance("rebuild reuses existing preview part ID", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir)
      const partID = SessionV1.PartID.ascending("prt_existing_preview")
      const existing: SessionV1.PreviewPart = {
        id: partID,
        sessionID,
        messageID,
        type: "preview",
        runID: "previous",
        status: "ready",
        action: "auto",
        projectRoot: dir,
        buildCommand: "bun run build",
        previewCommand: "bun run preview",
        url: "http://localhost:4173",
        time: { created: Date.now(), updated: Date.now(), completed: Date.now() },
      }
      const session = makeSessionLayer([existing])
      const process = makeProcessLayer()

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.rebuild({ sessionID, messageID, partID })
        }),
      )

      expect(session.updates.length).toBeGreaterThan(0)
      expect(session.updates.every((part) => part.id === partID)).toBe(true)
      expect(session.updates.map((part) => part.type === "preview" && part.status)).toContain("ready")
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", action: "rebuild", projectRoot: dir })
    }),
  )

  it.instance("rebuild with configured relative root uses the existing part project root directly", () =>
    Effect.gen(function* () {
      const workspace = yield* tmpdirScoped()
      const project = path.join(workspace, "apps", "web")
      yield* writeProject(project)
      const partID = SessionV1.PartID.ascending("prt_existing_preview")
      const existing: SessionV1.PreviewPart = {
        id: partID,
        sessionID,
        messageID,
        type: "preview",
        runID: "previous",
        status: "ready",
        action: "auto",
        projectRoot: project,
        buildCommand: "bun run build",
        previewCommand: "bun run preview",
        url: "http://localhost:4173",
        time: { created: Date.now(), updated: Date.now(), completed: Date.now() },
      }
      const session = makeSessionLayer([existing])
      const process = makeProcessLayer({ previewUrl: "http://localhost:4173" })

      yield* withManager(
        {
          sessionLayer: session.layer,
          processLayer: process.layer,
          configLayer: makeConfigLayer({ root: "apps/web", build: "bun run build", preview: "bun run preview" }),
        },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.rebuild({ sessionID, messageID, partID })
        }),
      )

      expect(session.updates.map((part) => part.type === "preview" && part.status)).toContain("ready")
      expect(session.updates.at(-1)).toMatchObject({ type: "preview", action: "rebuild", projectRoot: project })
      expect(process.calls).toEqual(["build", "start"])
      expect(process.startedCommands).toEqual(["bun run preview"])
    }),
  )

  it.instance("stops cached servers when manager scope closes", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      yield* writeProject(dir)
      const session = makeSessionLayer()
      const process = makeProcessLayer()

      yield* withManager(
        { sessionLayer: session.layer, processLayer: process.layer },
        Effect.gen(function* () {
          const manager = yield* AutoPreview.Service
          yield* manager.start({ sessionID, messageID, workspaceRoot: dir, changedFiles: ["src/app.tsx"] })
        }),
      )

      expect(process.stops).toEqual(["bun run preview"])
    }),
  )
})
