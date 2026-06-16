# Auto Preview Design

## Summary

OpenCode should automatically build and preview a project after an agent completes a code-generation or code-editing task. The feature is enabled by default, but it only executes commands when OpenCode can safely identify standard build and preview commands. In Web/Desktop clients, the preview appears as an inline chat card with an iframe. TUI clients show status-only fallback text.

The goal is to let users ask for a feature, let the agent write the code, and then see the finished result directly in the conversation without copying a URL or manually running a build.

## Goals

- Trigger after an assistant task completes, not after every file write.
- Run only when the completed task changed files.
- Automatically run the project build when commands are safely detected.
- Start or reuse a local preview server after a successful build.
- Render the preview inline in Web/Desktop chat as a card containing an iframe.
- Show clear status for detection, building, preview startup, success, skipped configuration, and failures.
- Keep the main assistant flow usable even if build or preview fails.
- Allow users to override detection with config.

## Non-goals

- Do not change `opencode generate`; that command remains for OpenAPI/SDK generation.
- Do not trigger on every file-save or watcher event.
- Do not run arbitrary shell commands inferred from model output.
- Do not run install, deploy, publish, docker, or network-exposing commands by default.
- Do not support non-JavaScript project auto-detection in the first version.
- Do not implement screenshot-based or remote-browser microviews in the first version.
- Do not guarantee iframe compatibility for projects that set restrictive CSP or `X-Frame-Options`.
- Do not build a multi-project preview dashboard in the first version.

## Existing Code Context

The CLI command named `generate` is registered in `packages/opencode/src/index.ts` and implemented in `packages/opencode/src/cli/cmd/generate.ts`. It generates OpenAPI JSON and SDK-related artifacts. It is not part of the normal user flow where an agent edits application code.

The relevant lifecycle for auto preview is the session/assistant completion path. The legacy processor sets the assistant message completion time and publishes the final message update in `packages/opencode/src/session/processor.ts`. The Web app renders messages and parts through the timeline and shared message part renderer in `packages/app/src/pages/session/message-timeline.tsx` and `packages/ui/src/components/message-part.tsx`.

The current part renderer has a mapping and registration mechanism, so the preview should be modeled as a new message part type rather than as ad hoc frontend state.

## Architecture

Add an Auto Preview subsystem with five responsibilities:

1. **Session completion hook**
   - Runs after an assistant message completes.
   - Checks whether the assistant turn changed files.
   - Creates or updates a preview message part.
   - Starts the Auto Preview pipeline asynchronously so the assistant text response is not blocked.

2. **Project preview detector**
   - Determines the project root for the current turn.
   - Reads `package.json` and lockfiles.
   - Resolves safe build and preview commands.
   - Produces `needs_config` instead of executing anything when detection is ambiguous.

3. **Build runner**
   - Runs the detected or configured build command.
   - Captures stdout, stderr, exit code, timing, and timeout errors.
   - Updates the preview part as build state changes.

4. **Preview server manager**
   - Starts or reuses a preview server for a project root and preview command.
   - Keeps track of process lifecycle, port, URL, logs, and readiness.
   - Reuses an existing server when possible to avoid spawning many processes.

5. **Frontend preview card**
   - Renders the preview part in Web/Desktop chat.
   - Shows an inline iframe when ready.
   - Shows status, logs, and actions for non-ready states.
   - Provides TUI fallback status without embedding a preview.

## Data Flow

```text
User asks for a feature
  ↓
Agent edits files and finishes the assistant turn
  ↓
Session completion hook runs Auto Preview
  ↓
Preview part created: detecting
  ↓
Project detector resolves root and commands
  ↓
Preview part updated: building
  ↓
Build runner executes build
  ↓
Preview part updated: starting
  ↓
Preview server manager starts or reuses preview server
  ↓
Preview part updated: ready + url
  ↓
Web/Desktop renders inline iframe preview card
```

## Triggering Rules

Auto Preview runs when all of the following are true:

- `auto_preview.enabled` is true. The default is true.
- An assistant message has completed successfully.
- The assistant turn changed files.
- The turn was not cancelled or interrupted.
- The project can be safely identified, or the user supplied explicit config.

