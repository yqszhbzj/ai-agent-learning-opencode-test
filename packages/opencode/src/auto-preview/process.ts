import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppProcess } from "@opencode-ai/core/process"
import { Context, Duration, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { AutoPreviewDetector } from "./detector"

export type BuildResult =
  | {
      status: "success"
      stdout: string
      stderr: string
      durationMs: number
    }
  | {
      status: "failed"
      stdout: string
      stderr: string
      exitCode?: number
      durationMs: number
      message: string
    }

export type PreviewHandle = {
  url?: string
  logs: () => string
  stop: () => Effect.Effect<void>
}

export interface Interface {
  build(command: AutoPreviewDetector.PreviewCommand, signal: AbortSignal): Effect.Effect<BuildResult>
  start(command: AutoPreviewDetector.PreviewCommand, signal: AbortSignal): Effect.Effect<PreviewHandle, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AutoPreviewProcess") {}

const maxBuildOutputBytes = 1024 * 1024
const maxPreviewLogLines = 200

export const layer: Layer.Layer<Service, never, AppProcess.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const process = yield* AppProcess.Service

    return Service.of({
      build: (command, signal) =>
        Effect.gen(function* () {
          const started = Date.now()
          const exit = yield* process
            .run(toCommand(command), {
              signal,
              timeout: Duration.minutes(10),
              maxOutputBytes: maxBuildOutputBytes,
              maxErrorBytes: maxBuildOutputBytes,
            })
            .pipe(Effect.exit)
          const durationMs = Date.now() - started

          if (Exit.isSuccess(exit) && exit.value.exitCode === 0) {
            return {
              status: "success",
              stdout: exit.value.stdout.toString("utf8"),
              stderr: exit.value.stderr.toString("utf8"),
              durationMs,
            }
          }

          if (Exit.isSuccess(exit)) {
            return {
              status: "failed",
              stdout: exit.value.stdout.toString("utf8"),
              stderr: exit.value.stderr.toString("utf8"),
              exitCode: exit.value.exitCode,
              durationMs,
              message: `Build command failed with exit code ${exit.value.exitCode}.`,
            }
          }

          return {
            status: "failed",
            stdout: "",
            stderr: "",
            durationMs,
            message: "Build command failed.",
          }
        }),
      start: (command, signal): Effect.Effect<PreviewHandle, Error> =>
        Effect.gen(function* () {
          if (signal.aborted) return yield* Effect.fail(new Error("Preview process start aborted."))
          if (typeof process.spawn !== "function") return yield* Effect.fail(new Error("Preview process spawning is unavailable."))

          const scope = yield* Scope.make()
          const closeScope = yield* Effect.cached(Scope.close(scope, Exit.void).pipe(Effect.ignore))
          let abort = () => {}
          const removeAbortListener = Effect.sync(() => signal.removeEventListener("abort", abort)).pipe(Effect.ignore)
          const cleanupBeforeReturn = removeAbortListener.pipe(Effect.andThen(closeScope), Effect.asVoid)

          const start = Effect.gen(function* () {
            const logs: string[] = []
            let url: string | undefined
            const handle = yield* process.spawn(toCommand(command)).pipe(Scope.provide(scope))
            let logFiber: Fiber.Fiber<void, never> | undefined
            const appendLogs = (line: string) => {
              logs.push(line)
              if (logs.length > maxPreviewLogLines) logs.splice(0, logs.length - maxPreviewLogLines)
              const parsed = parsePreviewUrl(line)
              if (parsed) url = parsed
            }
            const cleanup = yield* Effect.cached(removeAbortListener.pipe(Effect.andThen(closeScope), Effect.asVoid))
            const interruptLogFiber = Effect.sync(() => logFiber).pipe(
              Effect.flatMap((fiber) => (fiber ? Fiber.interrupt(fiber).pipe(Effect.asVoid) : Effect.void)),
              Effect.ignore,
            )
            const stop = () => handle.kill().pipe(Effect.ignore, Effect.ensuring(interruptLogFiber.pipe(Effect.zip(cleanup))), Effect.asVoid)
            abort = () => Effect.runFork(stop())

            yield* Effect.sync(() => signal.addEventListener("abort", abort, { once: true }))
            if (signal.aborted) {
              yield* stop()
              return yield* Effect.fail(new Error("Preview process start aborted."))
            }

            logFiber = yield* handle.all.pipe(
              Stream.decodeText,
              Stream.splitLines,
              Stream.runForEach((line) => Effect.sync(() => appendLogs(line))),
              Effect.catch(() => Effect.void),
              Effect.ensuring(cleanup),
              Effect.forkIn(scope),
            )

            return {
              get url() {
                return url
              },
              logs: () => logs.join("\n"),
              stop,
            }
          })

          return yield* start.pipe(Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : cleanupBeforeReturn)))
        }),
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(AppProcess.defaultLayer))

export function parsePreviewUrl(text: string) {
  const plainText = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
  for (const match of plainText.matchAll(/https?:\/\/[^\s]+/g)) {
    const candidate = match[0].replace(/^[<"'`]+/g, "").replace(/[>"'`\])},.;:]+$/g, "")
    try {
      const url = new URL(candidate)
      if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return candidate
    } catch {
      // Ignore malformed URL-like output.
    }
  }
}

export function tail(text: string, lines: number) {
  return text.split("\n").slice(-lines).join("\n")
}

function toCommand(command: AutoPreviewDetector.PreviewCommand) {
  return ChildProcess.make(command.command, command.args, { cwd: command.cwd })
}

export const node = LayerNode.make(layer, [AppProcess.node])

export * as AutoPreviewProcess from "./process"
