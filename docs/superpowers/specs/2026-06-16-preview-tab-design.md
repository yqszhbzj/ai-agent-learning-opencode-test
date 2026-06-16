# Preview Tab Migration Design

## Summary

Move the Auto Preview iframe experience out of the chat timeline and into the session side panel as a dedicated `预览` tab. The tab appears immediately after the existing `审查` tab. It is only clickable after an assistant task has completed, Auto Preview has run the project build successfully, and a safe local preview URL is available.

The backend continues to use preview message parts as the durable session state for build and preview status. The frontend consumes the latest preview part for the current session and renders the iframe only when the user activates the new side-panel tab.

## Goals

- Add a `预览` tab after the `审查` tab in the session side panel.
- Render the preview through an iframe only after the user clicks the `预览` tab.
- Keep the `预览` tab disabled until the task has completed and the build has produced a ready preview URL.
- Stop rendering preview iframes in the chat timeline.
- Fix repeated build/render behavior so Auto Preview runs once per completed assistant turn with file changes, not repeatedly during intermediate updates.

## Non-goals

- Do not add a new preview dashboard.
- Do not redesign Auto Preview project detection or command selection.
- Do not add remote or non-local preview URL support.
- Do not remove backend preview message parts; they remain the source of preview state.

## Architecture

### Backend lifecycle

The session processor keeps tracking files changed during the current assistant turn. When the assistant turn finishes successfully, it takes a snapshot of the current turn's changed files and starts one Auto Preview run if the snapshot is non-empty. The processor must not trigger Auto Preview from intermediate tool or part updates.

After scheduling the preview run for the finished turn, the changed-file state for that turn is no longer reused for future triggers. This prevents subsequent message/part updates from launching another build for the same changes.

### Frontend state

The app frontend reads preview message parts from the current session and derives the latest preview state. A preview is considered activatable only when:

- The latest preview part has `status === "ready"`.
- It has a URL.
- The URL passes the same local-loopback safety check used by the existing preview component.

The side panel receives or derives this activatable preview state and uses it to control the `预览` tab.

### Side panel UI

In `packages/app/src/pages/session/session-side-panel.tsx`, add a `preview` tab immediately after the existing `review` trigger.

The trigger label is `预览`. When no ready preview exists, the tab is disabled and cannot become active. When a ready preview exists, clicking the tab selects `preview` and opens the iframe content.

The iframe is mounted only while `activeTab() === "preview"`. Inactive preview tabs do not keep hidden iframes alive. This avoids repeated iframe reloads and visual flicker.

The iframe uses the established safe attributes:

```tsx
<iframe
  src={previewUrl}
  sandbox="allow-scripts allow-forms allow-same-origin"
  referrerPolicy="no-referrer"
  loading="lazy"
/>
```

### Chat timeline behavior

The chat timeline no longer renders the preview iframe/card. Preview message parts remain in session data so status updates, tests, APIs, and future UI can still consume them. If the current renderer requires an entry for `preview`, it should render nothing for that part in Web/Desktop.

## Error Handling

- If Auto Preview cannot detect a supported project, the `预览` tab remains disabled.
- If the build fails, the `预览` tab remains disabled.
- If the preview server fails or no safe URL is available, the `预览` tab remains disabled.
- If the active preview becomes unavailable while the user is on the `预览` tab, the active tab should fall back to the normal tab selection behavior instead of showing a stale iframe.

## Testing Strategy

### Frontend tests

- The `预览` tab appears after `审查`.
- The `预览` tab is disabled before a ready preview exists.
- Clicking the enabled `预览` tab renders exactly one iframe.
- The iframe is not mounted before the tab is active.
- Chat message rendering does not render a preview iframe/card.

### Backend tests

- A successful assistant turn with changed files schedules one Auto Preview run.
- A turn with no changed files schedules no Auto Preview run.
- Intermediate part/tool updates do not schedule Auto Preview.
- The same completed turn does not schedule repeated builds from the same changed-file set.

## Implementation Notes

Prefer reusing existing preview helpers from `packages/ui/src/components/preview-part.tsx`, especially the URL safety check and iframe constants, rather than duplicating policy strings. Keep the side-panel tab implementation aligned with the existing `review`, `context`, and file tab patterns.
