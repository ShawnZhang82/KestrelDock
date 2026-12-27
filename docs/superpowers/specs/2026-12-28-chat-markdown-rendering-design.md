# Chat Rich Markdown Rendering — Design

**Date**: 2026-12-28
**Operator request**: 对话中的 Markdown 目前都是纯文本显示，要求按主流且效果好的方式优化对话显示。
**Process**: Brainstorming options + 2 clarifying questions presented; operator dismissed dialog without answering and delegated to mainstream default implementation. Proceeding with recommended defaults below (user dismissal/opt-out).

## Current State
- `web/src/components/ConversationStage.tsx:152` renders `<div class="msg-body">{m.content}</div>` for both user and assistant bubbles; `.msg-body` in `shell.css` is `white-space: pre-wrap`, so Markdown markers display literally.
- `package.json` has **zero** Markdown/sanitizer/highlight dependencies (`marked`, `markdown-it`, `dompurify`, `highlight.js`, `mermaid` all absent from `node_modules`).
- Hard security invariant enforced by `tests/unit/dashboard-v3-retire-legacy.test.ts` (in `SECURITY_TEST_FILES`): zero `dangerouslySetInnerHTML` and zero `.innerHTML =` in `web/src`. CSP on `/` is `script-src 'self'` (`DASHBOARD_V3_CSP`).

## Approaches Considered
1. **Zero-dependency pure TS Markdown AST parser → Preact JSX VNode components + pure TS token highlighter (CHOSEN)**: adds zero dependencies, keeps bundle lean, fully offline, renders via Preact auto-escaped text children (no innerHTML anywhere), works under strict CSP, fully unit-testable as pure modules via `ts.transpileModule` + `vm`. Trade-off: custom GFM subset implementation rather than full CommonMark spec — mitigated by covering all mainstream constructs and testing edge cases explicitly.
2. **Add `marked` (+ `highlight.js`) npm dependencies**: stronger CommonMark corner-case parity, but adds runtime/build dependencies, requires HTML-string pipeline or custom lexer renderer anyway, and `highlight.js` is heavy. Rejected for this focused chat improvement.
3. **Mermaid diagram rendering**: requires bundling `mermaid` (multi-MB, lazy-load) and cannot use CDN due to `script-src 'self'` CSP. Operator dismissed the Mermaid clarification; scope excludes Mermaid for now (`mermaid` fenced blocks render cleanly as highlighted code blocks with language tag, so users still see the diagram source nicely formatted).

## Design Decisions (implementer's defaults after dismissal)

- **Assistant bubbles** render `<MarkdownMessage text={m.content} lang={lang} />`; **user bubbles** keep plain text `<div class="msg-body user-plain">{m.content}</div>` (`white-space: pre-wrap`) so users' typed symbols are preserved.
- Assistant `.msg-meta` row gains a subtle right-aligned `复制原文` / `Copy MD` button (`data-copy-markdown`) with 2s `已复制` feedback, using `navigator.clipboard.writeText` with textarea fallback, alongside existing message structure/cards untouched.
- **Pure AST parser** (`web/src/lib/markdown-ast.ts`, zero runtime imports):
  - Block nodes: `heading` (ATX `#`–`######` and Setext `=`/`-`), `paragraph` (soft line breaks → `br` for Chinese chat readability), `code` (backtick/tilde fences, info-string language first token, unclosed fence tolerant to EOF), `blockquote` (recursive blocks), `list` (ordered/unordered, `start` number, nested lists via item recursive blocks, GFM task items `checked?: boolean`), `table` (GFM pipe tables with escaped `\|` support, column-count match on delimiter row, left/center/right alignment, row normalization), `hr` (checked before list so `---` is hr, and disambiguated from Setext underline and table delimiter).
  - Inline nodes: `text` (merges adjacent text, decodes basic entities `&amp; &lt; &gt; &quot;` safely for Preact re-escaping), `br`, `code` (backtick run matching, CommonMark space strip), `strong`, `em`, `del` (recursive children, nested `***both***` works, `_` snake_case word-boundary guard), `link` (label inline children, `title`, URL safety), `image` (`http(s)` or `/` safe src, alt string).
  - URL safety exported as pure `isSafeMarkdownUrl(url, kind)`:
    - Links allow `http:`, `https:`, `mailto:` (case-insensitive after whitespace trim) and same-origin relative paths starting with single `/` (not `//` protocol-relative). Block `javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, obfuscated/control-char prefixes.
    - Images allow `http:`, `https:`, and single-`/` relative paths (no `data:` SVG/HTML vectors — keep `data:` out for strict XSS hygiene).
    - Unsafe links render label children without `<a>` wrapper; unsafe images render alt text. Links render `target="_blank" rel="noopener noreferrer nofollow"`.
  - Bare URL autolinking for `http://` and `https://` at token boundary, trimming trailing Latin/CJK punctuation and unbalanced closing brackets — essential for web-search source URLs.
  - Never throws on malformed input (unclosed `**`, unclosed backtick, broken table, huge text); complexity linear in input size (no nested catastrophic regex).
