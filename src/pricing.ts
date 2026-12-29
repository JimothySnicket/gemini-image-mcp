import { log } from "./utils.js";

export interface ModelPricing {
  inputPerMillion: number;
  textOutputPerMillion: number;
  imageOutputPerMillion: number;
  thinkingPerMillion: number;
}

// Single source of truth for when the pricing table was last checked against the
// official Gemini API pricing page. Surfaced in every UsageReport so callers can
// assess staleness. (There is no pricing API — these rates are maintained by hand;
// run `npm run check:pricing` to re-verify against the live docs.)
export const PRICING_VERIFIED_DATE = "2026-12-29";

// Per-1M-token rates (USD). The estimated cost is computed from the live token
// counts the API returns, so per-image cost auto-adjusts with resolution; only
// these rates are static. Unknown models fall back to "unknown" (see below) or a
// caller-supplied pricingOverrides entry, so a brand-new model still works.
export const PRICING: Record<string, ModelPricing> = {
  // Nano Banana 3, GA 2026-12-08 — 1K/2K/4K/8K (~$0.034 / $0.050 / $0.113 / $0.340 per
  // image). Thinks at MEDIUM by default, so thinking tokens add a little on top.
  "gemini-nano-banana-3": {
    inputPerMillion: 1.5,
    textOutputPerMillion: 7.5,
    imageOutputPerMillion: 30.0,
    thinkingPerMillion: 7.5,
  },
  // Nano Banana 2.1, GA 2026-10-06 — same rates as 3, up to 4K.
  "gemini-nano-banana-2.1": {
    inputPerMillion: 1.5,
    textOutputPerMillion: 7.5,
    imageOutputPerMillion: 30.0,
    thinkingPerMillion: 7.5,
  },
  // Cheapest tier (Nano Banana 2 Lite), GA 2026 — 1K output only (~$0.034/1K image).
  "gemini-3.1-flash-lite-image": {
    inputPerMillion: 0.25,
    textOutputPerMillion: 1.5,
    imageOutputPerMillion: 30.0,
    thinkingPerMillion: 1.5,
  },
  // Legacy — shuts down 2027-03-15. Entry stays until the model is gone.
  "gemini-2.5-flash-image": {
    inputPerMillion: 0.3,
    textOutputPerMillion: 2.5,
    imageOutputPerMillion: 30.0,
    thinkingPerMillion: 2.5,
  },
  // NOTE: text/thinking output is priced well below image output (3-pro $12 vs $120/M;
  // 3.1-flash $3 vs $60/M) — keep these per-modality rates distinct, not flat.
  "gemini-3-pro-image": {
    inputPerMillion: 2.0,
    textOutputPerMillion: 12.0,
    imageOutputPerMillion: 120.0,
    thinkingPerMillion: 12.0,
  },
  "gemini-3.1-flash-image": {
    inputPerMillion: 0.5,
    textOutputPerMillion: 3.0,
    imageOutputPerMillion: 60.0,
    thinkingPerMillion: 3.0,
  },
};

function isValidPricing(p: ModelPricing | undefined): p is ModelPricing {
  return (
    !!p &&
    typeof p === "object" &&
    [p.inputPerMillion, p.textOutputPerMillion, p.imageOutputPerMillion, p.thinkingPerMillion].every(
      (n) => typeof n === "number" && Number.isFinite(n) && n >= 0,
    )
  );
}

/**
 * Resolve pricing for a model: a caller override wins, but a malformed override
 * (non-numeric / negative / missing rate) is ignored with a warning and we fall
 * back to the built-in table. A malformed rate would compute a NaN cost that
 * serializes to "$NaN" and parses to 0 cents — silently defeating the
 * maxCostPerHour cap — so we never let one through.
 */
function resolvePricing(
  model: string,
  overrides?: Record<string, ModelPricing>,
): ModelPricing | undefined {
  const override = overrides?.[model];
  if (override !== undefined && !isValidPricing(override)) {
    log.error(
      `Ignoring invalid pricingOverrides entry for "${model}" — each rate must be a finite number >= 0. ` +
        "Falling back to built-in pricing.",
    );
  }
  if (isValidPricing(override)) return override;
  return PRICING[model];
}

export interface UsageReport {
  promptTokens: number;
  outputTokens: number;
  imageTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  estimatedCost: string;
  pricingVerifiedDate: string;
}

interface ModalityTokenCount {
  modality?: string;
  tokenCount?: number;
}

interface UsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  candidatesTokensDetails?: ModalityTokenCount[];
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
}

export function calculateUsage(
  model: string,
  metadata: UsageMetadata | undefined,
  overrides?: Record<string, ModelPricing>,
): UsageReport {
  const prompt = metadata?.promptTokenCount ?? 0;
  const output = metadata?.candidatesTokenCount ?? 0;
  const thinking = metadata?.thoughtsTokenCount ?? 0;
  const total = metadata?.totalTokenCount ?? 0;

  let imageTokens = 0;
  let textTokens = 0;
  for (const detail of metadata?.candidatesTokensDetails ?? []) {
    if (detail.modality === "IMAGE") imageTokens += detail.tokenCount ?? 0;
    if (detail.modality === "TEXT") textTokens += detail.tokenCount ?? 0;
  }

  // Google often leaves some output tokens out of its breakdown; skipping them made estimates
  // too low. Beside a labelled image they are text or thinking, so price them as text. With no
  // breakdown at all, assume the output is an image: too high is safer than too low for a cap.
  const unlabelled = Math.max(0, output - imageTokens - textTokens);
  const hasBreakdown = !!metadata?.candidatesTokensDetails?.length;
  const billedText = textTokens + (hasBreakdown ? unlabelled : 0);
  const billedImage = imageTokens + (hasBreakdown ? 0 : unlabelled);

  const pricing = resolvePricing(model, overrides);
  let estimatedCost = "unknown (model not in pricing table)";

  if (pricing) {
    const cost =
      (prompt / 1_000_000) * pricing.inputPerMillion +
      (billedText / 1_000_000) * pricing.textOutputPerMillion +
      (billedImage / 1_000_000) * pricing.imageOutputPerMillion +
      (thinking / 1_000_000) * pricing.thinkingPerMillion;
    estimatedCost = `$${cost.toFixed(4)}`;
  } else {
    log.error(
      `No pricing entry for model "${model}". Cost cannot be estimated. ` +
        "Please report this at https://github.com/JimothySnicket/gemini-image-mcp/issues",
    );
  }

  return {
    promptTokens: prompt,
    outputTokens: output,
    imageTokens,
    thinkingTokens: thinking,
    totalTokens: total,
    estimatedCost,
    pricingVerifiedDate: PRICING_VERIFIED_DATE,
  };
}
