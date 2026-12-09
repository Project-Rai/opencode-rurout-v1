import { PROVIDER_NAME, PROVIDER_ID } from "./constants.js";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";

export const IMAGE_TOOL_NAME = "generate_image";

// gpt-image renders at high quality take a few minutes; the gateway keeps the
// request open until the image is ready.
export const IMAGE_REQUEST_TIMEOUT_MS = 5 * 60_000;

const SOURCE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

const OUTPUT_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

export interface ImageToolInput {
  prompt: string;
  model: string;
  images?: string[];
  size?: string;
  quality?: string;
  output_path?: string;
}

export interface ImageToolDeps {
  /** Project directory: every source image and the result must stay inside it. */
  directory: string;
  getKey: () => Promise<string>;
  getBaseURL: () => string;
  /** Image-output model IDs available to the active key (from discovery). */
  getModels: () => readonly string[];
  /** Transport for gateway requests (defaults to the global fetch). */
  fetch?: typeof fetch;
  /** Called with the project-relative result path before anything is sent;
   * rejects when the user does not allow the write. */
  authorizeWrite?: (path: string) => Promise<void>;
  now?: () => number;
}

type Content =
  | { type: "text"; text: string }
  | { type: "file"; uri: string; mime: string; name?: string };

export interface ImageToolResult {
  content: Content[];
  metadata: Record<string, unknown>;
}

/** Image models are the discovered models whose output is an image (video
 * models have their own endpoint and are excluded). */
export function imageModelIDs(models: Record<string, { modalities?: { output?: unknown } }>): string[] {
  return Object.entries(models)
    .filter(([, model]) => Array.isArray(model?.modalities?.output) && model.modalities.output.includes("image"))
    .map(([id]) => id);
}

export const IMAGE_TOOL_DESCRIPTION = [
  `Generate a new image, or edit existing project images, with a ${PROVIDER_NAME} image model, and save the result as a file in the project.`,
  "To edit or combine images, pass their paths in `images`; without `images` a new image is generated from the prompt.",
  "The saved image is returned to you so you can check it.",
  `Use an image model of the ${PROVIDER_NAME} provider (for example one whose ID contains \"image\"); an unknown model returns the list of available ones.`,
  "Leave size and quality unset unless the user asks for them: each model has its own defaults and accepted values.",
].join(" ");

class ToolInputError extends Error {}

function fail(message: string): ImageToolResult {
  return { content: [{ type: "text", text: message }], metadata: { error: true } };
}

async function insideProject(root: string, path: string): Promise<string> {
  const absolute = resolve(root, path);
  const rel = relative(root, absolute);
  if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
    throw new ToolInputError(`${path} is outside the project directory.`);
  }
  return absolute;
}

/** Resolves symlinks of the deepest existing ancestor, so a link inside the
 * project cannot point the read or write somewhere else. */
async function checkRealPath(root: string, absolute: string): Promise<void> {
  const realRoot = await realpath(root);
  let probe = absolute;
  for (;;) {
    try {
      const real = await realpath(probe);
      const rel = relative(realRoot, real);
      if (rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
        throw new ToolInputError(`${relative(root, absolute)} resolves outside the project directory.`);
      }
      return;
    } catch (err) {
      if (err instanceof ToolInputError) throw err;
      const parent = dirname(probe);
      if (parent === probe) return;
      probe = parent;
    }
  }
}

export function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "image/webp";
  if (bytes.length >= 6 && String.fromCharCode(...bytes.subarray(0, 4)) === "GIF8") return "image/gif";
  return undefined;
}

function gatewayError(status: number, body: string): string {
  let message = body.trim();
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown };
    const nested = typeof parsed.error === "object" ? parsed.error?.message : parsed.error;
    const text = typeof nested === "string" ? nested : typeof parsed.message === "string" ? parsed.message : undefined;
    if (text) message = text;
  } catch {
    // Not JSON: keep the raw (trimmed) body.
  }
  return `${PROVIDER_NAME} rejected the image request (HTTP ${status})${message ? `: ${message.slice(0, 500)}` : "."}`;
}

