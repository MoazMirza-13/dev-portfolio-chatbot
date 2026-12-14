import { GoogleGenAI } from "@google/genai";

export const config = {
  runtime: "edge", // for vercel serverless fn
};

export default async function handler(req: Request): Promise<Response> {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };

  // Handle preflight request
  if (req.method === "OPTIONS") {
    return new Response(null, { headers });
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers,
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    return new Response(JSON.stringify({ error: "Missing GEMINI_API_KEY" }), {
      status: 500,
      headers,
    });
  }

  try {
    const { model, contents, config, stream } = (await req.json()) as {
      model: string;
      contents: Array<{
        role: "user" | "model";
        parts: Array<{ text: string }>;
      }>;
      config?: Record<string, unknown>;
      stream?: boolean;
    };

    if (!model || !contents) {
      return new Response(
        JSON.stringify({ error: "Missing required parameters" }),
        { status: 400, headers },
      );
    }

    const genAI = new GoogleGenAI({ apiKey });

    if (!stream) {
      const response = await genAI.models.generateContent({
        model,
        contents,
        config,
      });

      return new Response(JSON.stringify(response), { status: 200, headers });
    }

    // Send streamed chunks as Server-Sent Events.
    const iterator = (
      await genAI.models.generateContentStream({ model, contents, config })
    )[Symbol.asyncIterator]();

    // Wait for the first chunk so model errors use the fallback path.
    const first = await iterator.next();

    const encoder = new TextEncoder();
    const send = (controller: ReadableStreamDefaultController, data: unknown) =>
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));

    const body = new ReadableStream({
      async start(controller) {
        try {
          let result = first;
          while (!result.done) {
            const parts = result.value.candidates?.[0]?.content?.parts;
            if (parts?.length) send(controller, { parts });
            result = await iterator.next();
          }
          send(controller, { done: true });
        } catch (error) {
          console.error("Gemini stream error:", error);
          send(controller, { error: "Stream interrupted" });
        } finally {
          controller.close();
        }
      },
      async cancel() {
        await iterator.return?.(undefined);
      },
    });

    return new Response(body, {
      status: 200,
      headers: {
        ...headers,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  } catch (error) {
    console.error("Gemini error:", error);
    return new Response(
      JSON.stringify({ error: "Failed to generate content" }),
      { status: 500, headers },
    );
  }
}
