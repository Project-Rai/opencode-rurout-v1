import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = await mkdtemp(join(tmpdir(), "rurout-v1-image-test-"));
const previousHome = process.env.HOME;
const previousTmp = process.env.TMPDIR;
process.env.HOME = home;
process.env.TMPDIR = home;
const { default: ruroutPlugin } = await import("../dist/index.js");
const { imageModelIDs, runImageTool } = await import("../dist/image-tool.js");
const realFetch = globalThis.fetch;
const previousKey = process.env.RUROUT_API_KEY;
const previousBase = process.env.RUROUT_BASE_URL;

afterEach(() => {
  globalThis.fetch = realFetch;
  if (previousKey === undefined) delete process.env.RUROUT_API_KEY;
  else process.env.RUROUT_API_KEY = previousKey;
  if (previousBase === undefined) delete process.env.RUROUT_BASE_URL;
  else process.env.RUROUT_BASE_URL = previousBase;
});

after(async () => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmp;
  await rm(home, { recursive: true, force: true });
});

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const JPEG = Buffer.from("ffd8ffe000104a464946", "hex");

async function project() {
  return mkdtemp(join(home, "project-"));
}

function deps(directory, models = ["gpt-image-2", "grok-imagine-image"]) {
  return {
    directory,
    getKey: async () => "image-test-key",
    getBaseURL: () => "https://images.invalid/v1/",
    getModels: () => models,
    now: () => 1700000000000,
  };
}

function imageResponse(bytes) {
  return new Response(JSON.stringify({ data: [{ b64_json: bytes.toString("base64") }] }));
}

test("generation sends only the given options and saves the image in the project", async () => {
  const dir = await project();
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return imageResponse(PNG);
  };
  const result = await runImageTool(deps(dir), { prompt: "a lighthouse", model: "grok-imagine-image" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://images.invalid/v1/images/generations");
  assert.equal(calls[0].init.headers.Authorization, "Bearer image-test-key");
  // Regression: size=1024x1024 and quality=auto were always sent, which
  // models with other accepted values rejected.
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    model: "grok-imagine-image",
    prompt: "a lighthouse",
    response_format: "b64_json",
  });
  assert.equal(result.metadata.error, undefined);
  assert.equal(result.metadata.path, "rurout-image-1700000000000.png");
  assert.deepEqual(await readFile(join(dir, "rurout-image-1700000000000.png")), PNG);
  const file = result.content.find((part) => part.type === "file");
  assert.equal(file.mime, "image/png");
  assert.equal(file.uri, `data:image/png;base64,${PNG.toString("base64")}`);
});

test("size and quality are forwarded when the agent sets them", async () => {
  const dir = await project();
  let body;
  globalThis.fetch = async (_url, init) => {
    body = JSON.parse(init.body);
    return imageResponse(PNG);
  };
  await runImageTool(deps(dir), { prompt: "x", model: "gpt-image-2", size: "1536x1024", quality: "high", output_path: "art/hero.png" });
  assert.equal(body.size, "1536x1024");
  assert.equal(body.quality, "high");
  assert.deepEqual(await readFile(join(dir, "art", "hero.png")), PNG);
});

test("edits upload the project images as image[] parts", async () => {
  const dir = await project();
  await mkdir(join(dir, "assets"));
  await writeFile(join(dir, "assets", "logo.png"), PNG);
  await writeFile(join(dir, "photo.jpg"), JPEG);
  let request;
  globalThis.fetch = async (url, init) => {
    request = { url, form: init.body, headers: init.headers };
    return imageResponse(PNG);
  };
  const result = await runImageTool(deps(dir), {
    prompt: "put the logo on the photo",
    model: "gpt-image-2",
    images: ["assets/logo.png", "photo.jpg"],
    output_path: "out.png",
  });
  assert.equal(result.metadata.error, undefined);
  assert.equal(request.url, "https://images.invalid/v1/images/edits");
  assert.equal(request.headers["Content-Type"], undefined);
  assert.equal(request.form.get("model"), "gpt-image-2");
  assert.equal(request.form.get("prompt"), "put the logo on the photo");
  assert.equal(request.form.get("response_format"), "b64_json");
  assert.equal(request.form.get("size"), null);
  const parts = request.form.getAll("image[]");
  assert.deepEqual(parts.map((p) => [p.name, p.type]), [["logo.png", "image/png"], ["photo.jpg", "image/jpeg"]]);
  assert.deepEqual(Buffer.from(await parts[1].arrayBuffer()), JPEG);
  assert.match(result.content[0].text, /edited image to out\.png/);
});