- **Pure code highlighter** (`web/src/lib/code-highlight.ts`, zero runtime imports):
  - `highlightCode(code, lang): CodeToken[]` returning `{ text, kind? }` spans. **Invariant**: concatenation of all token `text` equals input `code` exactly (tested for every supported language including trailing newlines and unicode).
  - `kind` vocabulary mapped to theme CSS classes: `kw`, `str`, `num`, `com`, `lit`, `fn`, `attr`, `tag`, `op`, `add`, `del`, `hunk`, `meta`.
  - Language families: `diff/patch` (line-level add/del/hunk/meta), `json` (keys/values/numbers/literals), `yaml/yml`, `ts/tsx/js/jsx/typescript/javascript` (strings, template literals, comments, keywords, literals, numbers, function calls), `py/python` (triple quotes, `#` comments, keywords/decorators), `sh/bash/shell/zsh` (`$VAR` variables, `#` comments), `go`, `rust`, `java`, `c/cpp/cc/cxx/h/hpp`, `sql`, `css/scss`, `html/xml` (tags/attributes/strings/comments). Unknown languages return plain unstyled tokens cleanly.
- **Preact renderer** (`web/src/components/MarkdownMessage.tsx`):
  - Uses `createElement`/`h` from `preact` (no JSX runtime import path ambiguity) or `.tsx` JSX compiled by Vite `@preact/preset-vite` — use `.tsx` JSX matching project components (`export function MarkdownMessage`).
  - Code block wrapper `.md-code-block` with header bar (language badge + copy button with copied state, using Preact state) and `<pre><code>{tokens.map(t => t.kind ? <span class={...}>{t.text}</span> : t.text)}</code></pre>`; code copy copies raw `text` (not highlighted spans) via clipboard helper with fallback.
  - Table wrapped in `.md-table-wrap` (`overflow-x: auto`) for narrow screens; `<th>`/`<td>` get `textAlign` from `align`; task list items get `class="md-task-item"` with disabled checkbox and clean alignment (no bullet marker on task items).
  - Memoized parse via `useMemo` on `text` for streaming/re-render performance.
- **CSS styling** (`web/src/styles/tokens.css` + `web/src/styles/shell.css`):
  - Token highlight variables in `tokens.css` via `light-dark(lightVal, darkVal)` so dark/light/auto themes all work automatically.
  - `.md-body` typography overrides `white-space: normal`, comfortable line-height `1.65`, heading sizes/margins (h1/h2 bottom border subtle, h3 accent weight), nested list spacing, inline code pill, blockquote accent left border with soft background, styled bordered tables with header surface and hover row, clean code block surface + mono font, responsive wrapping for long links/code in paragraphs.

## Non-Goals
- No new npm dependencies, no Mermaid rendering (fenced `mermaid` blocks display as syntax-tagged code blocks), no KaTeX/math dependency (LaTeX delimiters stay plain text safely), no raw HTML execution from model text.
- User bubbles unchanged plain text; artifact `.md` preview unchanged in this pass.

## Verification Plan
- Pure unit tests via `ts.transpileModule` + `vm` for AST parser & URL safety & highlighter (zero runtime imports asserted; `vm` context cross-realm arrays compared via host conversion). Add new test file `tests/unit/markdown-rendering.test.js` to `SECURITY_TEST_FILES` (URL sanitization is security-sensitive).
- Run existing `dashboard-v3-retire-legacy` zero-innerHTML guard, full `npm run typecheck`, `npm test`, `npm run test:security`.
- Merge branch to local `main` (no push unless operator asks), clean build, restart local 8787 `kdk web`, send disposable real chat to `general-assistant` asking for rich Markdown sample (heading, table, ts code, diff block, task list, quote, link), verify DOM structure via Chrome CDP and screenshot inspection, then delete test thread and confirm pre-existing user thread unchanged.
