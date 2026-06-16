import { AppProcess } from "@opencode-ai/core/process"
import { describe, expect, test } from "bun:test"
import { Deferred, Duration, Effect, Exit, Layer, PlatformError, Sink, Stream } from "effect"
import { ExitCode, makeHandle, ProcessId, type ChildProcessHandle } from "effect/unstable/process/ChildProcessSpawner"
import { AutoPreviewProcess } from "../../src/auto-preview/process"

const previewCommand = { display: "preview", command: "preview", args: [], cwd: "/tmp" }
const buildCommand = { display: "build", command: "bun", args: ["run", "build"], cwd: "/worktree" }

const killFailedError = PlatformError.systemError({
  _tag: "Unknown",
  module: "ChildProcess",
  method: "kill",
  pathOrDescriptor: "preview",
  cause: new Error("kill failed"),
})

function makePreviewHandle(overrides: Partial<ChildProcessHandle> = {}) {
  return makeHandle({
    pid: ProcessId(123),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode: Effect.succeed(ExitCode(0)),
    isRunning: Effect.succeed(false),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    ...overrides,
  })
}

function makeAppProcessLayer(overrides: Partial<AppProcess.Interface>) {
  return Layer.succeed(
    AppProcess.Service,
    AppProcess.Service.of({
      run: () => Effect.die("unexpected run"),
      runStream: () => Stream.die("unexpected runStream"),
      ...overrides,
    } as AppProcess.Interface),
  )
}

function runWithProcessLayer<A, E>(effect: Effect.Effect<A, E, AutoPreviewProcess.Service>, appProcessLayer: Layer.Layer<AppProcess.Service>) {
  return Effect.runPromise(effect.pipe(Effect.provide(AutoPreviewProcess.layer), Effect.provide(appProcessLayer)))
}