test("unknown or missing models fail before any request and list the choices", async () => {
  const dir = await project();
  let calls = 0;
  globalThis.fetch = async () => { calls++; return imageResponse(PNG); };
  const unknown = await runImageTool(deps(dir), { prompt: "x", model: "dall-e-3" });
  assert.equal(unknown.metadata.error, true);
  assert.match(unknown.content[0].text, /Use one of: gpt-image-2, grok-imagine-image/);
  const none = await runImageTool(deps(dir, []), { prompt: "x", model: "gpt-image-2" });
  assert.equal(none.metadata.error, true);
  assert.match(none.content[0].text, /No image models/);
  assert.equal(calls, 0);
});

test("paths outside the project are refused for sources and results", async () => {
  const dir = await project();
  const outside = await project();
  await writeFile(join(outside, "secret.png"), PNG);
  await symlink(outside, join(dir, "link"));
  let calls = 0;
  globalThis.fetch = async () => { calls++; return imageResponse(PNG); };
  for (const input of [
    { images: ["../secret.png"] },
    { images: [join(outside, "secret.png")] },
    { images: ["link/secret.png"] },
    { output_path: "../escape.png" },
    { output_path: "link/escape.png" },
    { images: ["notes.txt"] },
  ]) {
    const result = await runImageTool(deps(dir), { prompt: "x", model: "gpt-image-2", ...input });
    assert.equal(result.metadata.error, true, JSON.stringify(input));
  }
  assert.equal(calls, 0);
});

test("the file extension follows the format the model returned", async () => {
  const dir = await project();
  globalThis.fetch = async () => imageResponse(JPEG);
  const result = await runImageTool(deps(dir), { prompt: "x", model: "gpt-image-2", output_path: "cover.png" });
  assert.equal(result.metadata.path, "cover.jpg");
  assert.equal(result.metadata.mime, "image/jpeg");
  assert.deepEqual(await readFile(join(dir, "cover.jpg")), JPEG);
});

test("gateway errors are reported with their message", async () => {
  const dir = await project();
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "insufficient balance" } }), { status: 402 });
  const result = await runImageTool(deps(dir), { prompt: "x", model: "gpt-image-2" });
  assert.equal(result.metadata.error, true);
  assert.equal(result.content[0].text, "RuRout rejected the image request (HTTP 402): insufficient balance");
});

test("image model IDs come from the image output modality only", () => {
  assert.deepEqual(imageModelIDs({
    "gpt-image-2": { modalities: { output: ["image"] } },
    "grok-imagine-video": { modalities: { output: ["video"] } },
    "claude-sonnet-5-5": { modalities: { output: ["text"] } },
    "grok-imagine-image": { modalities: { output: ["image"] } },
  }), ["gpt-image-2", "grok-imagine-image"]);
});

async function boot(dir) {
  process.env.RUROUT_API_KEY = "plugin-image-key";
  process.env.RUROUT_BASE_URL = "https://images.invalid/v1";
  delete process.env.OPENCODE_AUTH_CONTENT;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push(String(url));
    if (String(url).endsWith("/models")) {
      return Response.json({ data: [
        { id: "claude-sonnet-5-5", output_modalities: ["text"] },
        { id: "gpt-image-2", output_modalities: ["image"] },
        { id: "grok-imagine-video", output_modalities: ["video"] },
      ] });
    }
    if (String(url).endsWith("/billing")) return new Response("{}", { status: 404 });
    return imageResponse(PNG);
  };
  const hooks = await ruroutPlugin({ directory: dir, client: { app: { log: async () => {} } } });
  await hooks.config({ provider: {} });
  return { tool: hooks.tool.generate_image, requests };
}

function context(dir, asks, allow = true) {
  return {
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    ask: async (request) => {
      asks.push(request);
      if (!allow) throw new Error("permission rejected");
    },
  };
}

test("the plugin tool asks for edit permission and attaches the saved image", async () => {
  const dir = await project();
  const { tool, requests } = await boot(dir);
  const asks = [];
  const result = await tool.execute({ prompt: "x", model: "gpt-image-2", output_path: "art/out.png" }, context(dir, asks));
  assert.deepEqual(asks.map((a) => [a.permission, a.patterns]), [["edit", ["art/out.png"]]]);
  assert.equal(requests.at(-1), "https://images.invalid/v1/images/generations");
  assert.equal(result.title, "art/out.png");
  assert.deepEqual(result.attachments, [{ type: "file", mime: "image/png", url: `data:image/png;base64,${PNG.toString("base64")}`, filename: "out.png" }]);
  assert.deepEqual(await readFile(join(dir, "art", "out.png")), PNG);
});

test("the plugin tool sends nothing when the write is refused, and throws tool errors", async () => {
  const dir = await project();
  const { tool, requests } = await boot(dir);
  const before = requests.length;
  await assert.rejects(tool.execute({ prompt: "x", model: "gpt-image-2" }, context(dir, [], false)), /permission rejected/);
  await assert.rejects(tool.execute({ prompt: "x", model: "grok-imagine-video" }, context(dir, [])), /Use one of: gpt-image-2/);
  assert.equal(requests.length, before);
});
