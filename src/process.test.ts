import { describe, test, expect } from "bun:test";
import sharp from "sharp";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { processImage, type ProcessImageParams } from "./process.js";

// Offline. Exercises the chroma/threshold pipeline through the REAL process_image
// caller (there was no process.test.ts before this feature) and guards the
// JPEG-input → PNG-output alpha coercion. The "auto" matte path is not tested here
// (it needs the model) — it is covered by live verification.

describe("processImage removeBackground", () => {
  test("removeBackground {} on a white JPEG yields a transparent PNG (legacy threshold + alpha coercion)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gim-proc-"));
    const input = join(dir, "white.jpg");
    await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 255, g: 255, b: 255 } } })
      .jpeg()
      .toFile(input);

    const res = await processImage({ imagePath: input, removeBackground: {}, outputDir: dir });

    // legacy default: no mode + no color => threshold (back-compat)
    expect(res.operations).toContain("remove-bg(threshold:240)");
    // coerced to PNG despite the JPEG input, so the alpha survives
    expect(res.format).toBe("png");
    const meta = await sharp(res.imagePath).metadata();
    expect(meta.format).toBe("png");
    expect(meta.hasAlpha).toBe(true);
  });

  test("chroma mode on a green PNG produces a transparent PNG", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gim-proc-"));
    const input = join(dir, "green.png");
    await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 0, g: 255, b: 0 } } })
      .png()
      .toFile(input);

    const res = await processImage({ imagePath: input, removeBackground: { mode: "chroma" }, outputDir: dir });
    expect(res.operations.some((o) => o.startsWith("chroma-key"))).toBe(true);
    const stats = await sharp(res.imagePath).stats();
    expect(stats.channels[stats.channels.length - 1].mean).toBeLessThanOrEqual(1);
  });

  test("an explicit format:'jpeg' with removeBackground is respected (caller's choice wins)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gim-proc-"));
    const input = join(dir, "green2.png");
    await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 0, g: 255, b: 0 } } })
      .png()
      .toFile(input);

    const res = await processImage({
      imagePath: input,
      removeBackground: { mode: "chroma" },
      format: "jpeg",
      outputDir: dir,
    });
    expect(res.format).toBe("jpeg"); // explicit format is not overridden
  });
});

describe("processImage resize", () => {
  const cases: [string, { width?: number; height?: number }, string][] = [
    ["a width alone enlarges", { width: 1280 }, "1280x720"],
    ["a height alone enlarges", { height: 720 }, "1280x720"],
    ["a width alone shrinks", { width: 320 }, "320x180"],
    ["a height alone shrinks", { height: 180 }, "320x180"],
    ["both sides give exactly that size", { width: 500, height: 500 }, "500x500"],
  ];
  test.each(cases)("%s", async (_name, resize, expected) => {
    const dir = mkdtempSync(join(tmpdir(), "gim-proc-"));
    const input = join(dir, "photo.png");
    await sharp({ create: { width: 640, height: 360, channels: 3, background: { r: 70, g: 90, b: 110 } } })
      .png()
      .toFile(input);

    const res = await processImage({ imagePath: input, resize, outputDir: dir });
    const meta = await sharp(res.imagePath).metadata();
    expect(`${meta.width}x${meta.height}`).toBe(expected);
    expect(`${res.width}x${res.height}`).toBe(expected);
  });
});

// Steps in one call must give what the same steps give one call at a time. sharp keeps a single
// resize per pass and measures from the original picture, so crop went wrong next to trim or resize.
describe("processImage crop combined with other steps", () => {
  const smart = { aspectRatio: "1:1", strategy: "attention" as const };
  const cases: [string, Partial<ProcessImageParams>[], string][] = [
    ["smart crop, then one side", [{ crop: smart }, { resize: { width: 600 } }], "600x600"],
    ["smart crop, then a different shape", [{ crop: smart }, { resize: { width: 200, height: 100 } }], "200x100"],
    ["trim, then smart crop", [{ trim: true }, { crop: smart }], "200x200"],
    ["trim, then centre crop", [{ trim: true }, { crop: { aspectRatio: "1:1" } }], "200x200"],
    ["trim, smart crop, then one side", [{ trim: true }, { crop: smart }, { resize: { height: 300 } }], "300x300"],
  ];
  test.each(cases)("%s", async (_name, steps, expected) => {
    const dir = mkdtempSync(join(tmpdir(), "gim-proc-"));
    const input = join(dir, "photo.png");
    // 450x250 white, with a 400x200 grey picture inside and a busy patch at its right.
    const raw = Buffer.alloc(450 * 250 * 3, 255);
    for (let y = 30; y < 230; y++) {
      for (let x = 10; x < 410; x++) {
        const busy = x >= 310 && x < 395 && y >= 80 && y < 170;
        raw.set(busy ? [(x ^ y) & 4 ? 255 : 0, 40, 180] : [90, 110, 130], (y * 450 + x) * 3);
      }
    }
    await sharp(raw, { raw: { width: 450, height: 250, channels: 3 } }).png().toFile(input);

    const together = await processImage({ imagePath: input, ...Object.assign({}, ...steps), outputDir: dir });
    let separate = input;
    for (const step of steps) {
      separate = (await processImage({ imagePath: separate, ...step, outputDir: dir })).imagePath;
    }

    expect(`${together.width}x${together.height}`).toBe(expected);
    const [a, b] = await Promise.all([together.imagePath, separate].map((p) => sharp(p).raw().toBuffer()));
    expect(a.equals(b)).toBe(true);
  });
});
