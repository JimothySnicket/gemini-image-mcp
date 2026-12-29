#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { createRequire } from "module";
import { checkModel, discoverModels, generateImage } from "./generate.js";
import { processImage } from "./process.js";
import { loadConfig, initConfig, GROUNDING_MODES, RESOLUTIONS, THINKING_LEVELS } from "./config.js";
import { initTracker } from "./tracker.js";
import { log, setLogLevel, setLogDir } from "./utils.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

const server = new McpServer(
  {
    name: "gemini-image-mcp",
    version: pkg.version,
  },
  {
    instructions:
      "Gemini image generation and local image processing. Two tools: generate_image (AI-powered, costs money) " +
      "and process_image (local via sharp, free). " +
      "Configuration can be set via a JSON config file — run `npx @jimothy-snicket/gemini-image-mcp --init` to create " +
      "~/.gemini-image-mcp.json with commented defaults. A local .gemini-image-mcp.json in the project directory " +
      "can override global settings. Priority: per-request params > env vars > local config > global config > defaults. " +
      "Config supports per-tool defaults (e.g. default aspect ratio, resolution, or always removing backgrounds) " +
      "so users don't have to specify them every time.",
  },
);

server.registerTool(
  "generate_image",
  {
    title: "Generate Image",
    description:
      "Generate or edit images using Google Gemini. " +
      "Provide just a prompt for text-to-image generation. " +
      "Add image file paths to edit or use reference images. " +
      "Set removeBackground to get a transparent PNG cutout in one call (works on any subject, no extra API cost). " +
      "To split a picture into layers, use gemini-nano-banana-3 with the picture in `images` and a prompt naming every layer: " +
      "first the background 'with everything else removed and filled in', then each element 'isolated on a transparent background " +
      "at its exact original position and size'. Every picture returned is saved and listed in `images`. " +
      "Returns the saved file path, model used, token counts, and estimated cost. " +
      "Advanced inputs (video-to-image, thinking depth, image-search grounding): see the README's Advanced Features section.",
    inputSchema: {
      prompt: z
        .string()
        .describe(
          "Text description of the image to generate, or editing instruction when images are provided",
        ),
      images: z
        .optional(z.array(z.string()).max(14))
        .describe(
          "File paths to input/reference images for editing. Omit for text-to-image generation. " +
            "Per-model reference limits vary (gemini-3.1-flash-lite-image up to 14; others less) — the API enforces.",
        ),
      videos: z
        .optional(z.array(z.string()).max(3))
        .describe(
          "File paths to input videos (mp4/mov/webm/etc, max 500MB each). The model watches the video and " +
            "creates a NEW image from what it understood — thumbnails, posters, summary art. Not a frame grabber. " +
            "Not supported on gemini-3-pro-image or gemini-2.5-flash-image; not combinable with sessionId.",
        ),
      model: z
        .optional(z.string())
        .describe(
          "Gemini image model ID. Defaults to the configured default (gemini-3.1-flash-lite-image). " +
            "Validated at request time against the models your API key supports (discovered at startup). " +
            "Common: gemini-3.1-flash-lite-image (cheapest, 1K), gemini-nano-banana-3 (newest, grounding, 1K-8K), " +
            "gemini-nano-banana-2.1 (grounding, 1K-4K), gemini-3-pro-image (premium, up to 4K), " +
            "gemini-3.1-flash-image (previous generation, 512-4K), gemini-2.5-flash-image (legacy, 1K; shuts down 2027-03-15).",
        ),
      aspectRatio: z
        .optional(z.string())
        .describe(
          "Image aspect ratio (defers to the API — unsupported values are rejected by Gemini). " +
            "Set it if the shape matters: when omitted (and not in config), the model picks one, often wide. Supported: 1:1, 2:3, 3:2, 3:4, 4:3, 4:5, 5:4, " +
            "9:16, 16:9, 21:9, plus 1:4, 4:1, 1:8, 8:1 on gemini-nano-banana-3, gemini-nano-banana-2.1 and gemini-3.1-flash-image.",
        ),
      resolution: z
        .optional(z.enum(RESOLUTIONS))
        .describe("Image resolution. Defaults to config value or 1K. 8K only on gemini-nano-banana-3 (~$0.34/image, can take minutes); 512 only on gemini-3.1-flash-image; gemini-3.1-flash-lite-image and gemini-2.5-flash-image are 1K only; the rest support 1K/2K/4K."),
      outputDir: z
        .optional(z.string())
        .describe(
          "Directory to save the image. Defaults to config file outputDir, OUTPUT_DIR env var, or ~/gemini-images",
        ),
      filename: z
        .optional(z.string())
        .describe(
          "Base name for the saved file (e.g. 'hero-banner'). Extension added automatically. " +
            "Duplicates get a version suffix (hero-banner-v2). Omit for auto-generated name.",
        ),
      subfolder: z
        .optional(z.string())
        .describe(
          "Subfolder within the output directory (e.g. 'landing-page'). Created automatically.",
        ),
      sessionId: z
        .optional(z.string())
        .describe(
          "Continue a multi-turn edit. Pass the sessionId from a previous response to refine " +
            "that image across calls — the server keeps the prior turns as context.",
        ),
      seed: z
        .optional(z.number().int())
        .describe("Seed for reproducible generation. Same seed + prompt + model = same image."),
      useSearchGrounding: z
        .optional(z.boolean())
        .describe(
          "Legacy alias for grounding: 'web'. Prefer the grounding parameter.",
        ),
      grounding: z
        .optional(z.enum(GROUNDING_MODES))
        .describe(
          "Search grounding. 'web' = Google Search for real-world accuracy. 'web+image' adds image results " +
            "(gemini-nano-banana-3, gemini-nano-banana-2.1 and gemini-3.1-flash-image; response includes searchEntryPointHtml which ToS requires displaying). " +
            "Not supported on gemini-3.1-flash-lite-image.",
        ),
      thinkingLevel: z
        .optional(z.enum(THINKING_LEVELS))
        .describe(
          "Thinking depth. Omit for the model's default: MEDIUM on gemini-nano-banana-3 / 2.1, MINIMAL on the " +
            "gemini-3.1-flash models (which do not accept MEDIUM). MINIMAL = fast/cheap; HIGH for text-heavy " +
            "or diagram/infographic renders.",
        ),
      upscale: z
        .optional(z.boolean())
        .describe(
          "Enlarge the pictures in `images` instead of editing them (gemini-nano-banana-3, from ~$0.05 each). Sharpens small " +
            "or blurry pictures but invents detail: use process_image resize (free) when accuracy matters. `resolution` sets " +
            "the target: 2K (default) doubles a 1K picture, 4K makes small ones 4x larger, 8K needs a 2K picture. The prompt is not used.",
        ),
      removeBackground: z
        .optional(
          z.object({
            mode: z
              .optional(z.enum(["auto", "chroma", "threshold"]))
              .describe(
                "'auto' (default) = best quality, any subject, no special prompt: gemini-nano-banana-3 makes the transparency " +
                  "itself, other models use a local AI matte (first use downloads it, a one-time pause). 'chroma' = green screen, " +
                  "then key it out (instant, but damages green/yellow/reflective subjects). 'threshold' = white background, then " +
                  "remove white (line art / logos).",
              ),
            color: z
              .optional(z.string().regex(/^#?[0-9a-fA-F]{6}$/, "color must be a 6-digit hex, e.g. #00FF00"))
              .describe("Chroma-key target hex (chroma mode only). Default #00FF00."),
            tolerance: z
              .optional(z.number().int().min(0).max(255))
              .describe("Chroma hue match tolerance 0-255 (chroma mode only). Default 80."),
            threshold: z
              .optional(z.number().int().min(0).max(255))
              .describe("White brightness cutoff 0-255 (threshold mode only). Default 240."),
          }),
        )
        .describe(
          "Return a transparent PNG cutout in one call. Omit for a normal opaque image. " +
            "With input images it can also cut out one described object (e.g. 'only the mug') on gemini-nano-banana-3. " +
            "Supplying `color` implies chroma and `threshold` implies threshold — these override the 'auto' default.",
        ),
    },
  },
  async (args) => {
    try {
      const config = loadConfig();
      const result = await generateImage({
        prompt: args.prompt,
        images: args.images,
        videos: args.videos,
        model: args.model,
        aspectRatio: args.aspectRatio ?? config.defaults.generate.aspectRatio,
        // An upscale has its own default size; a configured 1K default would make no sense for it.
        resolution: args.resolution ?? (args.upscale ? undefined : config.defaults.generate.resolution),
        outputDir: args.outputDir,
        filename: args.filename,
        subfolder: args.subfolder,
        sessionId: args.sessionId,
        seed: args.seed,
        // The deprecated useSearchGrounding boolean is normalized to the canonical
        // grounding field here at the boundary; internal code sees one field only.
        grounding: args.grounding ?? (args.useSearchGrounding ? "web" : undefined),
        thinkingLevel: args.thinkingLevel ?? config.defaults.generate.thinkingLevel,
        removeBackground: args.removeBackground ?? config.defaults.generate.removeBackground,
        upscale: args.upscale,
      });

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error("generate_image failed:", message);
      if (err instanceof Error && err.stack) {
        log.debug("Stack trace:", err.stack);
      }
      return {
        content: [{ type: "text" as const, text: `Error: ${message}` }],
        isError: true,
      };
    }
  },
);

server.registerTool(
  "process_image",
  {
    title: "Process Image",
    description:
      "Process an existing image locally using sharp. Crop, resize, remove background, " +
      "convert format, or trim whitespace. Free, fast, no API calls. " +
      "For AI-powered editing (style changes, complex background removal), use generate_image with the image as input instead.",
    inputSchema: {
      imagePath: z.string().describe("Path to the image file to process"),
      crop: z
        .optional(
          z.object({
            width: z.optional(z.number().int()).describe("Crop width in pixels"),
            height: z.optional(z.number().int()).describe("Crop height in pixels"),
            left: z.optional(z.number().int()).describe("Crop X offset (default 0)"),
            top: z.optional(z.number().int()).describe("Crop Y offset (default 0)"),
            aspectRatio: z.optional(z.string()).describe(
              "Crop to aspect ratio (e.g. '16:9', '1:1'). Calculates dimensions automatically.",
            ),
            strategy: z.optional(z.enum(["center", "attention", "entropy"])).describe(
              "Crop strategy when using aspectRatio. 'center' crops from center (default). " +
                "'attention' finds the most visually interesting region. 'entropy' finds the most detailed region.",
            ),
          }),
        )
        .describe("Crop image. Use width+height for pixel-exact, or aspectRatio for ratio-based. Strategy controls where to crop from."),
      resize: z
        .optional(
          z.object({
            width: z.optional(z.number().int()).describe("Target width (maintains aspect if height omitted)"),
            height: z.optional(z.number().int()).describe("Target height (maintains aspect if width omitted)"),
          }),
        )
        .describe("Enlarge or shrink the image. Maintains aspect ratio if only width or height given."),
      removeBackground: z
        .optional(
          z.object({
            mode: z.optional(z.enum(["auto", "chroma", "threshold"])).describe(
              "'auto' = local AI semantic matte (BiRefNet): best quality, works on any subject, no green screen needed. " +
                "'chroma' = HSV green-screen key. 'threshold' = remove near-white. " +
                "If omitted: 'chroma' when color is set, else 'threshold' (back-compatible).",
            ),
            threshold: z.optional(z.number().int().min(0).max(255)).describe(
              "Brightness threshold (0-255). Pixels above this become transparent. Default 240. Threshold mode only.",
            ),
            color: z
              .optional(z.string().regex(/^#?[0-9a-fA-F]{6}$/, "color must be a 6-digit hex, e.g. #00FF00"))
              .describe(
                "Hex color to remove (e.g. '#00FF00' for green screen). Chroma mode. " +
                  "Use #00FF00 for AI-generated green screens — works better than matching the exact background shade.",
              ),
            tolerance: z.optional(z.number().int().min(0).max(255)).describe(
              "Color match tolerance (0-255). How different a pixel can be from the target color and still be removed. Default 80.",
            ),
          }),
        )
        .describe("Remove background. mode 'auto' (AI matte, any subject), 'chroma' (green screen), or 'threshold' (white). Defaults: chroma if color set, else threshold."),
      trim: z
        .optional(z.boolean())
        .describe("Auto-trim whitespace borders"),
      format: z
        .optional(z.enum(["png", "jpeg", "webp"]))
        .describe("Convert to format. Defaults to original format."),
      quality: z
        .optional(z.number().int().min(1).max(100))
        .describe("Output quality for JPEG/WebP (1-100). Default 90."),
      outputDir: z
        .optional(z.string())
        .describe("Directory to save. Defaults to config file outputDir, OUTPUT_DIR env var, or ~/gemini-images"),
      filename: z
        .optional(z.string())
        .describe("Base name for saved file. Auto-versioned if duplicate."),
      subfolder: z
        .optional(z.string())
        .describe("Subfolder within output directory"),
    },
  },
  async (args) => {
    try {
      const config = loadConfig();
      const removeBackground = args.removeBackground ?? config.defaults.process.removeBackground;
      const result = await processImage({
        imagePath: args.imagePath,
        crop: args.crop,
        resize: args.resize,
        removeBackground,
        trim: args.trim ?? config.defaults.process.trim,
        // When removing the background, don't let a configured (possibly JPEG) format default
        // flatten the alpha — fall through to processImage's PNG default. An explicit
        // per-request format still wins.
        format: (args.format ?? (removeBackground ? undefined : config.defaults.process.format)) as
          | "png"
          | "jpeg"
          | "webp"
          | undefined,
        quality: args.quality ?? config.defaults.process.quality,
        outputDir: args.outputDir,
        filename: args.filename,
        subfolder: args.subfolder,
      });

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error("process_image failed:", message);
      return {
        content: [{ type: "text" as const, text: `Error: ${message}` }],
        isError: true,
      };
    }
  },
);

async function main() {
  // Handle --init before anything else (CLI mode, not MCP mode)
  if (process.argv.includes("--init")) {
    const local = process.argv.includes("--local");
    const force = process.argv.includes("--force");
    const { homedir } = await import("os");
    const { join } = await import("path");
    const targetPath = local
      ? join(process.cwd(), ".gemini-image-mcp.json")
      : join(homedir(), ".gemini-image-mcp.json");

    try {
      initConfig({ targetPath, force });
      console.log(`\nConfig file created: ${targetPath}\n`);
      console.log("Edit this file to set your defaults. All fields are optional —");
      console.log("anything you don't set will use the built-in default.\n");
      console.log("Environment variables always override config file values.\n");
      if (!local) {
        console.log("For project-specific overrides, also run:");
        console.log("  npx @jimothy-snicket/gemini-image-mcp --init --local\n");
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    process.exit(0);
  }

  // Load config and update log level and log directory
  const config = loadConfig();
  setLogLevel(config.logLevel);
  setLogDir(config.outputDir);

  log.info("Gemini Image MCP server starting");
  log.info(`  Node: ${process.version}`);
  log.info(`  PID: ${process.pid}`);
  log.info(`  CWD: ${process.cwd()}`);
  log.info(`  GEMINI_API_KEY: ${process.env.GEMINI_API_KEY ? "set" : "NOT SET"}`);

  if (!process.env.GEMINI_API_KEY) {
    log.error(
      "GEMINI_API_KEY environment variable is not set. " +
        "Get a key at https://aistudio.google.com/apikey",
    );
    process.exit(1);
  }

  log.info(`  Model: ${config.defaultModel}`);
  log.info(`  Output: ${config.outputDir}`);
  log.info(`  Log level: ${config.logLevel}`);
  if (config.maxRequestsPerHour > 0 || config.maxCostPerHour > 0) {
    log.info(`  Rate limits: ${config.maxRequestsPerHour > 0 ? config.maxRequestsPerHour + " req/hr" : "unlimited"}, ${config.maxCostPerHour > 0 ? "$" + config.maxCostPerHour + "/hr" : "unlimited cost"}`);
  } else {
    log.info("  Rate limits: none configured. Set maxRequestsPerHour / maxCostPerHour in config or env.");
  }

  // Seed the rolling rate-limit window from the manifest once. Subsequent
  // reads are O(1) off the in-memory window.
  initTracker();

  // Discover available image models (also validates the API key)
  try {
    const models = await discoverModels();
    log.info(`  Available image models (${models.length}): ${models.join(", ")}`);
    if (models.length === 0) {
      log.error("No image-capable models found for this API key.");
    } else if (checkModel(config.defaultModel)) {
      log.error(
        `Default model "${config.defaultModel}" not found in available models. ` +
          `Available: ${models.join(", ")}`,
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`Model discovery failed: ${msg}`);
    log.info("Server will start anyway — model errors will surface on first request.");
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info("Server running on stdio");
}

main().catch((err) => {
  log.error("Fatal:", err);
  process.exit(1);
});
