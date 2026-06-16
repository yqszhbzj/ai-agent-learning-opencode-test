# Preview Tab Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move Auto Preview iframe rendering from chat messages into a `预览` side-panel tab that is enabled only after a completed build, and stop duplicate builds/renders.

**Architecture:** Keep backend preview message parts as the durable preview state. Add small app-side helpers to derive the latest ready safe preview from session messages/parts, teach session tabs about the virtual `preview` tab, render the iframe only while that tab is active, and make the session processor snapshot and clear changed files before starting Auto Preview.

**Tech Stack:** SolidJS, Kobalte tabs via `@opencode-ai/ui/tabs`, Bun tests, Effect services, existing Auto Preview manager.

---

## File Structure

- Modify `packages/app/src/pages/session/helpers.ts`
  - Add `preview` and `hasPreview` virtual-tab support to `createSessionTabs`.
- Modify `packages/app/src/pages/session/helpers.test.ts`
  - Cover preview active/fallback behavior and filtering from sortable file tabs.
- Create `packages/app/src/pages/session/preview-tab.ts`
  - Derive latest ready safe preview from messages and parts.
  - Re-export iframe constants through a focused UI state helper.
- Create `packages/app/src/pages/session/preview-tab.test.ts`
  - Test latest-preview selection and unsafe URL rejection.
- Modify `packages/app/src/pages/session.tsx`
  - Compute latest ready preview and pass it to `SessionSidePanel`.
- Modify `packages/app/src/pages/session/session-side-panel.tsx`
  - Add `预览` tab after `审查`, disabled until preview is ready.
  - Mount the iframe only when `activeTab() === "preview"`.
- Modify `packages/ui/src/components/message-part.tsx`
  - Stop registering `PreviewPart` for chat timeline rendering.
- Modify `packages/ui/src/components/preview-part.test.tsx`
  - Verify preview parts are no longer renderable in chat mapping while helper constants remain available.
- Modify `packages/opencode/src/session/processor.ts`
  - Snapshot and clear `ctx.changedFiles` before starting Auto Preview at assistant completion.
  - Clear per-process state at the start of each `process()` call.
- Optional if needed: add a focused processor helper test only if existing seams make it practical. Otherwise rely on the existing Auto Preview manager tests and manual/focused verification.

---

### Task 1: Teach session tab helpers about the preview virtual tab

**Files:**
- Modify: `packages/app/src/pages/session/helpers.ts:13-79`
- Modify: `packages/app/src/pages/session/helpers.test.ts:129-190`

- [ ] **Step 1: Write failing helper tests**

Add these tests inside the existing `describe("createSessionTabs", () => { ... })` block in `packages/app/src/pages/session/helpers.test.ts`:

```ts
  test("supports preview as a virtual tab when a ready preview exists", () => {
    createRoot((dispose) => {
      const [state] = createStore({
        active: "preview" as string | undefined,
        all: ["preview", "file://src/a.ts"],
      })
      const tabs = createMemo(() => ({ active: () => state.active, all: () => state.all }))
      const result = createSessionTabs({
        tabs,
        pathFromTab: (tab) => (tab.startsWith("file://") ? tab.slice("file://".length) : undefined),
        normalizeTab: (tab) => (tab.startsWith("file://") ? `norm:${tab.slice("file://".length)}` : tab),
        preview: () => true,
        hasPreview: () => true,
      })

      expect(result.activeTab()).toBe("preview")
      expect(result.openedTabs()).toEqual(["norm:src/a.ts"])
      expect(result.activeFileTab()).toBeUndefined()
      expect(result.closableTab()).toBeUndefined()
      dispose()
    })
  })

  test("falls back from preview when no ready preview exists", () => {
    createRoot((dispose) => {
      const [state] = createStore({
        active: "preview" as string | undefined,
        all: ["preview", "file://src/a.ts"],
      })
      const tabs = createMemo(() => ({ active: () => state.active, all: () => state.all }))
      const result = createSessionTabs({
        tabs,
        pathFromTab: (tab) => (tab.startsWith("file://") ? tab.slice("file://".length) : undefined),
        normalizeTab: (tab) => (tab.startsWith("file://") ? `norm:${tab.slice("file://".length)}` : tab),
        preview: () => true,
        hasPreview: () => false,
      })

      expect(result.activeTab()).toBe("norm:src/a.ts")
      expect(result.openedTabs()).toEqual(["norm:src/a.ts"])
      dispose()
    })
  })
```

- [ ] **Step 2: Run the helper tests and verify failure**

Run:

```bash
bun --cwd packages/app test:unit src/pages/session/helpers.test.ts
```

Expected: FAIL because `createSessionTabs` does not know `preview` and treats it as a normal opened tab.

- [ ] **Step 3: Implement preview tab support**

In `packages/app/src/pages/session/helpers.ts`, update `TabsInput` and `createSessionTabs`:

```ts
type TabsInput = {
  tabs: Accessor<Tabs>
  pathFromTab: (tab: string) => string | undefined
  normalizeTab: (tab: string) => string
  review?: Accessor<boolean>
  hasReview?: Accessor<boolean>
  preview?: Accessor<boolean>
  hasPreview?: Accessor<boolean>
}
```

