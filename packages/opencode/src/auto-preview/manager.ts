import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { Session } from "@/session/session"
import { Cause, Context, Effect, Exit, Layer } from "effect"
import path from "path"
import { AutoPreviewDetector } from "./detector"
import { AutoPreviewProcess } from "./process"

export type StartInput = {
  sessionID: SessionV1.SessionInfo["id"]
  messageID: SessionV1.MessageID
  workspaceRoot: string
  changedFiles: string[]
  action?: "auto" | "rebuild" | "restart"
  partID?: SessionV1.PartID
}

export interface Interface {
  start(input: StartInput): Effect.Effect<void>
  rebuild(input: { sessionID: string; messageID: string; partID: string }): Effect.Effect<void>
  restart(input: { sessionID: string; messageID: string; partID: string }): Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AutoPreview") {}

type RunState = {
  runID: string
  generation: number
  part: SessionV1.PreviewPart
  controller: AbortController
}

type ServerState = {
  projectRoot: string
  handle: AutoPreviewProcess.PreviewHandle
  url?: string
}

export const layer: Layer.Layer<Service, never, Config.Service | Session.Service | AutoPreviewProcess.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const session = yield* Session.Service
    const process = yield* AutoPreviewProcess.Service
    const state = yield* InstanceState.make(() =>
      Effect.gen(function* () {
        const runs = new Map<string, RunState>()
        const servers = new Map<string, ServerState>()
        const generations = new Map<string, number>()
        const latestStarted = new Map<string, number>()
        let nextGeneration = 0

        const stopServer = Effect.fnUntraced(function* (key: string) {
          const server = servers.get(key)
          if (!server) return
          servers.delete(key)
          yield* server.handle.stop().pipe(
            Effect.catch((error) => Effect.logError("failed to stop auto-preview server", { key, error })),
          )
        })

        const stopStaleServers = Effect.fnUntraced(function* (projectRoot: string, currentKey: string) {
          const stale = [...servers.entries()].filter(
            ([key, server]) => server.projectRoot === projectRoot && key !== currentKey,
          )
          for (const [key] of stale) {
            yield* stopServer(key)
          }
        })

        const cleanupRun = (projectRoot: string, runID: string) => {
          if (runs.get(projectRoot)?.runID === runID) runs.delete(projectRoot)
        }

        const cleanupRunRoots = (workspaceRoot: string, projectRoot: string, runID: string) => {
          cleanupRun(workspaceRoot, runID)
          cleanupRun(projectRoot, runID)
        }

        const cleanupGenerationsForRoots = (workspaceRoot: string, projectRoot: string, generation: number) => {
          if (generations.get(workspaceRoot) === generation) generations.delete(workspaceRoot)
          if (generations.get(projectRoot) === generation) generations.delete(projectRoot)
        }

        const cleanupTerminalRun = (workspaceRoot: string, projectRoot: string, runID: string, generation: number) => {
          cleanupRunRoots(workspaceRoot, projectRoot, runID)
          cleanupGenerationsForRoots(workspaceRoot, projectRoot, generation)
        }

        const isLatestGeneration = (root: string, generation: number) => generations.get(root) === generation
        const isAncestor = (ancestor: string, child: string) => {
          const normalizedAncestor = normalizePathForAncestorCheck(ancestor)
          const normalizedChild = normalizePathForAncestorCheck(child)
          if (!normalizedAncestor || normalizedAncestor === normalizedChild) return false
          return normalizedChild.startsWith(`${normalizedAncestor}/`)
        }
        const isFreshForWorkspace = (workspaceRoot: string, generation: number) =>
          (latestStarted.get(workspaceRoot) ?? 0) <= generation
        const hasNewerAncestorStart = (workspaceRoot: string, projectRoot: string, generation: number) =>
          [...latestStarted.entries()].some(
            ([root, startedGeneration]) =>
              startedGeneration > generation && (isAncestor(root, workspaceRoot) || isAncestor(root, projectRoot)),
          )
        const isLatestForRoots = (workspaceRoot: string, projectRoot: string, generation: number) =>
          isFreshForWorkspace(workspaceRoot, generation) &&
          !hasNewerAncestorStart(workspaceRoot, projectRoot, generation) &&
          isLatestGeneration(workspaceRoot, generation) &&
          isLatestGeneration(projectRoot, generation)
        const isCurrent = (workspaceRoot: string, projectRoot: string, runID: string, generation: number) =>
          runs.get(workspaceRoot)?.runID === runID &&
          runs.get(projectRoot)?.runID === runID &&
          isLatestForRoots(workspaceRoot, projectRoot, generation)
        const ownsRunEntry = (root: string, runID: string) => runs.get(root)?.runID === runID
        const isNonTerminalStatus = (status: SessionV1.PreviewPart["status"]) =>
          status === "detecting" || status === "building" || status === "starting"

        const supersede = Effect.fnUntraced(function* (run: RunState) {
          run.controller.abort(new Error("Auto preview run superseded."))
          yield* updatePart(session, run.part, {
            status: "superseded",
            time: { completed: Date.now() },
          })
        })

        const supersedeStaleRun = Effect.fnUntraced(function* (
          workspaceRoot: string,
          projectRoot: string,
          runID: string,
          generation: number,
          run: RunState,
        ) {
          if (
            isNonTerminalStatus(run.part.status) &&
            (ownsRunEntry(workspaceRoot, runID) || ownsRunEntry(projectRoot, runID))
          ) {
            yield* updatePart(session, run.part, {
              status: "superseded",
              time: { completed: Date.now() },
            })
          }
          cleanupTerminalRun(workspaceRoot, projectRoot, runID, generation)
        })

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const activeRuns = new Map([...runs.values()].map((run) => [run.runID, run]))
            for (const run of activeRuns.values()) {
              run.controller.abort(new Error("Auto preview manager disposed."))
            }
            runs.clear()
            const keys = [...servers.keys()]
            for (const key of keys) {
              yield* stopServer(key)
            }
            generations.clear()
            latestStarted.clear()
          }),
        )

