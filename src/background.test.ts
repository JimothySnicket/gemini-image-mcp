import { describe, test, expect } from "bun:test";
import sharp from "sharp";
import {
  resolveMode,
  backgroundPromptSuffix,
  keyBackgroundPixels,
  removeBackgroundToPng,
  applyOptionalBackgroundRemoval,
  buildPromptText,
  hasTransparentBackground,
  vendorManifest,
  DEFAULT_CHROMA_COLOR,
} from "./background.js";

// All tests here are OFFLINE — none touch the ML matte ("auto") path, so no model
// download or network is required. scripts/test-fresh-install.mjs covers the matte path.

// --- helpers ---

function solidRgba(w: number, h: number, rgba: [number, number, number, number]): Buffer {
  const buf = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    buf[i * 4] = rgba[0];
    buf[i * 4 + 1] = rgba[1];
    buf[i * 4 + 2] = rgba[2];
    buf[i * 4 + 3] = rgba[3];
  }
  return buf;
}

function alphaValues(buf: Buffer): number[] {
  const out: number[] = [];
  for (let i = 3; i < buf.length; i += 4) out.push(buf[i]);
  return out;
}

function solidPng(w: number, h: number, bg: { r: number; g: number; b: number }): Promise<Buffer> {
  return sharp({ create: { width: w, height: h, channels: 3, background: bg } })
    .png()
    .toBuffer();
}

// --- resolveMode ---

describe("resolveMode", () => {
  test("explicit mode always wins, even over hints", () => {
    expect(resolveMode({ mode: "auto" })).toBe("auto");
    expect(resolveMode({ mode: "chroma" })).toBe("chroma");
    expect(resolveMode({ mode: "threshold" })).toBe("threshold");
    expect(resolveMode({ mode: "auto", color: "#FFFFFF" })).toBe("auto");
    expect(resolveMode({ mode: "threshold", color: "#00FF00" })).toBe("threshold");
  });

  test("a color hint implies chroma when no mode is set", () => {
    expect(resolveMode({ color: "#00FF00" })).toBe("chroma");
    expect(resolveMode({ color: "#0000FF", tolerance: 60 })).toBe("chroma");
  });

  test("a threshold hint implies threshold when no mode/color is set", () => {
    expect(resolveMode({ threshold: 200 })).toBe("threshold");
  });

  test("a color hint outranks a threshold hint", () => {
    expect(resolveMode({ color: "#00FF00", threshold: 200 })).toBe("chroma");
  });

  test("falls back to 'auto' by default (generate_image semantics)", () => {
    expect(resolveMode({})).toBe("auto");
    expect(resolveMode({ tolerance: 80 })).toBe("auto");
  });

  test("respects a caller-supplied fallback (process_image legacy = threshold)", () => {
    expect(resolveMode({}, "threshold")).toBe("threshold");
    expect(resolveMode({ tolerance: 80 }, "threshold")).toBe("threshold");
    // hints still win over the fallback
    expect(resolveMode({ color: "#00FF00" }, "threshold")).toBe("chroma");
  });
});

// --- backgroundPromptSuffix ---

describe("backgroundPromptSuffix", () => {
  test("auto (and bare {}) inject nothing — the matte handles any background", () => {
    expect(backgroundPromptSuffix({ mode: "auto" })).toBe("");
    expect(backgroundPromptSuffix({})).toBe("");
  });

  test("chroma injects a green-screen instruction with the chosen colour", () => {
    const suffix = backgroundPromptSuffix({ mode: "chroma" });
    expect(suffix).toContain(DEFAULT_CHROMA_COLOR);
    expect(suffix.toLowerCase()).toContain("chroma-key background");
    expect(backgroundPromptSuffix({ mode: "chroma", color: "#0000FF" })).toContain("#0000FF");
  });

  test("threshold injects a white-background instruction", () => {
    const suffix = backgroundPromptSuffix({ mode: "threshold" });
    expect(suffix).toContain("#FFFFFF");
  });
});

// --- keyBackgroundPixels (raw RGBA, in place) ---

