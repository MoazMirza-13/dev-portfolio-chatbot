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

      while (!finished) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // SSE events are separated by a blank line.
        let boundary;
        while ((boundary = buffer.indexOf("\n\n")) !== -1) {
          const rawEvent = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);

          const data = rawEvent
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("");
          if (!data) continue;

          const event = JSON.parse(data) as {
            parts?: ContentPart[];
            done?: boolean;
            error?: string;
          };

          if (event.error) throw new Error(event.error);
          if (event.parts) addParts(event.parts);
          if (event.done) finished = true;
        }
      }

      if (!finished) throw new Error("Stream ended unexpectedly");

      return { parts, interrupted: false };
    } catch (err) {
      const error = err as Error;
      if (error.name === "AbortError") throw error;
      console.error("Gemini error:", error.message);

      // Keep partial text instead of restarting another model.
      if (shownText) return { parts, interrupted: true };
    }
  }

  return null;
}