        const start: Interface["start"] = Effect.fn("AutoPreview.start")(function* (input) {
          const cfg = yield* config.get()
          if (cfg.auto_preview?.enabled === false) return

          const generation = ++nextGeneration
          generations.set(input.workspaceRoot, generation)
          latestStarted.set(input.workspaceRoot, generation)
          const runID = crypto.randomUUID()
          const now = Date.now()
          const part: SessionV1.PreviewPart = {
            id: input.partID ?? SessionV1.PartID.ascending(),
            sessionID: input.sessionID,
            messageID: input.messageID,
            type: "preview",
            runID,
            status: "detecting",
            action: input.action ?? "auto",
            projectRoot: input.workspaceRoot,
            time: {
              created: now,
              updated: now,
            },
          }
          const controller = new AbortController()
          const runState = { runID, generation, part, controller }
          const workspaceRun = runs.get(input.workspaceRoot)
          if (workspaceRun) yield* supersede(workspaceRun)
          runs.set(input.workspaceRoot, runState)

          const run = Effect.gen(function* () {
            yield* session.updatePart(part)

            const detectorConfig =
              input.action === "rebuild" || input.action === "restart"
                ? { ...cfg.auto_preview, root: undefined }
                : cfg.auto_preview
            const detected = yield* Effect.promise(() =>
              AutoPreviewDetector.detect({
                workspaceRoot: input.workspaceRoot,
                changedFiles: input.changedFiles,
                config: detectorConfig,
              }),
            ).pipe(
              Effect.catch((error) =>
                Effect.gen(function* () {
                  if (isLatestForRoots(input.workspaceRoot, part.projectRoot, generation)) {
                    yield* failPart(session, part, "preview_failed", {
                      message: messageFromUnknown(error),
                    })
                    cleanupTerminalRun(input.workspaceRoot, part.projectRoot, runID, generation)
                  } else {
                    yield* supersedeStaleRun(input.workspaceRoot, part.projectRoot, runID, generation, runState)
                  }
                  return undefined
                }),
              ),
            )
            if (!detected) return

            part.projectRoot = detected.projectRoot
            const projectGeneration = generations.get(detected.projectRoot)
            if (
              !isFreshForWorkspace(input.workspaceRoot, generation) ||
              hasNewerAncestorStart(input.workspaceRoot, detected.projectRoot, generation) ||
              !isLatestGeneration(input.workspaceRoot, generation) ||
              (projectGeneration !== undefined && projectGeneration > generation)
            ) {
              yield* supersedeStaleRun(input.workspaceRoot, detected.projectRoot, runID, generation, runState)
              return
            }
            generations.set(detected.projectRoot, generation)

            if (detected.status === "needs_config") {
              if (!isLatestForRoots(input.workspaceRoot, detected.projectRoot, generation)) {
                yield* supersedeStaleRun(input.workspaceRoot, detected.projectRoot, runID, generation, runState)
                return
              }
              yield* updatePart(session, part, {
                status: "needs_config",
                error: { message: detected.reason },
                configSnippet: detected.configSnippet,
                time: { completed: Date.now() },
              })
              cleanupTerminalRun(input.workspaceRoot, detected.projectRoot, runID, generation)
              return
            }

            const key = detected.projectRoot
            const existing = runs.get(key)
            if (existing && existing.runID !== runID) yield* supersede(existing)
            runs.set(key, runState)

            const serverKey = keyFor(detected.projectRoot, detected.previewCommand.display)
            if (!isCurrent(input.workspaceRoot, key, runID, generation)) {
              yield* supersedeStaleRun(input.workspaceRoot, key, runID, generation, runState)
              return
            }
            if (input.action === "restart") yield* stopServer(serverKey)
            yield* stopStaleServers(detected.projectRoot, serverKey)

            yield* updatePart(session, part, {
              status: "building",
              buildCommand: detected.buildCommand.display,
              previewCommand: detected.previewCommand.display,
            })

            const build = yield* process.build(detected.buildCommand, controller.signal).pipe(
              Effect.catch((error) =>
                Effect.succeed({
                  status: "failed" as const,
                  stdout: "",
                  stderr: "",
                  exitCode: undefined,
                  durationMs: 0,
                  message: messageFromUnknown(error),
                }),
              ),
            )
            if (!isCurrent(input.workspaceRoot, key, runID, generation)) {
              yield* supersedeStaleRun(input.workspaceRoot, key, runID, generation, runState)
              return
            }
            if (build.status === "failed") {
              yield* updatePart(session, part, {
                status: "build_failed",
                logs: { build: logsFromBuild(build.stdout, build.stderr) },
                error: { message: build.message, exitCode: build.exitCode },
                time: { completed: Date.now() },
              })
              cleanupTerminalRun(input.workspaceRoot, key, runID, generation)
              return
            }

            if (!isCurrent(input.workspaceRoot, key, runID, generation)) {
              yield* supersedeStaleRun(input.workspaceRoot, key, runID, generation, runState)
              return
            }
            yield* updatePart(session, part, {
              status: "starting",
              logs: { build: logsFromBuild(build.stdout, build.stderr) },
            })

            const server = servers.get(serverKey)
            const handle = server
              ? Exit.succeed(server.handle)
              : yield* process.start(detected.previewCommand, controller.signal).pipe(Effect.exit)
            if (!isCurrent(input.workspaceRoot, key, runID, generation)) {
              if (!server && Exit.isSuccess(handle)) yield* handle.value.stop()
              yield* supersedeStaleRun(input.workspaceRoot, key, runID, generation, runState)
              return
            }
            if (server) {
              yield* markReady(session, part, detected.url ?? server.url ?? server.handle.url, build, server.handle.logs())
              cleanupTerminalRun(input.workspaceRoot, key, runID, generation)
              return
            }
            if (Exit.isFailure(handle)) {
              yield* updatePart(session, part, {
                status: "preview_failed",
                logs: { build: logsFromBuild(build.stdout, build.stderr) },
                error: { message: messageFromUnknown(Cause.squash(handle.cause)) },
                time: { completed: Date.now() },
              })
              cleanupTerminalRun(input.workspaceRoot, key, runID, generation)
              return
            }

            let ownsHandle = true
            const stopUnownedHandle = () =>
              ownsHandle
                ? handle.value.stop().pipe(
                    Effect.catch((error) => Effect.logError("failed to stop unowned auto-preview server", { key, error })),
                  )
                : Effect.void
            yield* Effect.gen(function* () {
              const url = detected.url ?? (yield* waitForUrl(handle.value, controller.signal))
              if (!isCurrent(input.workspaceRoot, key, runID, generation)) {
                yield* supersedeStaleRun(input.workspaceRoot, key, runID, generation, runState)
                return
              }
              if (!url) {
                yield* markReady(session, part, url, build, handle.value.logs())
                cleanupTerminalRun(input.workspaceRoot, key, runID, generation)
                return
              }

              servers.set(serverKey, { projectRoot: detected.projectRoot, handle: handle.value, url })
              ownsHandle = false
              yield* markReady(session, part, url, build, handle.value.logs())
              cleanupTerminalRun(input.workspaceRoot, key, runID, generation)
            }).pipe(Effect.ensuring(Effect.suspend(stopUnownedHandle)))
          })

          yield* run.pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                yield* Effect.logError("auto-preview start failed", { cause: Cause.pretty(cause) })
                if (isLatestForRoots(input.workspaceRoot, part.projectRoot, generation)) {
                  yield* failPart(session, part, "preview_failed", {
                    message: messageFromUnknown(Cause.squash(cause)),
                  }).pipe(Effect.ignore)
                  cleanupTerminalRun(input.workspaceRoot, part.projectRoot, runID, generation)
                } else {
                  yield* supersedeStaleRun(input.workspaceRoot, part.projectRoot, runID, generation, runState)
                }
              }),
            ),
          )
        })

        return {
          start,
          rebuild: (input) =>
            Effect.gen(function* () {
              const part = yield* session.getPart({
                sessionID: input.sessionID as SessionV1.SessionInfo["id"],
                messageID: SessionV1.MessageID.ascending(input.messageID),
                partID: SessionV1.PartID.ascending(input.partID),
              })
              if (part?.type !== "preview") return
              yield* start({
                sessionID: part.sessionID,
                messageID: part.messageID,
                partID: part.id,
                workspaceRoot: part.projectRoot,
                changedFiles: [part.projectRoot],
                action: "rebuild",
              })
            }),
          restart: (input) =>
            Effect.gen(function* () {
              const part = yield* session.getPart({
                sessionID: input.sessionID as SessionV1.SessionInfo["id"],
                messageID: SessionV1.MessageID.ascending(input.messageID),
                partID: SessionV1.PartID.ascending(input.partID),
              })
              if (part?.type !== "preview") return
              yield* start({
                sessionID: part.sessionID,
                messageID: part.messageID,
                partID: part.id,
                workspaceRoot: part.projectRoot,
                changedFiles: [part.projectRoot],
                action: "restart",
              })
            }),
        } satisfies Interface
      }),
    )

    return Service.of({
      start: (input) => InstanceState.useEffect(state, (manager) => manager.start(input)),
      rebuild: (input) => InstanceState.useEffect(state, (manager) => manager.rebuild(input)),
      restart: (input) => InstanceState.useEffect(state, (manager) => manager.restart(input)),
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Config.defaultLayer),
  Layer.provide(Session.defaultLayer),
  Layer.provide(AutoPreviewProcess.defaultLayer),
)

