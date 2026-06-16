import type { Message, Part } from "@opencode-ai/sdk/v2/client"
import { safePreviewUrl } from "@opencode-ai/ui/preview-part"

export type SessionPreview = {
  id: string
  messageID: string
  url: string
}

type PreviewLike = Part & {
  type: "preview"
  status?: string
  url?: string
  time?: {
    created?: number
    updated?: number
  }
}

function isPreviewPart(part: Part): part is PreviewLike {
  return part.type === "preview"
}

function previewSortTime(message: Message, part: PreviewLike) {
  return part.time?.updated ?? part.time?.created ?? message.time?.created ?? 0
}

export function latestReadyPreview(
  messages: readonly Message[],
  partsByMessage: Record<string, Part[] | undefined>,
): SessionPreview | undefined {
  let selected: { preview: SessionPreview; time: number } | undefined

  for (const message of messages) {
    for (const part of partsByMessage[message.id] ?? []) {
      if (!isPreviewPart(part)) continue
      if (part.status !== "ready") continue

      const url = safePreviewUrl(part.url)
      if (!url) continue

      const time = previewSortTime(message, part)
      if (selected && time < selected.time) continue

      selected = {
        time,
        preview: {
          id: part.id,
          messageID: message.id,
          url,
        },
      }
    }
  }

  return selected?.preview
}
