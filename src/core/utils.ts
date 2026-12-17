import type { GenerateContentResponse, GoogleGenAI } from "@google/genai";

type GenerateContentOptions = Omit<
  Parameters<GoogleGenAI["models"]["generateContent"]>[0],
  "model"
> & {
  model: string | string[];
};

export function extractText(response: GenerateContentResponse) {
  if (response.text) return response.text;
  if (response.candidates?.length) {
    return response.candidates
      .map((c) => c.content?.parts?.map((p) => p.text).join(" "))
      .join("\n");
  }
  return "";
}

export function limitedText(readme: string, maxLength = 2000) {
  if (!readme) return "No README available.";

  // Remove badges and images
  let clean = readme.replace(/!\[.*?\]\(.*?\)/g, "").replace(/<img[^>]*>/g, "");

  // Truncate
  if (clean.length > maxLength) {
    clean = clean.slice(0, maxLength) + "\n\n...(truncated)";
  }

  return clean;
}

export async function safeGenerateContent(
  apiUrl: string,
  options: GenerateContentOptions,
) {
  const models = Array.isArray(options.model) ? options.model : [options.model];

  for (const model of models) {
    try {
      const response = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...options, model }),
      });

      if (!response.ok) {
        throw new Error(
          `Proxy error for ${model}: ${response.status} ${response.statusText}`,
        );
      }

      return await response.json();
    } catch (err) {
      const error = err as Error;
      console.error("Gemini error:", error.message);
    }
  }

  return {
    candidates: [
      {
        content: {
          parts: [
            {
              text: "⚠️ Sorry, I couldn’t process that request right now. Try a different question or the model might get overloaded. Please try again later.",
            },
          ],
        },
      },
    ],
  };
}

export type ContentPart = {
  text?: string;
  thought?: boolean;
  functionCall?: { name?: string; args?: Record<string, unknown> };
  [key: string]: unknown;
};

export type StreamResult = {
  parts: ContentPart[];
  /** True when the stream ended early. */
  interrupted: boolean;
};

/** Extract visible text and skip thinking parts. */
export function partsToText(parts: ContentPart[]) {
  return parts
    .filter((p) => typeof p.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("");
}

/** Reads SSE responses and falls back to normal JSON when needed. */
export async function streamGenerateContent(
  apiUrl: string,
  options: GenerateContentOptions,
  onText: (text: string) => void,
  signal?: AbortSignal,
): Promise<StreamResult | null> {
  const models = Array.isArray(options.model) ? options.model : [options.model];

  for (const model of models) {
    const parts: ContentPart[] = [];
    let shownText = "";

    const addParts = (newParts: ContentPart[]) => {
      parts.push(...newParts);
      const text = partsToText(parts);
      if (text !== shownText) {
        shownText = text;
        onText(text);
      }
    };

    try {
      const response = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...options, model, stream: true }),
        signal,
      });

      if (!response.ok) {
        throw new Error(
          `Proxy error for ${model}: ${response.status} ${response.statusText}`,
        );
      }

      const contentType = response.headers.get("Content-Type") || "";

      // Support older proxies that return normal JSON.
      if (!contentType.includes("text/event-stream") || !response.body) {
        const json = (await response.json()) as GenerateContentResponse;
        addParts((json.candidates?.[0]?.content?.parts ?? []) as ContentPart[]);
        return { parts, interrupted: false };
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finished = false;

      const processEvent = (rawEvent: string) => {
        const data = rawEvent
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");

        if (!data) return;

        const event = JSON.parse(data) as {
          parts?: ContentPart[];
          replace?: boolean;
          done?: boolean;
          error?: string;
        };

        if (event.error) throw new Error(event.error);
        if (event.replace) {
          parts.length = 0;
          shownText = "";
        }
        if (event.parts) addParts(event.parts);
        if (event.done) finished = true;
      };

      const processBufferedEvents = () => {
        let separator: RegExpMatchArray | null;
        while (!finished && (separator = buffer.match(/\r?\n\r?\n/))) {
          const boundary = separator.index ?? -1;
          if (boundary < 0) break;

          processEvent(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + separator[0].length);
        }
      };

      while (!finished) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        processBufferedEvents();
      }

      // Flush a final UTF-8 sequence and accept an event without a trailing blank line.
      buffer += decoder.decode();
      processBufferedEvents();
      if (!finished && buffer.trim()) processEvent(buffer);

      if (!finished) throw new Error("Stream ended unexpectedly");

      return { parts, interrupted: false };
    } catch (err) {
      const error = err as Error;
      if (error.name === "AbortError") throw error;
      console.error("Gemini error:", error.message);

      // Recover from a truncated upstream stream with a complete response.
      try {
        const fallbackResponse = await fetch(apiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...options, model, stream: false }),
          signal,
        });

        if (!fallbackResponse.ok) {
          throw new Error(
            `Fallback error for ${model}: ${fallbackResponse.status} ${fallbackResponse.statusText}`,
          );
        }

        const fallbackJson = (await fallbackResponse.json()) as GenerateContentResponse;
        const fallbackParts = (fallbackJson.candidates?.[0]?.content?.parts ??
          []) as ContentPart[];

        if (fallbackParts.length) {
          parts.length = 0;
          shownText = "";
          addParts(fallbackParts);
          return { parts, interrupted: false };
        }
      } catch (fallbackError) {
        if ((fallbackError as Error).name === "AbortError") throw fallbackError;
        console.error("Gemini fallback error:", (fallbackError as Error).message);
      }

      // Keep partial text instead of restarting another model.
      if (shownText) return { parts, interrupted: true };
    }
  }

  return null;
}
