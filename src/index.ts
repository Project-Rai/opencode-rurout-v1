import type { AuthHook, Config, Hooks, PluginInput } from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin/tool";
import {
  API_KEY_ENV,
  BASE_URL_ENV,
  DEFAULT_BASE_URLS,
  DOMAIN_SUSPECT_MS,
  PROVIDER_ID,
  PROVIDER_NAME,
  SHOW_KEY_LABEL,
} from "./constants.js";
import { createFailover } from "./failover.js";
import { fetchGatewayModelsFrom } from "./discovery.js";
import { purgeLegacyFileCache } from "./cache.js";
import { toV1Models } from "./model.js";
import { normalizeKey, providerApiKey, resolveApiKey } from "./auth.js";
import { IMAGE_TOOL_DESCRIPTION, IMAGE_TOOL_NAME, imageModelIDs, runImageTool } from "./image-tool.js";

interface GatewayOptions {
  baseURL?: string;
}

type AnyRecord = Record<string, any>;

/**
 * An explicit address (plugin option or the configured environment variable) is used as-is, with
 * no failover. Without one, the default domains are tried in order.
 */
function baseURLsFrom(opts: GatewayOptions): string[] {
  const explicit = opts.baseURL ?? process.env[BASE_URL_ENV];
  if (explicit) return [explicit.replace(/\/$/, "")];
  return DEFAULT_BASE_URLS;
}