function updatePart(
  session: Session.Interface,
  part: SessionV1.PreviewPart,
  patch: Partial<Omit<SessionV1.PreviewPart, "time">> & { time?: Partial<SessionV1.PreviewPart["time"]> },
) {
  Object.assign(part, patch, {
    time: {
      ...part.time,
      ...patch.time,
      updated: Date.now(),
    },
  })
  return session.updatePart(structuredClone(part) as SessionV1.PreviewPart).pipe(Effect.asVoid)
}

function failPart(
  session: Session.Interface,
  part: SessionV1.PreviewPart,
  status: "build_failed" | "preview_failed",
  error: { message: string; exitCode?: number },
) {
  return updatePart(session, part, {
    status,
    error,
    time: { completed: Date.now() },
  })
}

const WAIT_FOR_URL_ATTEMPTS = 300
const WAIT_FOR_URL_POLL_INTERVAL = "100 millis"

function waitForUrl(handle: AutoPreviewProcess.PreviewHandle, signal: AbortSignal) {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < WAIT_FOR_URL_ATTEMPTS; attempt++) {
      if (signal.aborted) return undefined
      const url = handle.url
      if (url) return url
      yield* Effect.sleep(WAIT_FOR_URL_POLL_INTERVAL).pipe(Effect.interruptible)
    }
    if (signal.aborted) return undefined
    return handle.url
  }).pipe(Effect.raceFirst(abortSignalEffect(signal)))
}

