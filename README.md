# RuRout for OpenCode 1.x

OpenCode **1.x** provider plugin for [RuRout](https://rurout.ru) — your gateway key becomes a first-class provider in `/models`.

> For OpenCode **2.x** see [opencode-rurout-v2](https://github.com/RuRout/opencode-rurout-v2).

## What the client gets

- New `RuRout` provider in the OpenCode model picker, next to the built-ins.
- Model list discovered live from `GET /v1/models` with the active key — each client sees exactly the models that key allows.
- The provider label includes the admin-given key name from `GET /v1/sub2api/billing` (e.g. `RuRout Germes`). Model names from the server are kept unchanged.
- `/connect rurout` stores the key in OpenCode's auth system.
- Every invocation of the V1 `config` hook fetches current metadata and replaces the model list, including removing models unavailable to the key. V1 caches configuration: restart OpenCode after changes to keys, models, prices or limits. There is no background config-write/reload loop. Stale `~/.cache/opencode-rurout/models-*.json` files are deleted on startup.

## Install (OpenCode 1.x only)

### Windows (PowerShell)

The intended one-line installer command for the standalone V1 release is:

```powershell
& ([scriptblock]::Create((New-Object Net.WebClient).DownloadString('https://rurout.ru/install.ps1'))) -Cli opencode1
```

This command is the installer integration target, not a claim that this source
revision or its archive is already published. Native Windows loading and live
model requests have not been verified by the bundle checks. A real V1 loader
smoke test and publication of the matching archive/installer are separate release
steps.

The installer uses this layout inside the OpenCode config directory:

```text
plugins/
  rurout-connect.js             # export { default } from './rurout-connect/index.js';
  rurout-connect/
    index.js                   # standalone ESM bundle
    package.json               # type: module; no dependencies
```

V1 auto-loads `plugins/*.{js,ts}`, not nested directories. The top-level wrapper
is therefore required; the nested bundle is not a second plugin entrypoint.
`@opencode-ai/plugin/tool` and Zod are bundled into `index.js`: installation does
not require npm/Bun to resolve those packages or install plugin dependencies.
This does not change OpenCode's own provider SDK requirements.

### macOS / Linux (archive only)

Status: **under verification**. The shell installer (`install.sh --cli opencode1`)
is not supported yet. Release archives are available for manual testing; use
the layout above rather than unpacking only into a nested directory:

```sh
curl -fsSLO https://rurout.ru/downloads/connect/rurout-opencode-v1-<version>.tar.gz
curl -fsSL https://rurout.ru/downloads/connect/SHA256SUMS | grep rurout-opencode-v1
shasum -a 256 rurout-opencode-v1-<version>.tar.gz   # must match the line above
```

No npm package is published. The future shell installation command is
`curl -fsSL https://rurout.ru/install.sh | sh -s -- --cli opencode1`; it is not
currently an installation method for V1.

Once the plugin is loaded, inside OpenCode:

```
/connect
```

Select `rurout`, paste the gateway API key. Restart OpenCode, then `/models` → pick a `rurout/*` model.

Environment alternative (servers / CI):

```sh
export RUROUT_API_KEY=sk-...
opencode
```

Credential precedence for discovery, provider requests and the image tool is:
provider `options.apiKey` (also accepted: `api_key`, `key`, `token`), then stored
`rurout` auth with `type: "api"`, then `RUROUT_API_KEY`. The read-only stored-auth
adapter reads `OPENCODE_AUTH_CONTENT` when set; otherwise it reads
`$XDG_DATA_HOME/opencode/auth.json`, or `~/.local/share/opencode/auth.json` when
`XDG_DATA_HOME` is unset/not absolute. It does not import OpenCode globals, write
auth files or log credentials. Restart after `/connect` or credential changes.

## Custom gateway address

```sh
export RUROUT_BASE_URL=https://rurout.ru/v1
```

By default the plugin uses the domains in this order: `https://rurout.com/v1`
(primary), `https://rurout.ru/v1`, `https://rurout.online/v1` (reserves, same
gateway). Existing installations using `https://rurout.online:9443/v1` may keep
it via `RUROUT_BASE_URL`. An explicit address (`RUROUT_BASE_URL` or a provider
`baseURL` that is not one of the default domains) is used as-is, without
failover.

### Failover between domains

- **Discovery** (every `config` hook run) tries the domains in order and the
  provider starts on the first one that answers.
- **Requests** go through a fetch wrapper that the `auth` loader hands to the
  provider (so it is active when the key is stored with `/connect rurout`).
  The wrapper remembers the working domain: if the current one stops being
  reachable in the middle of a session, the next request moves to the next
  domain without restarting OpenCode. The image tool uses the same wrapper.
- **A request is replayed on another domain only if it provably never left
  this machine**: DNS failure (`ENOTFOUND`, `EAI_AGAIN`), connection refused or
  unreachable, connect timeout, TLS handshake or certificate failure. Requests
  are billed, so everything else is returned as-is and never replayed: any HTTP
  answer (including 4xx/5xx), a connection reset or timeout after the request
  may have been sent, a request with a streamed body, and a cancellation by the
  user. Such a failure only marks the domain as suspect, so the *next* request
  starts on another domain.
- A failed domain is tried last for 5 minutes, then the primary order resumes;
  a successful answer clears the mark immediately. Each request makes at most
  one attempt per domain, with no sleeps or retry loops.
- With the key supplied only through `RUROUT_API_KEY` or provider options (no
  `/connect`), OpenCode does not call the `auth` loader, so only discovery
  fails over; store the key with `/connect rurout` for request failover.

## Images: the `generate_image` tool

The plugin adds a `generate_image` tool to OpenCode. Ask the agent to draw something, or to change an image in the project ("make the background of assets/logo.png transparent"), and it calls the tool:

- Without `images` the tool generates a new image (`POST /v1/images/generations`). With `images` — project paths of PNG, JPEG or WebP files — it edits or combines them (`POST /v1/images/edits`, multipart `image[]`).
- `model` must be an image model of the active key, i.e. a model whose `output_modalities` from `GET /v1/models` include `image` (for example `gpt-image-2` or `grok-imagine-image`). An unknown model is refused before any request, with the list of available ones. Video models are not offered: they use `/v1/videos/generations`.
- `size` and `quality` are sent only when the agent sets them; otherwise each model uses its own defaults.
- The result is saved inside the project (`output_path`, default `rurout-image-<timestamp>`); the extension follows the format the model actually returned. Paths outside the project, including through symlinks, are refused.
- The saved image is returned to the model as an attachment, so the agent can look at the result and iterate.
- Images are billed like any other image request with your key. The request waits up to 5 minutes.
- Before the request the tool asks for the `edit` permission on the result path, like OpenCode's own write tool; nothing is sent if the write is refused. Requests use the same domain failover as chat.

## How it works

The v1 `config` hook registers the `rurout` provider with `@ai-sdk/openai-compatible`, fetches `GET /v1/models` with the active key, preserves the exact IDs returned by the gateway, and fills in context/pricing metadata. The `auth` hook adds `/connect rurout`.

### API-first metadata, per-field fallback

The inventory and request IDs come **only** from `/v1/models`: no catalog entries
are added and no preview/thinking/tier/date variants are collapsed. Nonempty
`display_name`, then `name`, are authoritative and preserved verbatim. Only when
both are absent/invalid does the existing ID-based display-label fallback apply.
The billing key label affects the provider label, never the model name.

Each valid API field overrides its fallback independently, even for new model
IDs. The existing local table and capability heuristics remain secondary for
missing, null or invalid fields; a partially described model is not excluded.
Supported fields are:

- `context_window`, `max_input_tokens`, `max_output_tokens`: positive safe integer
  token counts. Usual context aliases `context_length`, `max_context_length` and
  `limit.context/input/output` are also accepted. Input is omitted if unknown;
  input/output ceilings above the context are clamped to it. A valid context is
  not replaced by a guessed family-specific window.
- `reasoning`, `supports_tools`: booleans, including explicit `false`.
- `input_modalities`, `output_modalities`: arrays of `text`, `image`, `audio`,
  `video`, `pdf`; explicit empty arrays are respected. Attachment capability is
  derived from non-text input modalities.
- `supported_reasoning_levels`: nonempty strings in an array, mapped to V1
  `reasoningEffort` variants when reasoning is enabled; an empty array disables
  V1's default low/medium/high variants. Variant metadata never rewrites IDs.
- `pricing: { currency: "USD", unit: "per_token", input_price, output_price,
  cache_read_price, cache_write_price }`: each price must be a finite nonnegative
  number. Valid values are multiplied by 1,000,000 for OpenCode's USD-per-million
  costs. Zero is preserved. Missing prices fall back individually. Other
  currencies, missing/unknown units, alternate `cost` objects and numeric strings
  are not guessed or converted.

Metadata is kept in memory, not written back into `opencode.json`. This plugin
does not add auto-compaction logic; OpenCode uses the supplied model limits.

## Build the release archive

```sh
npm ci && npm run build
npm run release:pack   # writes release/rurout-opencode-v1-<version>.tar.gz and prints its sha256
npm run release:test   # packs twice, checks sha256, imports an isolated installation
```

The archive is deterministic (sorted names, fixed mtime/owner/mode, `gzip -n`):
the same commit and toolchain always give the same sha256. It holds
only the standalone `dist/index.js` bundle and a minimal `package.json` with no
runtime dependencies. The build runs TypeScript first (including declarations
and the separate modules used by unit tests), then esbuild replaces
`dist/index.js` with an ESM bundle targeting Node 20. Node builtins stay external.
Declarations, other compiled modules and build metadata are not shipped.

`release:test` also checks that the bundle includes the tool helper and Zod and
has no external imports other than Node builtins. It extracts the archive
outside the repository, adds the auto-loader wrapper, rejects external package
resolution and imports the plugin with only a default function export. The
offline check exercises tool schema construction without making gateway/model
requests; it is not a live Windows or OpenCode loader test.
