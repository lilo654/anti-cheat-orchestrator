# Third-party notices

The phone UI and the approval decisions reuse ideas and a small amount of structure from [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness), MIT License, commit `5cbf6b8d614020bb10f4c1343b0f26c61a40767f`.

```
Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Adapted from the harness

These files are not a drop-in copy. The harness web app boots `@deepseek-ai/dsh-client-web` and cordis; that stack is not included.

| Harness file | What was reused here |
| --- | --- |
| `docs/subsystems/approval.md` | Outcome vocabulary, one-shot grant, fail-closed answerers, `never` before any answerer, audit pair, model does not see the card |
| `packages/interaction/user-approval/src/types.ts` | `allowed-once` / `rejected` / `cancelled`, and the `approval/asked` + `approval/decided` event fields |
| `packages/interaction/user-approval/src/index.ts` | `decide()`: abort, then `never`, then the answerer; unknown outcomes fail closed |
| `packages/interaction/user-questions/src/timed-wait.ts` | A pending question has a deadline; when the last browser stream drops, the wait fails closed |
| `packages/client/ui-approval/src/client/ApprovalCard.tsx` | Card reset per request, Enter allows, Escape rejects |
| `packages/client/ui-approval/src/client/ApprovalPanel.tsx` | Allow calls `allowed-once`, Reject calls `rejected` |
| `packages/client/ui-approval/src/client/ApprovalPanel.module.css` | Warning strip, body, and a two-button row. Colors and layout are rewritten for a phone |
| `packages/interaction/action-cards/src/types.ts` | Consulted. The session projection was not copied; it depends on harness Session and LLM types |
| `apps/web/package.json` | Vite + React shape for `web/` |

## Written for this orchestrator

`src/approval.ts`, `src/server.ts`, `src/cli.ts` (`serve`), `web/src/App.tsx`, `web/src/main.tsx`, `web/src/styles.css`, and `web/src/ApprovalCard.tsx`. The page is Chinese. It can submit a request, show the event stream and the three-section report, and send approval decisions and plan answers. It cannot mark a subtask verified.