Then update the start of `createSessionTabs`:

```ts
export const createSessionTabs = (input: TabsInput) => {
  const review = input.review ?? (() => false)
  const hasReview = input.hasReview ?? (() => false)
  const preview = input.preview ?? (() => false)
  const hasPreview = input.hasPreview ?? (() => false)
  const contextOpen = createMemo(() => input.tabs().active() === "context" || input.tabs().all().includes("context"))
```

Update `openedTabs` filtering:

```ts
          if (tab === "context" || tab === "review" || tab === "preview") return []
```

Update `activeTab`:

```ts
    if (active === "context") return active
    if (active === "review" && review()) return active
    if (active === "preview" && preview() && hasPreview()) return active
    if (active && input.pathFromTab(active)) return input.normalizeTab(active)

    const first = openedTabs()[0]
    if (first) return first
    if (contextOpen()) return "context"
    if (review() && hasReview()) return "review"
    if (preview() && hasPreview()) return "preview"
    return "empty"
```

Keep `closableTab` unchanged so virtual preview is not closable.

- [ ] **Step 4: Run the helper tests and verify pass**

Run:

```bash
bun --cwd packages/app test:unit src/pages/session/helpers.test.ts
```

Expected: PASS.

---

### Task 2: Add latest ready preview derivation helper

**Files:**
- Create: `packages/app/src/pages/session/preview-tab.ts`
- Create: `packages/app/src/pages/session/preview-tab.test.ts`

- [ ] **Step 1: Write failing tests**

Create `packages/app/src/pages/session/preview-tab.test.ts`:

```ts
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
```

- [ ] **Step 2: Run the new test and verify failure**

Run:

```bash
bun --cwd packages/app test:unit src/pages/session/preview-tab.test.ts
```

Expected: FAIL because `preview-tab.ts` does not exist.

- [ ] **Step 3: Implement the helper**

Create `packages/app/src/pages/session/preview-tab.ts`:

```ts
import type { Message, Part } from "@opencode-ai/sdk/v2/client"
import { safePreviewUrl } from "@opencode-ai/ui/components/preview-part"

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
```

- [ ] **Step 4: Run the new test and verify pass**

Run:

```bash
bun --cwd packages/app test:unit src/pages/session/preview-tab.test.ts
```

Expected: PASS.

---

### Task 3: Stop rendering preview parts in chat timeline

**Files:**
- Modify: `packages/ui/src/components/message-part.tsx:61,1469`
- Modify: `packages/ui/src/components/preview-part.test.tsx:1-101`

- [ ] **Step 1: Write failing chat renderability test**

In `packages/ui/src/components/preview-part.test.tsx`, add `renderable` to the imports:

```ts
import { renderable } from "./message-part"
```

Then add this test in `describe("PreviewPart", () => { ... })`:

```ts
  test("preview parts are not renderable in the chat timeline", () => {
    expect(
      renderable({
        id: "preview_hidden",
        type: "preview",
        status: "ready",
        url: "http://localhost:4173",
      } as any),
    ).toBe(false)
  })
```

- [ ] **Step 2: Run the UI preview test and verify failure**

Run:

```bash
bun --cwd packages/ui test src/components/preview-part.test.tsx
```

Expected: FAIL because `PART_MAPPING["preview"] = PreviewPart` makes preview parts renderable.

- [ ] **Step 3: Remove chat preview registration**

In `packages/ui/src/components/message-part.tsx`, delete this import:

```ts
import { PreviewPart } from "./preview-part"
```

Delete this mapping:

```ts
PART_MAPPING["preview"] = PreviewPart
```

Do not delete `packages/ui/src/components/preview-part.tsx`; the app still imports its URL and iframe policy helpers.

- [ ] **Step 4: Run the UI preview test and verify pass**

Run:

```bash
bun --cwd packages/ui test src/components/preview-part.test.tsx
```

Expected: PASS.

---

### Task 4: Wire latest preview state into the session side panel

**Files:**
- Modify: `packages/app/src/pages/session.tsx:312-328,1849-1861`
- Modify: `packages/app/src/pages/session/session-side-panel.tsx:1-55,150-156,260-364`

- [ ] **Step 1: Add app-side preview state in `session.tsx`**

Add the import near the other session-page imports:

```ts
import { latestReadyPreview } from "@/pages/session/preview-tab"
```

After `messagesReady`, add:

```ts
  const latestPreview = createMemo(() => latestReadyPreview(messages(), sync.data.part))
```

Pass it to `SessionSidePanel`:

```tsx
          preview={latestPreview}
```

- [ ] **Step 2: Add preview props and iframe imports in `session-side-panel.tsx`**

Update imports:

```ts
import {
  PREVIEW_IFRAME_LOADING,
  PREVIEW_IFRAME_REFERRER_POLICY,
  PREVIEW_IFRAME_SANDBOX,
  PREVIEW_IFRAME_TITLE,
} from "@opencode-ai/ui/components/preview-part"
import type { SessionPreview } from "@/pages/session/preview-tab"
```