Auto Preview does not run when there are no file changes. The first version should usually avoid rendering a card for the no-change case because that would create noise in normal conversations.

## Duplicate and Concurrency Rules

Each assistant message can have at most one automatic preview run.

The preview run identity is based on:

- `sessionID`
- `messageID`
- `projectRoot`

If the user clicks “rebuild”, OpenCode updates the existing preview part instead of inserting a new card.

For a single `projectRoot`, only one build should run at a time. The first version uses latest-wins behavior:

- If a new assistant turn completes while an older build is still running for the same root, cancel the older build.
- Mark the older preview part as `superseded`.
- Start the build for the latest assistant message.

Preview servers are keyed by `projectRoot` and `previewCommand`. If a matching preview server already exists, reuse it after a successful rebuild. Restart it only when necessary.

## Configuration

Add an `auto_preview` config section:

```json
{
  "auto_preview": {
    "enabled": true,
    "root": "packages/app",
    "build": "bun run build",
    "preview": "bun run preview",
    "url": "http://localhost:4173"
  }
}
```

Initial fields:

- `enabled?: boolean`
- `root?: string`
- `build?: string`
- `preview?: string`
- `url?: string`

The first version supports one project configuration. Multi-project arrays can be added later if needed.

## Project Detection

The first version targets JavaScript package projects.

Detection steps:

1. If `auto_preview.root` is configured, resolve it relative to the workspace.
2. Otherwise, infer the root from changed file paths:
   - Prefer the package directory containing most changed files.
   - Fall back to workspace root if no package directory is clear.
3. Find `package.json` at the selected root.
4. Read `scripts`.
5. Require a `build` script unless config supplies `build`.
6. Resolve preview command from config or safe scripts.

Safe preview script selection:

- Prefer a `preview` script.
- For known frameworks, allow standard preview/start scripts after build:
  - Vite/Astro-style package with `preview`.
  - Next-style package with `start` only when the package is recognized as Next.
- If no safe script is found, use `needs_config` and do not run a command.

Package manager selection is based on lockfiles and package metadata:

- `bun.lock` or `bun.lockb`: `bun run <script>`
- `pnpm-lock.yaml`: `pnpm run <script>`
- `yarn.lock`: `yarn <script>`
- `package-lock.json`: `npm run <script>`

Commands from config take precedence over detected commands.

## Preview URL Resolution

Resolve the preview URL in this order:

1. `auto_preview.url` if configured.
2. A URL parsed from preview process output.
3. Known framework defaults:
   - Vite preview: `http://localhost:4173`
   - Astro preview: `http://localhost:4321`
   - Next start: `http://localhost:3000`
4. If URL cannot be determined, update the part to `preview_failed` or a URL-unknown state with guidance to configure `url`.

Preview servers should bind to `127.0.0.1` by default when the underlying command supports host arguments. They should not expose themselves to the LAN by default.

## Preview Part Schema

Add a preview message part type with fields like:

```ts
{
  type: "preview",
  id: string,
  sessionID: string,
  messageID: string,
  status:
    | "detecting"
    | "building"
    | "starting"
    | "ready"
    | "needs_config"
    | "build_failed"
    | "preview_failed"
    | "superseded",
  projectRoot: string,
  buildCommand?: string,
  previewCommand?: string,
  url?: string,
  logs?: {
    build?: string,
    preview?: string
  },
  error?: {
    message: string,
    exitCode?: number
  },
  time: {
    created: number,
    updated: number,
    completed?: number
  }
}
```

Persist enough information for the frontend to re-render cards after reconnects or refreshes. Large logs may be truncated in the part and stored separately if existing storage conventions require it.

## Frontend UI

The Web/Desktop chat timeline renders a new inline preview card for `preview` parts.

States:

- `detecting`: show project detection spinner and root.
- `building`: show build command, spinner, elapsed time, and expandable log summary.
- `starting`: show preview command and startup spinner.
- `ready`: show iframe, root, build timing, and actions.
- `needs_config`: show why detection failed and a config snippet.
- `build_failed`: show exit code, log tail, and rebuild action.
- `preview_failed`: show preview startup error and restart action.
- `superseded`: show compact “superseded by newer change” state.

Ready-state iframe:

