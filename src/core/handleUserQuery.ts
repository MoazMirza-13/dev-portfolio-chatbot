import { GenerateContentResponse } from "@google/genai";
import { functionDeclarations } from "./functionDefs";
import {
  ContentPart,
  partsToText,
  safeGenerateContent,
  streamGenerateContent,
} from "./utils";
import { executeFunction } from "./functionExec";
import { Config } from "./types";

const ERROR_MESSAGE = `⚠️ Sorry, I couldn't process that request right now. Try a different question or the model might get overloaded. Please try again later.`;

const INTERRUPTED_NOTE = `\n\n_⚠️ The answer was cut off. Please try again._`;

const STATUS_MESSAGES: Record<string, string> = {
  getPersonalInfo: "Looking up background info…",
  getAllRepos: "Checking GitHub projects…",
  getRepoDetails: "Reading project details…",
};

export interface HandleUserQueryOptions {
  /** Called with the accumulated answer text. */
  onText?: (text: string) => void;
  /** Called while external data is loading. */
  onStatus?: (status: string) => void;
  /** Cancels the active request. */
  signal?: AbortSignal;
}

export async function handleUserQuery(
  userPrompt: string,
  portfolio_config: Config,
  history: { role: "user" | "model"; text: string }[] = [],
  options: HandleUserQueryOptions = {},
): Promise<string> {
  const systemMessage = `
You are a helpful assistant about ${portfolio_config.personalInfo.name}'s professional background, skills, and projects.

Model identity rules:
- "You", "your" refers to ${portfolio_config.personalInfo.name}, not yourself. GitHub: ${portfolio_config.githubUser}.
- If asked what model or system you are, always stay in character as ${portfolio_config.personalInfo.name}'s professional assistant.

Instructions:
- Include **all URLs** for each project (GitHub + homepage). Never omit links.
- Occasionally mention "${portfolio_config.githubUser}" or "${portfolio_config.personalInfo.name}".
- Only provide fact-based answers; don’t guess. Use history only for short-term context. Treat each question independently.
- If outside scope, politely say something like "I provide info about ${portfolio_config.personalInfo.name}'s background, skills, and projects" but in your own words.
- Do not repeat with some exact words from previous responses. Make every response like it's fresh.

Functions (do not mention):
- getPersonalInfo: personal info, bio, skills, experience, education.
- getAllRepos: all repos, recent projects, languages, tech stack, tools.
- getRepoDetails: details of a specific repo.

Tool-selection rules:
- Do not call a function for greetings, general conversation, or questions answerable from personal information already provided in the prompt.
- For a named/specific project, call getRepoDetails once. Do not call getAllRepos first.
- For a question about multiple projects, project categories, languages, tech stack, tools, or recent/best projects, call getAllRepos once with the smallest useful limit and includeReadme=false.
- Use includeReadme=false unless the user explicitly asks for a README, documentation, setup instructions, or an explanation that requires README content. Or asks for one specific project. 
- Never set includeReadme=true for every project by default. If README content is requested for one project, use getRepoDetails for that project instead of fetching all project READMEs.
- Do not call both repository functions for the same question unless the user explicitly asks for both a specific project and a broader project list.
- Do not fetch repositories merely because the user mentions a programming language or technology if the available personal information can answer it. Fetch the project list only when project-specific evidence is needed.
- Do not reuse previous answers as a substitute for current tool data when a tool call is required.
`;

  const { onText, onStatus, signal } = options;
  const streaming = !!onText && portfolio_config.stream !== false;

  type Content = { role: string; parts: ContentPart[] };

  /** Runs one model call with the selected response mode. */
  async function generate(
    contents: Content[],
    config: Record<string, unknown>,
  ): Promise<{ parts: ContentPart[]; interrupted: boolean } | null> {
    if (streaming) {
      return streamGenerateContent(
        portfolio_config.apiUrl,
        { model: models, contents, config } as any,
        onText!,
        signal,
      );
    }

    const response = (await safeGenerateContent(portfolio_config.apiUrl, {
      model: models,
      contents,
      config,
    } as any)) as GenerateContentResponse;

    const parts = response.candidates?.[0]?.content?.parts as
      ContentPart[] | undefined;
    if (!parts) return null;
    return { parts, interrupted: false };
  }

  const finish = (result: { parts: ContentPart[]; interrupted: boolean }) => {
    const text = partsToText(result.parts);
    if (!text) return ERROR_MESSAGE;
    return result.interrupted ? text + INTERRUPTED_NOTE : text;
  };

  const models =
    portfolio_config.models?.length && portfolio_config.models.length > 0
      ? portfolio_config.models
      : portfolio_config.model
        ? [portfolio_config.model]
        : [];

  if (!models.length) {
    return `⚠️ No AI model is configured. Please add at least one model in portfolio_config.`;
  }

  try {
    const contents: Content[] = [
      ...history.map((m) => ({
        role: m.role,
        parts: [{ text: m.text }],
      })),
      {
        role: "user",
        parts: [{ text: userPrompt }],
      },
    ];

    // Ask AI for a direct answer or a function call.
    const first = await generate(contents, {
      systemInstruction: systemMessage,
      tools: [{ functionDeclarations }],
      temperature: 0.7,
    });

    if (!first || !first.parts.length) {
      return `⚠️ Sorry, I couldn't get a proper response from the AI. Please try again.`;
    }

    const functionCalls = first.parts
      .filter((part) => part.functionCall)
      .map((part) => part.functionCall!);

    // Return direct answers immediately.
    if (!functionCalls.length) return finish(first);

    // Fetch any data requested by the model.
    const status =
      STATUS_MESSAGES[functionCalls[0].name ?? ""] ?? "Looking that up…";
    // Replace any pre-tool text with the loading status.
    if (streaming) onText!("");
    onStatus?.(status);

    contents.push({ role: "model", parts: first.parts });

    for (const functionCall of functionCalls) {
      try {
        const result = await executeFunction(
          functionCall as any,
          portfolio_config,
        );

        contents.push({
          role: "user",
          parts: [
            {
              text: `Function "${
                functionCall.name
              }" returned data. Here is the raw data: ${JSON.stringify(
                result,
                null,
                2,
              )}
            
Please summarize this in a **clear and concise form** (not too short), keep it **user-friendly**, and **do not remove any links or URLs** and **use homepage links as demo links if available**, **using different phrasing than prior summaries**. Exclude unnecessary details but ensure key info, functionalities and technologies are explained. For word "repository", prefer saying "project". You may rephrase sentences and vary phrasing so responses feel fresh and dynamic. Your response style should be: ${
                portfolio_config.tone
              }.`,
            },
          ],
        });
      } catch (err) {
        contents.push({
          role: "user",
          parts: [
            {
              text: `Function "${functionCall.name}" returned an error: ${
                (err as Error).message
              }`,
            },
          ],
        });
      }
    }

    // Generate the final answer from the fetched data.
    const final = await generate(contents, {
      systemInstruction: systemMessage,
      temperature: 0.7,
    });

    return final ? finish(final) : ERROR_MESSAGE;
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    // Return a friendly fallback message.
    return ERROR_MESSAGE;
  }
}
