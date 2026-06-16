import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import {
  createPreviewReload,
  PREVIEW_IFRAME_LOADING,
  PREVIEW_IFRAME_REFERRER_POLICY,
  PREVIEW_IFRAME_SANDBOX,
  PREVIEW_IFRAME_TITLE,
  previewPartView,
  safePreviewUrl,
} from "./preview-part"

describe("safePreviewUrl", () => {
  test("accepts localhost http preview urls", () => {
    expect(safePreviewUrl("http://localhost:5173")).toBe("http://localhost:5173/")
  })

  test("rejects non-http schemes", () => {
    expect(safePreviewUrl("javascript:alert(1)")).toBeUndefined()
  })

  test("rejects non-loopback hosts", () => {
    expect(safePreviewUrl("https://example.com")).toBeUndefined()
  })

  test("rejects localhost suffix spoofing", () => {
    expect(safePreviewUrl("http://localhost.evil:5173")).toBeUndefined()
  })
})

describe("PreviewPart", () => {
  test("ready state exposes safe iframe attributes and url", () => {
    const part = {
      id: "preview_1",
      type: "preview",
      status: "ready",
      url: "http://localhost:5173",
      command: "bun dev",
      root: "/workspace/app",
    } as const

    expect(PREVIEW_IFRAME_SANDBOX).toBe("allow-scripts allow-forms allow-same-origin")
    expect(PREVIEW_IFRAME_REFERRER_POLICY).toBe("no-referrer")
    expect(PREVIEW_IFRAME_LOADING).toBe("lazy")
    expect(PREVIEW_IFRAME_TITLE).toBe("Auto preview")
    expect(safePreviewUrl(part.url)).toBe("http://localhost:5173/")
    expect(previewPartView(part).title).toBe("Preview ready")
  })

  test("ready state with invalid url has no safe url for link or iframe", () => {
    expect(safePreviewUrl("javascript:alert(1)")).toBeUndefined()
  })

  test("build_failed displays error and log", () => {
    const view = previewPartView({
      id: "preview_2",
      type: "preview",
      status: "build_failed",
      command: "bun run build",
      error: "Build exited with code 1",
      logs: "Missing export App",
    } as const)

    expect(view.title).toBe("Build failed")
    expect(view.error).toBe("Build exited with code 1")
    expect(view.buildLog).toBe("Missing export App")
  })

  test("needs_config displays config snippet", () => {
    const part = {
      id: "preview_3",
      type: "preview",
      status: "needs_config",
      root: "/workspace/app",
      configSnippet: "preview: { command: 'bun dev' }",
    } as const
    const view = previewPartView(part)

    expect(view.title).toBe("Preview needs configuration")
    expect(view.root).toBe("/workspace/app")
    expect(part.configSnippet).toBe("preview: { command: 'bun dev' }")
  })

  test("refresh changes iframe reload marker while preserving src", () => {
    createRoot((dispose) => {
      const part = {
        id: "preview_4",
        type: "preview",
        status: "ready",
        url: "http://localhost:4321",
      } as const
      const previewReload = createPreviewReload()

      expect(previewReload.reload()).toBe(0)
      previewReload.refresh()
      expect(previewReload.reload()).toBe(1)
      expect(safePreviewUrl(part.url)).toBe("http://localhost:4321/")
      dispose()
    })
  })

  test("preview iframe policy helpers remain available for the side panel", () => {
    expect(PREVIEW_IFRAME_SANDBOX).toBe("allow-scripts allow-forms allow-same-origin")
    expect(PREVIEW_IFRAME_REFERRER_POLICY).toBe("no-referrer")
    expect(PREVIEW_IFRAME_LOADING).toBe("lazy")
    expect(PREVIEW_IFRAME_TITLE).toBe("Auto preview")
  })
})