async function imageBytes(item: Record<string, unknown>, signal: AbortSignal): Promise<Uint8Array> {
  if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
    return new Uint8Array(Buffer.from(item.b64_json, "base64"));
  }
  if (typeof item.url === "string" && item.url.length > 0) {
    if (item.url.startsWith("data:")) {
      const comma = item.url.indexOf(",");
      return new Uint8Array(Buffer.from(item.url.slice(comma + 1), "base64"));
    }
    const res = await fetch(item.url, { signal });
    if (!res.ok) throw new Error(`could not download the generated image (HTTP ${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  }
  throw new Error("the gateway response holds no image");
}

export async function runImageTool(
  deps: ImageToolDeps,
  input: ImageToolInput,
  signal?: AbortSignal,
): Promise<ImageToolResult> {
  const prompt = typeof input?.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) return fail("prompt is required.");
  const model = typeof input?.model === "string" ? input.model.trim() : "";
  const models = deps.getModels();
  if (models.length === 0) {
    return fail(`No image models are available for the active ${PROVIDER_NAME} key. Connect a key that allows image models with /connect.`);
  }
  if (!models.includes(model)) {
    return fail(`Unknown image model "${model}". Use one of: ${models.join(", ")}.`);
  }
  const key = await deps.getKey();
  if (!key) return fail(`No active ${PROVIDER_NAME} API key. Connect ${PROVIDER_NAME} first with /connect.`);

  const root = deps.directory;
  let sources: { path: string; name: string; mime: string; data: Uint8Array<ArrayBuffer> }[];
  let target: string;
  try {
    sources = [];
    for (const path of input.images ?? []) {
      const absolute = await insideProject(root, path);
      await checkRealPath(root, absolute);
      const mime = SOURCE_MIME[extname(absolute).toLowerCase()];
      if (!mime) throw new ToolInputError(`${path}: only PNG, JPEG and WebP images can be sent to the model.`);
      let data: Uint8Array<ArrayBuffer>;
      try {
        data = new Uint8Array(await readFile(absolute));
      } catch {
        throw new ToolInputError(`${path}: file not found or not readable.`);
      }
      sources.push({ path, name: basename(absolute), mime, data });
    }
    const now = (deps.now ?? Date.now)();
    target = await insideProject(root, input.output_path?.trim() || `${PROVIDER_ID}-image-${now}`);
    await checkRealPath(root, target);
  } catch (err) {
    if (err instanceof ToolInputError) return fail(err.message);
    throw err;
  }
  await deps.authorizeWrite?.(relative(root, target));

  const base = deps.getBaseURL().replace(/\/$/, "");
  const edit = sources.length > 0;
  const timeout = AbortSignal.timeout(IMAGE_REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let body: BodyInit;
  const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  if (edit) {
    const form = new FormData();
    form.set("model", model);
    form.set("prompt", prompt);
    form.set("response_format", "b64_json");
    if (input.size) form.set("size", input.size);
    if (input.quality) form.set("quality", input.quality);
    for (const source of sources) {
      form.append("image[]", new Blob([source.data], { type: source.mime }), source.name);
    }
    body = form;
  } else {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify({
      model,
      prompt,
      response_format: "b64_json",
      ...(input.size ? { size: input.size } : {}),
      ...(input.quality ? { quality: input.quality } : {}),
    });
  }

  let bytes: Uint8Array;
  try {
    const res = await (deps.fetch ?? fetch)(`${base}/images/${edit ? "edits" : "generations"}`, {
      method: "POST",
      headers,
      body,
      signal: requestSignal,
    });
    const text = await res.text();
    if (!res.ok) return fail(gatewayError(res.status, text));
    let parsed: { data?: unknown };
    try {
      parsed = JSON.parse(text) as { data?: unknown };
    } catch {
      return fail(`${PROVIDER_NAME} returned a response that is not JSON.`);
    }
    const item = Array.isArray(parsed.data) ? parsed.data[0] : undefined;
    if (!item || typeof item !== "object") return fail(`${PROVIDER_NAME} returned no image for this request.`);
    bytes = await imageBytes(item as Record<string, unknown>, requestSignal);
  } catch (err) {
    if (timeout.aborted) return fail(`The image request did not finish in ${IMAGE_REQUEST_TIMEOUT_MS / 60_000} minutes.`);
    if (signal?.aborted) return fail("The image request was cancelled.");
    return fail(`Image request failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const mime = sniffImageMime(bytes);
  if (!mime) return fail(`${PROVIDER_NAME} returned data that is not a PNG, JPEG, WebP or GIF image.`);
  const ext = OUTPUT_EXT[mime]!;
  const current = extname(target);
  if (current.toLowerCase() !== ext && !(ext === ".jpg" && current.toLowerCase() === ".jpeg")) {
    target = current ? target.slice(0, -current.length) + ext : target + ext;
    try {
      await checkRealPath(root, target);
    } catch (err) {
      if (err instanceof ToolInputError) return fail(err.message);
      throw err;
    }
  }
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
  const saved = relative(root, target);
  return {
    content: [
      { type: "text", text: `Saved ${edit ? "edited" : "generated"} image to ${saved} (${model}, ${mime}, ${bytes.length} bytes).` },
      { type: "file", uri: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`, mime, name: basename(target) },
    ],
    metadata: { path: saved, model, mime, bytes: bytes.length },
  };
}
