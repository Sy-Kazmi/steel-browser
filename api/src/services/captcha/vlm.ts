/**
 * Minimal client for an OpenAI-compatible vision model (Ollama, vLLM, LM Studio,
 * llama.cpp server, or any hosted endpoint that speaks /v1/chat/completions).
 */

export interface VlmConfig {
  /** Base URL ending in /v1, e.g. http://ollama:11434/v1 */
  url: string;
  model: string;
  apiKey?: string;
  timeoutMs: number;
  /** Most tokens the model may reply with; answers are short JSON or a few characters. */
  maxTokens: number;
  /** Screenshots are scaled down so their longest side is at most this many pixels. */
  maxImagePx: number;
}

export function vlmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): VlmConfig {
  return {
    url: (env.CAPTCHA_VLM_URL || "http://ollama:11434/v1").replace(/\/+$/, ""),
    model: env.CAPTCHA_VLM_MODEL || "qwen3-vl:8b-instruct",
    apiKey: env.CAPTCHA_VLM_API_KEY || undefined,
    timeoutMs: Number(env.CAPTCHA_VLM_TIMEOUT_MS || 60_000),
    maxTokens: Number(env.CAPTCHA_VLM_MAX_TOKENS || 40),
    maxImagePx: Number(env.CAPTCHA_VLM_MAX_IMAGE_PX || 336),
  };
}

export type AskVision = (
  prompt: string,
  imageBase64Png: string,
  options?: { maxTokens?: number },
) => Promise<string>;

export function createVlmClient(config: VlmConfig): AskVision {
  return async (prompt, imageBase64Png, options) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

    const res = await fetch(`${config.url}/chat/completions`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(config.timeoutMs),
      body: JSON.stringify({
        model: config.model,
        temperature: 0,
        max_tokens: options?.maxTokens ?? config.maxTokens,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: `data:image/png;base64,${imageBase64Png}` } },
            ],
          },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Vision model returned ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map((part) => part.text ?? "").join("");
    throw new Error("Vision model returned no text");
  };
}

/** Pull tile numbers out of a model reply such as {"tiles":[1,4,7]} or "1, 4 and 7". */
export function parseTiles(reply: string, tileCount: number): number[] {
  let numbers: unknown[] | null = null;
  const json = reply.match(/\{[\s\S]*\}/);
  if (json) {
    try {
      const parsed = JSON.parse(json[0]);
      if (Array.isArray(parsed?.tiles)) numbers = parsed.tiles;
    } catch {
      // fall through to the plain-number scan
    }
  }
  if (!numbers) {
    if (/\b(none|no tiles|nothing)\b/i.test(reply)) return [];
    numbers = reply.match(/\d+/g) ?? [];
  }
  const tiles = new Set<number>();
  for (const n of numbers) {
    const value = Number(n);
    if (Number.isInteger(value) && value >= 1 && value <= tileCount) tiles.add(value);
  }
  return [...tiles].sort((a, b) => a - b);
}

/** Clean a model's reading of a text CAPTCHA down to the characters to type. */
export function parseText(reply: string): string {
  const firstLine = reply.trim().split(/\r?\n/)[0] ?? "";
  const unquoted = firstLine.replace(/^(answer|text|captcha)\s*[:=]\s*/i, "");
  return unquoted.replace(/[\s"'`*.]/g, "").slice(0, 32);
}
