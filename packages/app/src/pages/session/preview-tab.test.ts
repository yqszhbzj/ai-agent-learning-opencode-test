import { describe, expect, test } from "bun:test"
import type { Message, Part } from "@opencode-ai/sdk/v2/client"
import { latestReadyPreview } from "./preview-tab"

const assistant = (id: string, created: number) =>
  ({
    id,
    role: "assistant",
    sessionID: "ses_1",
    time: { created },
  }) as Message

const preview = (input: { id: string; messageID: string; status: string; url?: string; updated: number }) =>
  ({
    id: input.id,
    type: "preview",
    sessionID: "ses_1",
    messageID: input.messageID,
    status: input.status,
    url: input.url,
    time: { created: input.updated - 1, updated: input.updated },
  }) as Part

describe("latestReadyPreview", () => {
  test("returns the newest ready preview with a safe local URL", () => {
    const messages = [assistant("msg_1", 1), assistant("msg_2", 2)]
    const parts: Record<string, Part[] | undefined> = {
      msg_1: [preview({ id: "part_1", messageID: "msg_1", status: "ready", url: "http://localhost:4173", updated: 10 })],
      msg_2: [preview({ id: "part_2", messageID: "msg_2", status: "ready", url: "http://127.0.0.1:5173", updated: 20 })],
    }

    expect(latestReadyPreview(messages, parts)).toEqual({
      id: "part_2",
      messageID: "msg_2",
      url: "http://127.0.0.1:5173/",
    })
  })

  test("ignores non-ready previews and unsafe URLs", () => {
    const messages = [assistant("msg_1", 1), assistant("msg_2", 2)]
    const parts: Record<string, Part[] | undefined> = {
      msg_1: [preview({ id: "part_1", messageID: "msg_1", status: "building", url: "http://localhost:4173", updated: 10 })],
      msg_2: [preview({ id: "part_2", messageID: "msg_2", status: "ready", url: "https://example.com", updated: 20 })],
    }

    expect(latestReadyPreview(messages, parts)).toBeUndefined()
  })
})
