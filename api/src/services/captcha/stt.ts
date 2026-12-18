/**
 * Minimal client for an OpenAI-compatible speech-to-text server (speaches / faster-whisper-server,
 * whisper.cpp server, LocalAI, or any hosted endpoint that speaks /v1/audio/transcriptions).
 */

export interface SttConfig {
  /** Base URL ending in /v1, e.g. http://whisper:8000/v1 */
  url: string;
  model: string;
  apiKey?: string;
  timeoutMs: number;
}

/** Null when CAPTCHA_STT_URL is not set: speech-to-text is off. */
export function sttConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SttConfig | null {
  const url = (env.CAPTCHA_STT_URL || "").trim().replace(/\/+$/, "");
  if (!url) return null;
  return {
    url,
    model: env.CAPTCHA_STT_MODEL || "Systran/faster-whisper-small",
    apiKey: env.CAPTCHA_STT_API_KEY || undefined,
    timeoutMs: Number(env.CAPTCHA_STT_TIMEOUT_MS || 30_000),
  };
}

export type Transcribe = (audio: Uint8Array, filename?: string) => Promise<string>;

export function createSttClient(config: SttConfig): Transcribe {
  return async (audio, filename = "audio.mp3") => {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audio)], { type: "audio/mpeg" }), filename);
    form.append("model", config.model);
    form.append("response_format", "json");
    form.append("temperature", "0");

    const headers: Record<string, string> = {};
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

    const res = await fetch(`${config.url}/audio/transcriptions`, {
      method: "POST",
      headers,
      body: form,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Speech-to-text server returned ${res.status}: ${body.slice(0, 200)}`);
    }
    const raw = await res.text();
    try {
      const data = JSON.parse(raw) as { text?: unknown };
      if (typeof data.text === "string") return data.text;
    } catch {
      // some servers answer plain text
    }
    if (raw.trim() && !raw.trim().startsWith("{")) return raw;
    throw new Error("Speech-to-text server returned no text");
  };
}

/** Clean a transcript down to the words to type: lower case, no punctuation, single spaces. */
export function parseTranscript(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}