Add a prop:

```ts
  preview: () => SessionPreview | undefined
```

- [ ] **Step 3: Teach the side panel tab state about preview**

Before `createSessionTabs`, add:

```ts
  const hasPreview = createMemo(() => !!props.preview())
```

Update `createSessionTabs` input:

```ts
    preview: reviewTab,
    hasPreview,
```

- [ ] **Step 4: Add the `预览` trigger after the review trigger**

Immediately after the existing review trigger block, add:

```tsx
                        <Show when={reviewTab()}>
                          <Tabs.Trigger value="preview" disabled={!hasPreview()}>
                            <div class="flex items-center gap-1.5">
                              <div>预览</div>
                            </div>
                          </Tabs.Trigger>
                        </Show>
```

- [ ] **Step 5: Add preview tab content that mounts iframe only when active**

Immediately after the review `Tabs.Content`, add:

```tsx
                    <Show when={reviewTab()}>
                      <Tabs.Content value="preview" class="flex flex-col h-full overflow-hidden contain-strict">
                        <Show when={activeTab() === "preview" && props.preview()} keyed>
                          {(preview) => (
                            <iframe
                              class="size-full border-0 bg-background-base"
                              data-slot="session-preview-frame"
                              data-preview-id={preview().id}
                              title={PREVIEW_IFRAME_TITLE}
                              sandbox={PREVIEW_IFRAME_SANDBOX}
                              referrerPolicy={PREVIEW_IFRAME_REFERRER_POLICY}
                              loading={PREVIEW_IFRAME_LOADING}
                              src={preview().url}
                            />
                          )}
                        </Show>
                      </Tabs.Content>
                    </Show>
```

- [ ] **Step 6: Run focused app tests**

Run:

```bash
bun --cwd packages/app test:unit src/pages/session/helpers.test.ts src/pages/session/preview-tab.test.ts
```

Expected: PASS.

---

### Task 5: Prevent repeated Auto Preview starts for the same assistant turn

**Files:**
- Modify: `packages/opencode/src/session/processor.ts:113-132,943-958,1004-1018`

- [ ] **Step 1: Clear turn-local changed files at process start**

In `process`, immediately after setting `ctx.shouldBreak`, add:

```ts
        ctx.changedFiles.clear()
```

This makes every `process()` invocation track only its own file changes.

- [ ] **Step 2: Snapshot and clear changed files before starting Auto Preview**

Replace the completion trigger at `packages/opencode/src/session/processor.ts:945-958` with:

```ts
        const changedFiles = [...ctx.changedFiles]
        ctx.changedFiles.clear()
        if (!ctx.assistantMessage.summary && !ctx.assistantMessage.error && !aborted && changedFiles.length > 0) {
          yield* autoPreview
            .start({
              workspaceRoot: ctx.assistantMessage.path.root,
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.sessionID,
              changedFiles,
              action: "auto",
            })
            .pipe(
              Effect.catchCause((cause) => Effect.logError("auto-preview start failed", { cause: Cause.pretty(cause) })),
              Effect.forkIn(scope),
            )
        }
```

This ensures any later updates to `ctx.changedFiles` cannot reuse the same turn's files to start another build.

- [ ] **Step 3: Run focused backend tests**

Run:

```bash
bun --cwd packages/opencode test test/auto-preview
```

Expected: PASS if the auto-preview test directory has runnable tests. If Bun reports no tests matched, run the broader existing server/session test that covers preview endpoints:

```bash
bun --cwd packages/opencode test test/server/httpapi-session.test.ts
```

Expected: PASS.

---

### Task 6: Typecheck and final focused verification

**Files:**
- No code changes expected.

- [ ] **Step 1: Run app tests**

Run:

```bash
bun --cwd packages/app test:unit src/pages/session/helpers.test.ts src/pages/session/preview-tab.test.ts
```

Expected: PASS.

- [ ] **Step 2: Run UI preview tests**

Run:

```bash
bun --cwd packages/ui test src/components/preview-part.test.tsx
```

Expected: PASS.

- [ ] **Step 3: Run backend focused tests**

Run:

```bash
bun --cwd packages/opencode test test/auto-preview
```

Expected: PASS or no matching tests. If no matching tests, run:

```bash
bun --cwd packages/opencode test test/server/httpapi-session.test.ts
```

Expected: PASS.

- [ ] **Step 4: Run targeted typechecks if time permits**

Run:

```bash
bun --cwd packages/app typecheck
bun --cwd packages/opencode typecheck
```

Expected: PASS. If unrelated existing type errors appear, capture and report the exact output.

---

## Self-Review

- Spec coverage: The plan adds the `预览` tab after `审查`, disables it without a ready safe preview, mounts the iframe only when active, removes chat rendering, and snapshots/clears changed files to avoid repeated Auto Preview starts.
- Placeholder scan: No placeholder tasks remain; every code-changing task includes concrete code or exact replacement snippets.
- Type consistency: `SessionPreview`, `latestReadyPreview`, `preview`, and `hasPreview` names are used consistently across helper, page, and side-panel tasks.
