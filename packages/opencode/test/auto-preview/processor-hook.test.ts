import { SessionV1 } from "@opencode-ai/core/v1/session"
import { describe, expect } from "bun:test"
import { Deferred, Effect, Layer, Stream } from "effect"
import path from "path"
import { Agent } from "../../src/agent/agent"
import { AutoPreview } from "../../src/auto-preview/manager"
import { Config } from "../../src/config/config"
import { Image } from "../../src/image/image"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { LLM } from "../../src/session/llm"
import { SessionProcessor } from "../../src/session/processor"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { Session } from "../../src/session/session"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary } from "../../src/session/summary"
import { Snapshot } from "../../src/snapshot"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Database } from "@opencode-ai/core/database/database"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { LLMEvent } from "@opencode-ai/llm"
import type { Provider } from "@/provider/provider"

const sessionID = SessionID.make("ses_auto_preview_processor")
const messageID = MessageID.ascending("msg_auto_preview_processor")
const parentID = MessageID.ascending("msg_auto_preview_parent")

const providerID = ProviderV2.ID.make("test")
const modelID = ModelV2.ID.make("test-model")
const model = {
  id: modelID,
  providerID,
  api: { id: "test-model", url: "", npm: "" },
  name: "Test Model",
  capabilities: {
    attachment: false,
    reasoning: false,
    temperature: false,
    toolcall: true,
    input: { text: true, audio: false, image: false, video: false, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
    interleaved: false,
  },
  release_date: "2025-01-01",
  limit: { context: 100000, output: 10000 },
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  status: "active",
  options: {},
  headers: {},
} satisfies Provider.Model

function makeAssistant(root: string, input?: Partial<SessionV1.Assistant>): SessionV1.Assistant {
  return {
    id: messageID,
    role: "assistant",
    sessionID,
    mode: "build",
    agent: "build",
    path: { cwd: root, root },
    cost: 0,
    tokens: {
      total: 0,
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    modelID,
    providerID,
    parentID,
    time: { created: Date.now() },
    finish: "end_turn",
    ...input,
  }
}

function streamInput() {
  return {
    user: {
      id: parentID,
      sessionID,
      role: "user",
      time: { created: Date.now() },
      agent: "build",
      model: { providerID, modelID },
    } satisfies SessionV1.User,
    sessionID,
    model,
    agent: {
      name: "build",
      mode: "primary",
      options: {},
      permission: [],
    } satisfies Agent.Info,
    system: [],
    messages: [{ role: "user" as const, content: "preview" }],
    tools: {},
  }
}

function makeLayer(input: {
  files?: string[]
  assistant?: (root: string) => SessionV1.Assistant
  stream?: Stream.Stream<LLMEvent>
}) {
  const starts: AutoPreview.StartInput[] = []
  const updatedParts: SessionV1.Part[] = []
  const ready = Effect.runSync(Deferred.make<void>())
  const autoPreview = Layer.succeed(
    AutoPreview.Service,
    AutoPreview.Service.of({
      start: (start) =>
        Effect.sync(() => {
          starts.push(structuredClone(start))
        }).pipe(Effect.andThen(Deferred.succeed(ready, undefined))),
      rebuild: () => Effect.void,
      restart: () => Effect.void,
    }),
  )
  const snapshot = Layer.mock(Snapshot.Service)({
    track: () => Effect.succeed("snapshot-before"),
    patch: () => Effect.succeed({ hash: "snapshot-after", files: input.files ?? [] }),
  })
  const parts = new Map<SessionV1.PartID, SessionV1.Part>()
  const session = Layer.mock(Session.Service)({
    updateMessage: (message) => Effect.succeed(message),
    updatePart: (part) =>
      Effect.sync(() => {
        const copy = structuredClone(part) as SessionV1.Part
        parts.set(part.id, copy)
        updatedParts.push(copy)
        return part
      }),
    getPart: (input) => Effect.sync(() => parts.get(input.partID)),
    updatePartDelta: () => Effect.void,
  })
  const processor = SessionProcessor.layer.pipe(
    Layer.provide(session),
    Layer.provide(snapshot),
    Layer.provide(autoPreview),
    Layer.provide(Layer.mock(Permission.Service)({ ask: () => Effect.void, reply: () => Effect.void, list: () => Effect.succeed([]) })),
    Layer.provide(Layer.mock(Plugin.Service)({ trigger: (_name, _input, output) => Effect.succeed(output), list: () => Effect.succeed([]), init: () => Effect.void })),
    Layer.provide(Layer.mock(Config.Service)({ get: () => Effect.succeed({}) })),
    Layer.provide(
      Layer.succeed(
        Agent.Service,
        Agent.Service.of({
          get: () => Effect.succeed(streamInput().agent),
          list: () => Effect.succeed([streamInput().agent]),
          defaultInfo: () => Effect.succeed(streamInput().agent),
          defaultAgent: () => Effect.succeed("build"),
          generate: () => Effect.succeed({ identifier: "build", whenToUse: "test", systemPrompt: "test" }),
        }),
      ),
    ),
    Layer.provide(Layer.succeed(LLM.Service, LLM.Service.of({
      stream: () =>
        input.stream ??
        Stream.make(LLMEvent.stepStart({ index: 0 }), LLMEvent.stepFinish({ index: 0, reason: "stop" }), LLMEvent.finish({ reason: "stop" })),
    }))),
    Layer.provide(Layer.mock(SessionSummary.Service)({ summarize: () => Effect.void })),
    Layer.provide(Layer.mock(SessionStatus.Service)({ set: () => Effect.void })),
    Layer.provide(Layer.succeed(Image.Service, Image.Service.of({ normalize: (input) => Effect.succeed(input) }))),
    Layer.provide(Layer.mock(EventV2Bridge.Service)({ publish: () => Effect.succeed(undefined as never) })),
    Layer.provide(RuntimeFlags.layer({ experimentalEventSystem: false })),
    Layer.provide(
      Layer.succeed(
        Database.Service,
        Database.Service.of({
          db: {
            select: () => ({
              from: () => ({
                where: () => ({
                  orderBy: () => ({
                    all: () => Effect.succeed([]),
                  }),
                  get: () => Effect.succeed(undefined),
                }),
              }),
            }),
          } as never,
        }),
      ),
    ),
  )
  return { layer: processor, starts, ready, assistant: input.assistant, updatedParts }
}

function runProcessor(input: {
  files?: string[]
  assistant?: (root: string) => SessionV1.Assistant
  stream?: Stream.Stream<LLMEvent>
  expectStart?: boolean
}) {
  const setup = makeLayer(input)
  return Effect.gen(function* () {
    const test = yield* TestInstance
    const processors = yield* SessionProcessor.Service
    const assistant = setup.assistant?.(path.resolve(test.directory)) ?? makeAssistant(path.resolve(test.directory))
    const handle = yield* processors.create({ assistantMessage: assistant, sessionID, model })
    yield* handle.process(streamInput())
    if (input.expectStart) yield* Deferred.await(setup.ready).pipe(Effect.timeout("5 seconds"))
    return { starts: setup.starts, updatedParts: setup.updatedParts }
  }).pipe(Effect.provide(setup.layer))
}

const it = testEffect(Layer.empty)

describe("auto-preview processor hook", () => {
  it.instance("starts auto preview after a completed assistant message writes a patch", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const root = path.resolve(test.directory)
      const file = path.join(root, "src", "app.tsx")
      const result = yield* runProcessor({ files: [file], expectStart: true })

      expect(result.starts).toEqual([
        {
          workspaceRoot: root,
          messageID,
          sessionID,
          changedFiles: [file],
          action: "auto",
        },
      ])
    }),
  )

  it.instance("starts auto preview when cleanup writes the only patch", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const root = path.resolve(test.directory)
      const file = path.join(root, "src", "cleanup-only.tsx")
      const result = yield* runProcessor({
        files: [file],
        stream: Stream.make(LLMEvent.stepStart({ index: 0 }), LLMEvent.finish({ reason: "stop" })),
        expectStart: true,
      })

      expect(result.starts).toEqual([
        {
          workspaceRoot: root,
          messageID,
          sessionID,
          changedFiles: [file],
          action: "auto",
        },
      ])
    }),
  )

  it.instance("starts auto preview from write tool metadata when snapshot has no patch files", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const root = path.resolve(test.directory)
      const file = path.join(root, "src", "metadata-only.tsx")
      const result = yield* runProcessor({
        files: [],
        stream: Stream.make(
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolInputStart({ id: "call-1", name: "write" }),
          LLMEvent.toolInputEnd({ id: "call-1", name: "write" }),
          LLMEvent.toolCall({ id: "call-1", name: "write", input: { filePath: file } }),
          LLMEvent.toolResult({
            id: "call-1",
            name: "write",
            result: {
              type: "json",
              value: {
                title: "src/metadata-only.tsx",
                metadata: { filepath: file },
                output: "Wrote file successfully.",
              },
            },
          }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ),
        expectStart: true,
      })

      expect(result.starts).toEqual([
        {
          workspaceRoot: root,
          messageID,
          sessionID,
          changedFiles: [file],
          action: "auto",
        },
      ])
    }),
  )

  it.instance("starts auto preview from apply_patch metadata files when snapshot has no patch files", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const root = path.resolve(test.directory)
      const file = path.join(root, "src", "patched.tsx")
      const result = yield* runProcessor({
        files: [],
        stream: Stream.make(
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.toolInputStart({ id: "call-1", name: "apply_patch" }),
          LLMEvent.toolInputEnd({ id: "call-1", name: "apply_patch" }),
          LLMEvent.toolCall({ id: "call-1", name: "apply_patch", input: { patchText: "patch" } }),
          LLMEvent.toolResult({
            id: "call-1",
            name: "apply_patch",
            result: {
              type: "json",
              value: {
                title: "Success. Updated files",
                metadata: { files: [{ filePath: file, relativePath: "src/patched.tsx", type: "update" }] },
                output: "Success. Updated the following files:\nM src/patched.tsx",
              },
            },
          }),
          LLMEvent.stepFinish({ index: 0, reason: "stop" }),
          LLMEvent.finish({ reason: "stop" }),
        ),
        expectStart: true,
      })

      expect(result.starts).toEqual([
        {
          workspaceRoot: root,
          messageID,
          sessionID,
          changedFiles: [file],
          action: "auto",
        },
      ])
    }),
  )

  it.instance("does not start auto preview when no patch files changed", () =>
    Effect.gen(function* () {
      const result = yield* runProcessor({ files: [] })

      expect(result.starts).toEqual([])
    }),
  )

  it.instance("does not start auto preview for summary assistants", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const result = yield* runProcessor({
        files: [path.join(path.resolve(test.directory), "src", "app.tsx")],
        assistant: (root) => makeAssistant(root, { summary: true }),
      })

      expect(result.starts).toEqual([])
    }),
  )

  it.instance("does not start auto preview for assistant errors", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const result = yield* runProcessor({
        files: [path.join(path.resolve(test.directory), "src", "app.tsx")],
        assistant: (root) => makeAssistant(root, { error: { name: "UnknownError", data: { message: "boom" } } }),
      })

      expect(result.starts).toEqual([])
    }),
  )
})