```tsx
<iframe
  src={part.url}
  sandbox="allow-scripts allow-forms allow-same-origin"
  referrerPolicy="no-referrer"
  loading="lazy"
/>
```

Do not include these sandbox permissions in the first version:

- `allow-top-navigation`
- `allow-popups`
- `allow-downloads`

Actions:

- Refresh iframe without rebuilding.
- Rebuild the current preview run.
- Restart preview server.
- Open externally as a secondary action.
- Expand/collapse logs.

Default layout:

- The newest ready preview card is expanded.
- Historical ready cards are collapsed.
- Default iframe height is around 480px, with an expand/full-height option.

## TUI Behavior

The TUI does not embed an iframe. It should render a compact text fallback:

```text
Auto Preview
✓ Build passed
Preview ready in Web/Desktop UI
```

Errors and `needs_config` should be visible in TUI as text summaries. URLs may appear in details/debug output, but the primary product experience is the Web/Desktop inline card.

## Error Handling

Auto Preview failures must not break the main assistant response.

### Detection failure

- Do not execute commands.
- Render `needs_config`.
- Show the detected root and a config snippet.

### Build failure

- Render `build_failed`.
- Show exit code, duration, and log tail.
- Keep full logs available if feasible.
- Provide rebuild action.

### Preview failure

- Render `preview_failed`.
- Show preview command and log tail.
- If URL cannot be resolved, explain that `auto_preview.url` can fix it.
- Provide restart/rebuild actions.

### iframe failure

- Keep preview run as ready if the server is running.
- Show an iframe-area error with refresh and external-open actions.
- If CSP or `X-Frame-Options` prevents embedding, tell the user the project must allow embedding or use external open.

### Superseded run

- Cancel older build when a newer build starts for the same root.
- Mark the older card `superseded`.
- Collapse superseded cards by default.

## Security

- Execute only detected package scripts or explicit user config.
- Do not run install/deploy/publish/docker commands automatically.
- Do not execute shell commands generated by the model for this feature.
- Route build/preview process execution through the same permission and process primitives used elsewhere when possible.
- Bind preview servers to localhost by default.
- Sandbox the iframe and avoid top-navigation, popups, and downloads in the first version.
- Treat preview page content as untrusted local content.

## Testing Strategy

### Backend unit tests

Cover:

- Config parsing defaults.
- Package manager detection.
- `package.json` script resolution.
- Monorepo root inference from changed paths.
- `needs_config` behavior.
- Preview URL parsing.
- State transitions for success, build failure, preview failure, and superseded runs.

### Backend integration tests

Use fixture projects:

- Vite-style project with `build` and `preview`.
- Project with `build` but no safe preview script.
- Project with failing build.
- Monorepo with multiple package roots.

Verify:

- Assistant completion with file changes creates a preview part.
- Build success updates the part to `ready`.
- Build failure updates the part to `build_failed`.
- Missing safe commands produce `needs_config` and do not execute shell.
- Latest-wins cancels or supersedes older runs.

### Frontend tests

Cover:

- Rendering each preview state.
- iframe sandbox and referrer policy attributes.
- Log expand/collapse.
- iframe refresh behavior.
- Rebuild/restart actions dispatching the expected API call.
- Historical preview cards collapsing when a newer ready card exists.

### Manual verification

Use `packages/app` as a real Web project:

1. Modify a UI file through an agent task.
2. Let the assistant complete.
3. Confirm an Auto Preview card appears.
4. Confirm build runs.
5. Confirm preview server starts.
6. Confirm the iframe renders the page.
7. Make a second change and confirm the older card is superseded.

## Rollout Plan

Implement in phases:

1. Config and project detection.
2. Preview part schema and run manager.
3. Session completion hook and changed-file detection.
4. Build and preview process management.
5. Web/Desktop preview card and TUI fallback.
6. Tests and manual verification.

## Open Implementation Notes

- Prefer placing the core lifecycle and process management behind a small service boundary so later V2/core session code can reuse it.
- Use existing message-part update mechanisms instead of creating frontend-only state.
- Reuse existing process execution primitives when possible so cancellation, output caps, and permissions behave consistently.
- Keep the first version single-project per run. Multi-project preview can be added after the basic path is stable.