describe("auto-preview process", () => {
  test("extracts localhost preview URLs", () => {
    expect(AutoPreviewProcess.parsePreviewUrl("Local: http://localhost:4173/")).toBe("http://localhost:4173/")
  })

  test("extracts 127.0.0.1 preview URLs", () => {
    expect(AutoPreviewProcess.parsePreviewUrl("ready at http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000")
  })

  test("extracts parenthesized localhost preview URLs", () => {
    expect(AutoPreviewProcess.parsePreviewUrl("Local: (http://localhost:4173)")).toBe("http://localhost:4173")
  })

  test("trims trailing commas from localhost preview URLs", () => {
    expect(AutoPreviewProcess.parsePreviewUrl("ready at http://localhost:4173/,")).toBe("http://localhost:4173/")
  })

  test("trims angle brackets from localhost preview URLs", () => {
    expect(AutoPreviewProcess.parsePreviewUrl("Local: <http://localhost:4173/>")).toBe("http://localhost:4173/")
  })

  test("trims quote and backtick delimiters from localhost preview URLs", () => {
    expect(AutoPreviewProcess.parsePreviewUrl('Local: "http://localhost:4173/"')).toBe("http://localhost:4173/")
    expect(AutoPreviewProcess.parsePreviewUrl("Local: 'http://localhost:4173/'")).toBe("http://localhost:4173/")
    expect(AutoPreviewProcess.parsePreviewUrl("Local: `http://localhost:4173/`")).toBe("http://localhost:4173/")
  })

  test("trims ANSI reset codes from localhost preview URLs", () => {
    expect(AutoPreviewProcess.parsePreviewUrl("Local: http://localhost:4173/\x1b[39m")).toBe("http://localhost:4173/")
  })

  test("ignores non-http output", () => {
    expect(AutoPreviewProcess.parsePreviewUrl("ready at localhost:4173\nfile:///tmp/index.html")).toBeUndefined()
  })

  test("ignores localhost-like host prefixes", () => {
    expect(AutoPreviewProcess.parsePreviewUrl("ready at http://localhost.evil:4173/")).toBeUndefined()
    expect(AutoPreviewProcess.parsePreviewUrl("ready at http://127.0.0.10:4173/")).toBeUndefined()
  })

  test("tail keeps final lines", () => {
    expect(AutoPreviewProcess.tail("one\ntwo\nthree\nfour", 2)).toBe("three\nfour")
  })

  test("build returns success output for zero exit code", async () => {
    const appProcessLayer = makeAppProcessLayer({
      run: () =>
        Effect.succeed({
          command: "bun run build",
          exitCode: 0,
          stdout: Buffer.from("built"),
          stderr: Buffer.from("warning"),
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
    })

    const result = await runWithProcessLayer(
      Effect.gen(function* () {
        const svc = yield* AutoPreviewProcess.Service
        return yield* svc.build(buildCommand, new AbortController().signal)
      }),
      appProcessLayer,
    )

    expect(result.status).toBe("success")
    expect(result.stdout).toBe("built")
    expect(result.stderr).toBe("warning")
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
  })

  test("build returns failed output for nonzero exit code", async () => {
    const appProcessLayer = makeAppProcessLayer({
      run: () =>
        Effect.succeed({
          command: "bun run build",
          exitCode: 2,
          stdout: Buffer.from("partial"),
          stderr: Buffer.from("compile failed"),
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
    })

    const result = await runWithProcessLayer(
      Effect.gen(function* () {
        const svc = yield* AutoPreviewProcess.Service
        return yield* svc.build(buildCommand, new AbortController().signal)
      }),
      appProcessLayer,
    )

    expect(result.status).toBe("failed")
    if (result.status === "failed") {
      expect(result.stdout).toBe("partial")
      expect(result.stderr).toBe("compile failed")
      expect(result.exitCode).toBe(2)
      expect(result.message).toBe("Build command failed with exit code 2.")
    }
  })

  test("build forwards cwd, signal, timeout, and output caps", async () => {
    const controller = new AbortController()
    let capturedCommand: unknown
    let capturedOptions: AppProcess.RunOptions | undefined
    const appProcessLayer = makeAppProcessLayer({
      run: (command, options) =>
        Effect.sync(() => {
          capturedCommand = command
          capturedOptions = options
          return {
            command: "bun run build",
            exitCode: 0,
            stdout: Buffer.from(""),
            stderr: Buffer.from(""),
            stdoutTruncated: false,
            stderrTruncated: false,
          }
        }),
    })

    await runWithProcessLayer(
      Effect.gen(function* () {
        const svc = yield* AutoPreviewProcess.Service
        return yield* svc.build(buildCommand, controller.signal)
      }),
      appProcessLayer,
    )

    expect(capturedCommand).toMatchObject({ command: "bun", args: ["run", "build"], options: { cwd: "/worktree" } })
    expect(capturedOptions?.signal).toBe(controller.signal)
    expect(Duration.toMillis(capturedOptions?.timeout ?? 0)).toBe(600_000)
    expect(capturedOptions?.maxOutputBytes).toBe(1024 * 1024)
    expect(capturedOptions?.maxErrorBytes).toBe(1024 * 1024)
  })

  test("start exposes preview URL discovered from logs", async () => {
    let killed = false
    const logsConsumed = await Effect.runPromise(Deferred.make<void>())
    const appProcessLayer = makeAppProcessLayer({
      spawn: () =>
        Effect.succeed(
          makePreviewHandle({
            all: Stream.make(new TextEncoder().encode("ready at http://localhost:4321/\n")).pipe(
              Stream.ensuring(Deferred.succeed(logsConsumed, undefined)),
            ),
            kill: () => Effect.sync(() => void (killed = true)),
          }),
        ),
    })

    const handle = await runWithProcessLayer(
      Effect.gen(function* () {
        const svc = yield* AutoPreviewProcess.Service
        const handle = yield* svc.start(previewCommand, new AbortController().signal)
        yield* Deferred.await(logsConsumed)
        return handle
      }),
      appProcessLayer,
    )

    expect(handle.url).toBe("http://localhost:4321/")
    expect(handle.logs()).toBe("ready at http://localhost:4321/")
    await Effect.runPromise(handle.stop())
    expect(killed).toBe(true)
  })

  test("start fails when spawn is unavailable", async () => {
    const appProcessLayer = Layer.succeed(
      AppProcess.Service,
      AppProcess.Service.of({
        run: () => Effect.die("unexpected run"),
        runStream: () => Stream.die("unexpected runStream"),
      } as unknown as AppProcess.Interface),
    )

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* AutoPreviewProcess.Service
        return yield* Effect.exit(svc.start(previewCommand, new AbortController().signal))
      }).pipe(Effect.provide(AutoPreviewProcess.layer), Effect.provide(appProcessLayer)),
    )

    expect(Exit.isFailure(exit)).toBe(true)
  })

  test("stop removes abort listener when kill fails", async () => {
    let abortListenerRemoved = false
    const controller = new AbortController()
    const originalRemoveEventListener = controller.signal.removeEventListener.bind(controller.signal)
    controller.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
      if (type === "abort") abortListenerRemoved = true
      return originalRemoveEventListener(type, listener, options)
    }) as AbortSignal["removeEventListener"]
    const appProcessLayer = Layer.succeed(
      AppProcess.Service,
      AppProcess.Service.of({
        run: () => Effect.die("unexpected run"),
        runStream: () => Stream.die("unexpected runStream"),
        spawn: () =>
          Effect.succeed(
            makePreviewHandle({
              all: Stream.never,
              exitCode: Effect.never,
              isRunning: Effect.succeed(true),
              kill: () => Effect.fail(killFailedError),
            }),
          ),
      } as unknown as AppProcess.Interface),
    )

    const handle = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* AutoPreviewProcess.Service
        return yield* svc.start(previewCommand, controller.signal)
      }).pipe(Effect.provide(AutoPreviewProcess.layer), Effect.provide(appProcessLayer)),
    )

    await Effect.runPromise(handle.stop())
    expect(abortListenerRemoved).toBe(true)
  })

  test("natural preview process exit removes abort listener", async () => {
    const listenerRemoved = await Effect.runPromise(Deferred.make<void>())
    const controller = new AbortController()
    const originalRemoveEventListener = controller.signal.removeEventListener.bind(controller.signal)
    controller.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
      if (type === "abort") Effect.runFork(Deferred.succeed(listenerRemoved, undefined))
      return originalRemoveEventListener(type, listener, options)
    }) as AbortSignal["removeEventListener"]

    const cleanupDone = await Effect.runPromise(Deferred.make<void>())
    const appProcessLayer = makeAppProcessLayer({
      spawn: () =>
        Effect.succeed(
          makePreviewHandle({
            all: Stream.empty.pipe(Stream.ensuring(Deferred.succeed(cleanupDone, undefined))),
          }),
        ),
    })

    await runWithProcessLayer(
      Effect.gen(function* () {
        const svc = yield* AutoPreviewProcess.Service
        yield* svc.start(previewCommand, controller.signal)
        yield* Deferred.await(cleanupDone)
        yield* Deferred.await(listenerRemoved)
      }),
      appProcessLayer,
    )
  })

  test("start fails without spawning when signal is already aborted", async () => {
    let spawnCalled = false
    const controller = new AbortController()
    controller.abort(new Error("already aborted"))
    const appProcessLayer = makeAppProcessLayer({
      spawn: () =>
        Effect.sync(() => {
          spawnCalled = true
          return makePreviewHandle()
        }),
    })

    const exit = await runWithProcessLayer(
      Effect.gen(function* () {
        const svc = yield* AutoPreviewProcess.Service
        return yield* Effect.exit(svc.start(previewCommand, controller.signal))
      }),
      appProcessLayer,
    )

    expect(Exit.isFailure(exit)).toBe(true)
    expect(spawnCalled).toBe(false)
  })

  test("start fails and cleans up when signal aborts during spawn", async () => {
    let killed = false
    let abortListenerRemoved = false
    const controller = new AbortController()
    const originalRemoveEventListener = controller.signal.removeEventListener.bind(controller.signal)
    controller.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
      if (type === "abort") abortListenerRemoved = true
      return originalRemoveEventListener(type, listener, options)
    }) as AbortSignal["removeEventListener"]
    const handle = makePreviewHandle({
      all: Stream.never,
      exitCode: Effect.never,
      isRunning: Effect.succeed(true),
      kill: () => Effect.sync(() => void (killed = true)),
    })
    const appProcessLayer = makeAppProcessLayer({
      spawn: () =>
        Effect.acquireRelease(
          Effect.sync(() => {
            controller.abort(new Error("aborted during spawn"))
            return handle
          }),
          (handle) => handle.kill().pipe(Effect.ignore),
        ),
    })

    const exit = await runWithProcessLayer(
      Effect.gen(function* () {
        const svc = yield* AutoPreviewProcess.Service
        return yield* Effect.exit(svc.start(previewCommand, controller.signal))
      }),
      appProcessLayer,
    )

    expect(Exit.isFailure(exit)).toBe(true)
    expect(killed).toBe(true)
    expect(abortListenerRemoved).toBe(true)
  })

  test("start closes spawned process scope when listener registration fails", async () => {
    let killed = false
    const controller = new AbortController()
    controller.signal.addEventListener = (() => {
      throw new Error("listener registration failed")
    }) as AbortSignal["addEventListener"]
    const handle = makePreviewHandle({
      all: Stream.never,
      exitCode: Effect.never,
      isRunning: Effect.succeed(true),
      kill: () => Effect.sync(() => void (killed = true)),
    })
    const appProcessLayer = makeAppProcessLayer({
      spawn: () => Effect.acquireRelease(Effect.succeed(handle), (handle) => handle.kill().pipe(Effect.ignore)),
    })

    const exit = await runWithProcessLayer(
      Effect.gen(function* () {
        const svc = yield* AutoPreviewProcess.Service
        return yield* Effect.exit(svc.start(previewCommand, controller.signal))
      }),
      appProcessLayer,
    )

    expect(Exit.isFailure(exit)).toBe(true)
    expect(killed).toBe(true)
  })
})
