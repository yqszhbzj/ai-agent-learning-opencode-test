/** @jsxImportSource solid-js */
import { createSignal, Match, Show, Switch } from "solid-js"
import { IconButton } from "./icon-button"
import type { MessagePartProps } from "./message-part"

type PreviewStatus =
  | "detecting"
  | "building"
  | "starting"
  | "ready"
  | "needs_config"
  | "build_failed"
  | "preview_failed"
  | "superseded"

type PreviewPartData = {
  id: string
  type: "preview"
  status: PreviewStatus
  projectRoot?: string
  root?: string
  buildCommand?: string
  previewCommand?: string
  command?: string
  url?: string
  logs?: {
    build?: string
    preview?: string
  } | string
  error?: {
    message: string
    exitCode?: number
  } | string
  configSnippet?: string
}

export const PREVIEW_IFRAME_SANDBOX = "allow-scripts allow-forms allow-same-origin"
export const PREVIEW_IFRAME_REFERRER_POLICY = "no-referrer"
export const PREVIEW_IFRAME_LOADING = "lazy"
export const PREVIEW_IFRAME_TITLE = "Auto preview"

const title: Record<PreviewStatus, string> = {
  detecting: "Detecting preview",
  building: "Building preview",
  starting: "Starting preview",
  ready: "Preview ready",
  needs_config: "Preview needs configuration",
  build_failed: "Build failed",
  preview_failed: "Preview failed",
  superseded: "Preview superseded",
}

const description: Record<PreviewStatus, string> = {
  detecting: "Looking for a supported app and preview command.",
  building: "Running the build before opening the preview.",
  starting: "Starting the preview server.",
  ready: "Live preview is available.",
  needs_config: "Add auto preview configuration to enable this project.",
  build_failed: "The build command failed before the preview could start.",
  preview_failed: "The preview command failed or the server could not be reached.",
  superseded: "A newer preview run replaced this one.",
}

export function safePreviewUrl(url: string | undefined) {
  if (!url) return undefined

  try {
    const parsed = new URL(url)
    const hostname = parsed.hostname.toLowerCase()
    const isLoopback = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"

    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && isLoopback) {
      return parsed.toString()
    }
  } catch {
    return undefined
  }

  return undefined
}

export function previewPartView(part: PreviewPartData) {
  return {
    title: title[part.status],
    description: description[part.status],
    root: part.projectRoot ?? part.root,
    command:
      part.buildCommand && part.previewCommand
        ? `${part.buildCommand} && ${part.previewCommand}`
        : (part.previewCommand ?? part.buildCommand ?? part.command),
    error: typeof part.error === "string" ? part.error : part.error?.message,
    exitCode: typeof part.error === "string" ? undefined : part.error?.exitCode,
    buildLog: typeof part.logs === "string" ? part.logs : part.logs?.build,
    previewLog: typeof part.logs === "string" ? undefined : part.logs?.preview,
  }
}

export function createPreviewReload() {
  const [reload, setReload] = createSignal(0)
  return {
    reload,
    refresh: () => setReload((value) => value + 1),
  }
}

export function PreviewPart(props: MessagePartProps) {
  const part = () => props.part as unknown as PreviewPartData
  const previewReload = createPreviewReload()
  const view = () => previewPartView(part())
  const previewUrl = () => safePreviewUrl(part().url)

  return (
    <div data-component="preview-part" data-status={part().status} data-timeline-part-id={part().id}>
      <div data-slot="preview-header">
        <div data-slot="preview-heading">
          <span data-slot="preview-title">{view().title}</span>
          <span data-slot="preview-description">{view().description}</span>
        </div>
        <Show when={part().status === "ready" && previewUrl()}>
          {(url) => (
            <div data-slot="preview-actions">
              <IconButton
                data-slot="preview-refresh"
                icon="arrow-right"
                variant="ghost"
                aria-label="Refresh preview"
                onClick={previewReload.refresh}
              />
              <a data-slot="preview-open" href={url()} target="_blank" rel="noopener noreferrer" aria-label="Open preview">
                Open
              </a>
            </div>
          )}
        </Show>
      </div>

      <Show when={view().root || view().command}>
        <div data-slot="preview-meta">
          <Show when={view().root}>
            {(value) => (
              <div data-slot="preview-meta-row">
                <span data-slot="preview-meta-label">Root</span>
                <code data-slot="preview-meta-value">{value()}</code>
              </div>
            )}
          </Show>
          <Show when={view().command}>
            {(value) => (
              <div data-slot="preview-meta-row">
                <span data-slot="preview-meta-label">Command</span>
                <code data-slot="preview-meta-value">{value()}</code>
              </div>
            )}
          </Show>
        </div>
      </Show>

      <Switch>
        <Match when={part().status === "ready" && previewUrl()}>
          {(url) => (
            <Show when={`${part().id}:${previewReload.reload()}`} keyed>
              {(reload) => (
                <iframe
                  data-reload={reload}
                  data-slot="preview-frame"
                  title={PREVIEW_IFRAME_TITLE}
                  sandbox={PREVIEW_IFRAME_SANDBOX}
                  referrerPolicy={PREVIEW_IFRAME_REFERRER_POLICY}
                  loading={PREVIEW_IFRAME_LOADING}
                  src={url()}
                />
              )}
            </Show>
          )}
        </Match>
        <Match when={part().status === "ready" && !previewUrl()}>
          <div data-slot="preview-empty">
            {part().url
              ? "Preview is ready, but the reported URL is not a trusted local preview URL."
              : "Preview is ready, but no URL was reported."}
          </div>
        </Match>
      </Switch>

      <Show when={part().configSnippet}>
        {(value) => <pre data-slot="preview-config">{value()}</pre>}
      </Show>
      <Show when={view().error}>
        {(value) => (
          <div data-slot="preview-error">
            <span>{value()}</span>
            <Show when={view().exitCode !== undefined}>
              <span data-slot="preview-exit-code">Exit code {view().exitCode}</span>
            </Show>
          </div>
        )}
      </Show>
      <Show when={view().buildLog || view().previewLog}>
        <div data-slot="preview-logs">
          <Show when={view().buildLog}>
            {(value) => <pre data-slot="preview-log" data-log="build">{value()}</pre>}
          </Show>
          <Show when={view().previewLog}>
            {(value) => <pre data-slot="preview-log" data-log="preview">{value()}</pre>}
          </Show>
        </div>
      </Show>
    </div>
  )
}