describe("keyBackgroundPixels", () => {
  test("chroma-key makes pure-green pixels transparent", () => {
    const px = solidRgba(8, 8, [0, 255, 0, 255]);
    const op = keyBackgroundPixels(px, 8, 8, { color: "#00FF00" });
    expect(op).toBe("chroma-key(#00FF00,tolerance:80)");
    expect(alphaValues(px).every((a) => a === 0)).toBe(true);
  });

  test("chroma-key leaves a non-key colour (red) fully opaque", () => {
    const px = solidRgba(8, 8, [255, 0, 0, 255]);
    keyBackgroundPixels(px, 8, 8, { color: "#00FF00" });
    expect(alphaValues(px).every((a) => a === 255)).toBe(true);
  });

  test("threshold removes near-white and keeps dark pixels", () => {
    const white = solidRgba(8, 8, [255, 255, 255, 255]);
    expect(keyBackgroundPixels(white, 8, 8, {})).toBe("remove-bg(threshold:240)");
    expect(alphaValues(white).every((a) => a === 0)).toBe(true);

    const black = solidRgba(8, 8, [0, 0, 0, 255]);
    keyBackgroundPixels(black, 8, 8, { threshold: 240 });
    expect(alphaValues(black).every((a) => a === 255)).toBe(true);
  });

  test("custom tolerance is reflected in the operation label", () => {
    const px = solidRgba(4, 4, [0, 255, 0, 255]);
    expect(keyBackgroundPixels(px, 4, 4, { color: "#00FF00", tolerance: 120 })).toBe(
      "chroma-key(#00FF00,tolerance:120)",
    );
  });
});

// --- removeBackgroundToPng (buffer in / transparent PNG out; chroma + threshold only) ---

describe("removeBackgroundToPng (chroma/threshold)", () => {
  test("chroma mode turns a solid-green image fully transparent", async () => {
    const green = await solidPng(16, 16, { r: 0, g: 255, b: 0 });
    const { buffer, operation } = await removeBackgroundToPng(green, { mode: "chroma" });
    expect(operation).toContain("chroma-key");
    const meta = await sharp(buffer).metadata();
    expect(meta.format).toBe("png");
    expect(meta.hasAlpha).toBe(true);
    const stats = await sharp(buffer).stats();
    expect(stats.channels[stats.channels.length - 1].mean).toBeLessThanOrEqual(1);
  });

  test("threshold mode turns a solid-white image fully transparent", async () => {
    const white = await solidPng(16, 16, { r: 255, g: 255, b: 255 });
    const { buffer, operation } = await removeBackgroundToPng(white, { mode: "threshold" });
    expect(operation).toContain("remove-bg");
    const stats = await sharp(buffer).stats();
    expect(stats.channels[stats.channels.length - 1].mean).toBeLessThanOrEqual(1);
  });

  test("a bare color hint (no mode) routes to chroma", async () => {
    const green = await solidPng(16, 16, { r: 0, g: 255, b: 0 });
    const { operation } = await removeBackgroundToPng(green, { color: "#00FF00" });
    expect(operation).toContain("chroma-key(#00FF00");
  });

  test("an explicit threshold hint (no mode) routes to threshold", async () => {
    const white = await solidPng(16, 16, { r: 255, g: 255, b: 255 });
    const { operation } = await removeBackgroundToPng(white, { threshold: 240 });
    expect(operation).toBe("remove-bg(threshold:240)");
  });
});

// --- hardening: invalid mode / colour (config-supplied values bypass the zod schema) ---

describe("resolveMode (invalid mode hardening)", () => {
  test("an unrecognised mode (e.g. a typo'd config default) is ignored, not passed through", () => {
    expect(resolveMode({ mode: "bogus" } as any)).toBe("auto");
    expect(resolveMode({ mode: "bogus" } as any, "threshold")).toBe("threshold");
    // hints still apply when the mode is unrecognised
    expect(resolveMode({ mode: "bogus", color: "#00FF00" } as any)).toBe("chroma");
  });
});