async function buildModelsForKey(
  input: PluginInput,
  baseURLs: string[],
  apiKey: string,
): Promise<{ models: Record<string, AnyRecord>; keyLabel: string; baseURL: string } | null> {
  let live;
  let baseURL: string;
  try {
    ({ baseURL, models: live } = await fetchGatewayModelsFrom(baseURLs, apiKey));
  } catch (err) {
    await log(
      input,
      "warn",
      `[${PROVIDER_ID}] model discovery failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }

  const keyLabel = SHOW_KEY_LABEL ? await fetchKeyLabel(baseURL, apiKey) : "";
  const models = toV1Models(live);
  return { models, keyLabel, baseURL };
}

async function log(
  input: PluginInput,
  level: "info" | "warn" | "error",
  message: string,
): Promise<void> {
  try {
    await input.client.app.log({ body: { service: PROVIDER_ID, level, message } });
  } catch {
    // Logging is best-effort.
  }
}

async function fetchKeyLabel(baseURL: string, apiKey: string): Promise<string> {
  try {
    const response = await fetch(`${baseURL.replace(/\/$/, "")}/sub2api/billing`, {
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!response.ok) return "";
    const body = (await response.json()) as { key_name?: unknown; group_name?: unknown };
    const keyName = typeof body.key_name === "string" ? body.key_name.trim() : "";
    const groupName = typeof body.group_name === "string" ? body.group_name.trim() : "";
    return sanitizeLabel(keyName || groupName);
  } catch {
    return "";
  }
}

function sanitizeLabel(raw: string): string {
  const cleaned = raw
    .replace(/[^\p{L}\p{N} _-]+/gu, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32);
  if (!cleaned) return "";
  return cleaned
    .split(" ")
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(" ");
}

async function gatewayPlugin(input: PluginInput, rawOpts?: GatewayOptions): Promise<Hooks> {
  const baseURLs = baseURLsFrom(rawOpts ?? {});
  // Follows the address that answered discovery, so the image tool uses the
  // same reachable domain as the provider.
  let baseURL = baseURLs[0];
  // Request-level failover between the default domains (see failover.ts for
  // which errors may move a request). Off for an explicit address, which is
  // used as-is; decided in the config hook once the provider config is known.
  let failoverEnabled = baseURLs === DEFAULT_BASE_URLS;
  const failover = createFailover({
    bases: DEFAULT_BASE_URLS,
    suspectMs: DOMAIN_SUSPECT_MS,
    enabled: () => failoverEnabled,
    onSwitch: (from, to) => void log(input, "info", `[${PROVIDER_ID}] gateway address switched from ${from} to ${to}`),
  });
  // Last key seen by the auth loader (/connect) and by model discovery, so
  // tools authenticate exactly like the provider does.
  let connectedKey = "";
  let discoveryKey = "";
  const activeApiKey = () => discoveryKey || connectedKey || normalizeKey(process.env[API_KEY_ENV]);
  // Image-output models of the discovered inventory, for the image tool.
  let imageModels: string[] = [];
  return {
    async config(config: Config) {
      const root = config as AnyRecord;
      root.provider = root.provider ?? {};
      const existing = (root.provider[PROVIDER_ID] ?? {}) as AnyRecord;
      const options = { ...((existing.options ?? {}) as Record<string, unknown>) };
      // A provider baseURL from the user's config is an explicit address and
      // disables failover. The default domains are not: OpenCode hands the
      // address we set on a previous run back to us, and it must stay free to
      // move to the other default domain.
      const configured =
        typeof options.baseURL === "string" ? options.baseURL.replace(/\/$/, "") : "";
      const candidates =
        configured && !DEFAULT_BASE_URLS.includes(configured) ? [configured] : baseURLs;
      options.baseURL = candidates[0];
      baseURL = candidates[0];
      failoverEnabled = candidates === baseURLs && baseURLs === DEFAULT_BASE_URLS;
      const provider: AnyRecord = {
        ...existing,
        npm: "@ai-sdk/openai-compatible",
        name: existing.name ?? PROVIDER_NAME,
        options,
        models: {},
      };
      root.provider[PROVIDER_ID] = provider;

      await purgeLegacyFileCache((message) => void log(input, "info", message));

      const apiKey = await resolveApiKey(provider);
      discoveryKey = apiKey;
      if (!apiKey) {
        await log(input, "warn", `[${PROVIDER_ID}] no API key yet — run /connect ${PROVIDER_ID}, then restart`);
        return;
      }
      // Keep discovery, chat and tools on the same resolved credential.
      options.apiKey = apiKey;
      const built = await buildModelsForKey(input, candidates, apiKey);
      if (!built) return;
      if (built.baseURL !== options.baseURL) {
        await log(input, "info", `[${PROVIDER_ID}] gateway address switched to ${built.baseURL}`);
      }
      options.baseURL = built.baseURL;
      baseURL = built.baseURL;
      // Domains tried before the reachable one just failed: start requests
      // on the one that answered.
      if (failoverEnabled) failover.noteDiscovery(built.baseURL);
      provider.name = built.keyLabel ? `${PROVIDER_NAME} ${built.keyLabel}` : PROVIDER_NAME;
      provider.models = built.models;
      imageModels = imageModelIDs(built.models);
      await log(input, "info", `[${PROVIDER_ID}] discovered ${Object.keys(built.models).length} models`);
    },

    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: "api",
          label: "API Key",
          prompts: [
            {
              type: "text",
              key: "api_key",
              message: `Enter your ${PROVIDER_NAME} API key:`,
              placeholder: "sk-...",
            },
          ],
          async authorize(inputs) {
            const key = normalizeKey(inputs?.api_key);
            if (!key) return { type: "failed" };
            return { type: "success", key };
          },
        },
      ],
      loader: async (getAuth, provider) => {
        try {
          const auth = await getAuth();
          const key = providerApiKey(provider)
            || (auth?.type === "api" ? normalizeKey(auth.key) : "")
            || normalizeKey(process.env[API_KEY_ENV]);
          if (key) {
            connectedKey = key;
            // `fetch` is the provider's transport hook: requests may move to
            // another default domain, but only when they never left this machine.
            return { apiKey: key, fetch: failover.fetch };
          }
          return {};
        } catch {
          return {};
        }
      },
    } satisfies AuthHook,
    tool: {
      [IMAGE_TOOL_NAME]: tool({
        description: IMAGE_TOOL_DESCRIPTION,
        args: {
          prompt: tool.schema.string().describe("What to draw, or what to change in the given images."),
          model: tool.schema.string().describe(`${PROVIDER_NAME} image model ID.`),
          images: tool.schema.array(tool.schema.string()).optional().describe("Project paths of PNG, JPEG or WebP images to edit or use as references. Omit to generate a new image."),
          size: tool.schema.string().optional().describe("Image size, e.g. 1024x1024, 1536x1024 or 1024x1536 for GPT image models."),
          quality: tool.schema.string().optional().describe("Image quality, e.g. low, medium, high or auto for GPT image models."),
          output_path: tool.schema.string().optional().describe(`Where to save the image, relative to the project. Defaults to ${PROVIDER_ID}-image-<timestamp> in the project root. The extension follows the format the model returned.`),
        },
        async execute(args, context) {
          const result = await runImageTool(
            {
              directory: context.directory,
              getKey: async () => activeApiKey(),
              getBaseURL: () => baseURL,
              getModels: () => imageModels,
              fetch: failover.fetch,
              // Same permission as OpenCode's own write tool.
              authorizeWrite: (path) => context.ask({ permission: "edit", patterns: [path], always: ["*"], metadata: {} }),
            },
            args,
            context.abort,
          );
          const text = result.content.find((part) => part.type === "text")?.text ?? "";
          if (result.metadata.error) throw new Error(text);
          return {
            title: String(result.metadata.path),
            output: text,
            metadata: result.metadata,
            attachments: result.content.flatMap((part) =>
              part.type === "file" ? [{ type: "file" as const, mime: part.mime, url: part.uri, filename: part.name }] : []),
          };
        },
      }),
    },
  };
}

export default gatewayPlugin;
