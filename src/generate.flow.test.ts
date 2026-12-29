import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import sharp from "sharp";
import { __resetConfigCache } from "./config.js";
import { generateImage } from "./generate.js";
import { __resetTracker, getSessionStats } from "./tracker.js";

// Runs generateImage end to end against a stand-in for Google's API on this computer: the real
// SDK builds and sends the request, and the real code saves the files. No key, network or cost.

let server: ReturnType<typeof Bun.serve>;
let dir: string;
let input: string;
let sent: { path: string; body: any };
let reply: { parts: unknown[]; usage?: Record<string, unknown> };
const savedEnv: Record<string, string | undefined> = {};
const ENV = ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL", "OUTPUT_DIR", "MAX_COST_PER_HOUR"];

const picture = async (background: { r: number; g: number; b: number; alpha: number }) =>
  (await sharp({ create: { width: 8, height: 8, channels: 4, background } }).png().toBuffer()).toString("base64");
const asPart = (data: string, extra = {}) => ({ inlineData: { mimeType: "image/png", data }, ...extra });

beforeAll(async () => {
  for (const key of ENV) savedEnv[key] = process.env[key];
  dir = mkdtempSync(join(tmpdir(), "gim-flow-"));
  input = join(dir, "input.png");
  writeFileSync(input, Buffer.from(await picture({ r: 1, g: 2, b: 3, alpha: 1 }), "base64"));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      sent = { path: new URL(req.url).pathname, body: await req.json() };
      return Response.json({
        candidates: [{ content: { role: "model", parts: reply.parts }, finishReason: "STOP" }],
        usageMetadata: reply.usage ?? { candidatesTokenCount: 1120, candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }] },
      });
    },
  });
  process.env.GEMINI_API_KEY = "test";
  process.env.GOOGLE_GEMINI_BASE_URL = `http://localhost:${server.port}`;
  process.env.OUTPUT_DIR = dir;
});

beforeEach(() => {
  delete process.env.MAX_COST_PER_HOUR;
  __resetConfigCache();
  __resetTracker();
});

afterAll(() => {
  server.stop(true);
  for (const key of ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  __resetConfigCache();
  __resetTracker();
  rmSync(dir, { recursive: true, force: true });
});

test("an iPhone's HEIC photo is sent to Google as it is", async () => {
  const photo = "scripts/fixtures/tiny.heic";
  reply = { parts: [asPart(await picture({ r: 9, g: 9, b: 9, alpha: 1 }))] };

  await generateImage({ prompt: "Make the background snowy", images: [photo] });

  const sentPhoto = sent.body.contents.flatMap((c: any) => c.parts).find((p: any) => p.inlineData);
  expect(sentPhoto.inlineData.mimeType).toBe("image/heic");
  expect(sentPhoto.inlineData.data).toBe(readFileSync(photo).toString("base64"));
});

describe("several pictures in one reply", () => {
  test("all are saved, numbered and listed in order", async () => {
    const [bg, sun, title] = await Promise.all([
      picture({ r: 200, g: 0, b: 0, alpha: 1 }),
      picture({ r: 0, g: 200, b: 0, alpha: 0.5 }),
      picture({ r: 0, g: 0, b: 200, alpha: 0.5 }),
    ]);
    reply = { parts: [asPart(sun, { thought: true }), asPart(bg), { text: "Layers" }, asPart(sun), asPart(title)] };

    const result = await generateImage({ model: "gemini-nano-banana-3", prompt: "Split into layers", images: [input], filename: "poster" });

    expect(result.images?.map((p) => basename(p))).toEqual(["poster-1.png", "poster-2.png", "poster-3.png"]);
    expect(result.imagePath).toBe(result.images![0]);
    expect(result.images!.map((p) => readFileSync(p).toString("base64"))).toEqual([bg, sun, title]);
    const logged = JSON.parse(readFileSync(join(dir, "generations.jsonl"), "utf8").trim().split("\n").pop()!);
    expect(logged.images).toEqual(result.images);
  });

  test("one picture behaves as before: plain name, no list", async () => {
    reply = { parts: [asPart(await picture({ r: 9, g: 9, b: 9, alpha: 1 }))] };
    const result = await generateImage({ model: "gemini-nano-banana-3", prompt: "A duck", filename: "duck" });
    expect(basename(result.imagePath)).toBe("duck.png");
    expect(result.images).toBeUndefined();
  });
});

describe("upscale", () => {
  test("sends the pictures and target size, and nothing Google rejects", async () => {
    reply = { parts: [asPart(await picture({ r: 9, g: 9, b: 9, alpha: 1 }))] };
    const result = await generateImage({
      prompt: "ignored", images: [input], upscale: true, resolution: "4K", aspectRatio: "16:9", thinkingLevel: "HIGH", grounding: "web",
    });
    expect(sent.path).toContain("gemini-nano-banana-3:generateContent"); // chosen without being asked
    expect(sent.body.generationConfig.imageConfig).toEqual({ imageSize: "4K", task: "UPSCALE" });
    expect(sent.body.generationConfig.thinkingConfig).toBeUndefined();
    expect(sent.body.tools).toBeUndefined();
    expect(sent.body.contents[0].parts.length).toBe(1);
    expect(sent.body.contents[0].parts[0].text).toBeUndefined();
    expect(result.sessionId).toBeUndefined();
    expect(existsSync(result.imagePath)).toBe(true);
  });

  test("defaults to 2K", async () => {
    reply = { parts: [asPart(await picture({ r: 9, g: 9, b: 9, alpha: 1 }))] };
    await generateImage({ prompt: "", images: [input], upscale: true });
    expect(sent.body.generationConfig.imageConfig).toEqual({ imageSize: "2K", task: "UPSCALE" });
  });

  test("without a picture it stops before sending anything", async () => {
    sent = { path: "", body: null };
    await expect(generateImage({ prompt: "x", upscale: true })).rejects.toThrow("needs at least one picture");
    expect(sent.path).toBe("");
  });
});

describe("native transparency request", () => {
  test("keeps the aspect ratio and size alongside the transparent background", async () => {
    const clear = await picture({ r: 0, g: 0, b: 0, alpha: 0 });
    reply = { parts: [asPart(clear)] };
    const result = await generateImage({
      model: "gemini-nano-banana-3", prompt: "A duck", aspectRatio: "16:9", resolution: "2K", removeBackground: { mode: "auto" },
    });
    expect(sent.body.generationConfig.imageConfig).toEqual({ aspectRatio: "16:9", imageSize: "2K", background: "TRANSPARENT" });
    expect(result.operations).toEqual(["native-alpha(gemini-nano-banana-3)"]);
  });
});

describe("spending", () => {
  test("costs add up without rounding to whole cents, and the hourly cap holds", async () => {
    reply = { parts: [asPart(await picture({ r: 9, g: 9, b: 9, alpha: 1 }))] }; // $0.0336 each
    process.env.MAX_COST_PER_HOUR = "0.10";
    __resetConfigCache();
    for (let i = 0; i < 3; i++) await generateImage({ model: "gemini-nano-banana-3", prompt: "A duck" });
    expect(getSessionStats().totalCostThisSession).toBe("$0.1008"); // whole cents would say $0.0900
    await expect(generateImage({ model: "gemini-nano-banana-3", prompt: "A duck" })).rejects.toThrow("Cost limit reached");
  });
});