describe("keyBackgroundPixels (invalid colour guard)", () => {
  test("a malformed chroma colour throws instead of silently producing an opaque image", () => {
    const px = solidRgba(4, 4, [0, 255, 0, 255]);
    expect(() => keyBackgroundPixels(px, 4, 4, { color: "zzz" })).toThrow(/Invalid chroma color/);
    expect(() => keyBackgroundPixels(px, 4, 4, { color: "#GG00FF" })).toThrow(/Invalid chroma color/);
    // Wrong LENGTH: parseable-but-malformed values the old NaN-only guard let through, which
    // would key the wrong colour or silently truncate (config-supplied colours bypass zod).
    expect(() => keyBackgroundPixels(px, 4, 4, { color: "#FFFFF" })).toThrow(/Invalid chroma color/); // 5 digits
    expect(() => keyBackgroundPixels(px, 4, 4, { color: "#00FF0000" })).toThrow(/Invalid chroma color/); // 8 digits
  });

  test("a valid 6-digit hex is accepted with or without a leading #", () => {
    expect(keyBackgroundPixels(solidRgba(4, 4, [0, 255, 0, 255]), 4, 4, { color: "#00FF00" })).toContain("chroma-key");
    expect(keyBackgroundPixels(solidRgba(4, 4, [0, 255, 0, 255]), 4, 4, { color: "00FF00" })).toContain("chroma-key");
  });
});

describe("buildPromptText", () => {
  test("leaves the prompt untouched with no removeBackground or in auto mode", () => {
    expect(buildPromptText("a cat")).toBe("a cat");
    expect(buildPromptText("a cat", { mode: "auto" })).toBe("a cat");
  });
  test("appends the keyable-background instruction for chroma/threshold", () => {
    expect(buildPromptText("a cat", { mode: "chroma" })).toContain("#00FF00");
    expect(buildPromptText("a cat", { mode: "threshold" })).toContain("#FFFFFF");
  });
});

describe("applyOptionalBackgroundRemoval (never discards a paid generation)", () => {
  test("passthrough when removeBackground is not requested", async () => {
    const res = await applyOptionalBackgroundRemoval("ZGF0YQ==", "image/jpeg", undefined);
    expect(res.backgroundRemoved).toBe(false);
    expect(res.imageData).toBe("ZGF0YQ==");
    expect(res.mimeType).toBe("image/jpeg");
    expect(res.operations).toEqual([]);
    expect(res.warning).toBeUndefined();
  });

  test("success: returns a transparent PNG and flips backgroundRemoved", async () => {
    const green = (await solidPng(16, 16, { r: 0, g: 255, b: 0 })).toString("base64");
    const res = await applyOptionalBackgroundRemoval(green, "image/png", { mode: "chroma" });
    expect(res.backgroundRemoved).toBe(true);
    expect(res.mimeType).toBe("image/png");
    expect(res.operations[0]).toContain("chroma-key");
    expect(res.imageData).not.toBe(green);
  });

  test("failure: a removal error preserves the ORIGINAL image and reports a warning", async () => {
    const garbage = Buffer.from("not-an-image").toString("base64");
    const res = await applyOptionalBackgroundRemoval(garbage, "image/jpeg", { mode: "chroma" });
    expect(res.backgroundRemoved).toBe(false);
    expect(res.imageData).toBe(garbage); // paid generation NOT discarded
    expect(res.mimeType).toBe("image/jpeg"); // unchanged
    expect(res.operations).toEqual([]);
    expect(res.warning).toBeTruthy();
  });
});

describe("vendorManifest", () => {
  test("pins the matte engine to the sharp version already loaded", () => {
    // Two sharp versions in one process break background removal on Windows.
    expect(JSON.parse(vendorManifest()).overrides).toEqual({ sharp: sharp.versions.sharp });
  });
});

describe("hasTransparentBackground", () => {
  const png = (rgba: [number, number, number, number]) =>
    sharp(solidRgba(8, 8, rgba), { raw: { width: 8, height: 8, channels: 4 } }).png().toBuffer();

  test("true for clear corners, including Google's trace alpha", async () => {
    expect(await hasTransparentBackground(await png([0, 0, 0, 0]))).toBe(true);
    expect(await hasTransparentBackground(await png([0, 0, 0, 5]))).toBe(true);
  });

  test("false for an opaque image, with or without an alpha channel", async () => {
    expect(await hasTransparentBackground(await png([9, 9, 9, 255]))).toBe(false);
    expect(await hasTransparentBackground(await solidPng(8, 8, { r: 9, g: 9, b: 9 }))).toBe(false);
  });

  test("false, not a throw, for data that isn't an image", async () => {
    expect(await hasTransparentBackground(Buffer.from("nope"))).toBe(false);
  });
});