function abortSignalEffect(signal: AbortSignal) {
  if (signal.aborted) return Effect.succeed(undefined)
  return Effect.callback<undefined>((resume) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort)
      resume(Effect.succeed(undefined))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", onAbort))
  })
}

function markReady(
  session: Session.Interface,
  part: SessionV1.PreviewPart,
  url: string | undefined,
  build: AutoPreviewProcess.BuildResult & { status: "success" },
  previewLogs: string,
) {
  if (!url) {
    return updatePart(session, part, {
      status: "preview_failed",
      logs: { build: logsFromBuild(build.stdout, build.stderr), preview: previewLogs },
      error: { message: "Preview started but no URL was detected. Configure auto_preview.url." },
      time: { completed: Date.now() },
    })
  }

  return updatePart(session, part, {
    status: "ready",
    url,
    logs: { build: logsFromBuild(build.stdout, build.stderr), preview: previewLogs },
    error: undefined,
    time: { completed: Date.now() },
  })
}

function keyFor(projectRoot: string, display: string) {
  return `${projectRoot}\n${display}`
}

function normalizePathForAncestorCheck(input: string) {
  let normalized = path.normalize(input).replace(/\\/g, "/")
  normalized = normalized.replace(/\/+$|\\+$/g, "")
  normalized = normalized.replace(/^([A-Z]):/, (drive) => drive.toLowerCase())
  return normalized
}

function logsFromBuild(stdout: string, stderr: string) {
  return [stdout, stderr].filter(Boolean).join("\n")
}

function messageFromUnknown(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error)
}

export const node = LayerNode.make(layer, [Config.node, Session.node, AutoPreviewProcess.node])

export * as AutoPreview from "./manager"
