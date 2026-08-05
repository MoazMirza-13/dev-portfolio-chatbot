import { GenerateContentResponse } from "@google/genai";
import { functionDeclarations } from "./functionDefs";
import { extractText, safeGenerateContent } from "./utils";
import { executeFunction } from "./functionExec";
import { Config } from "./types";

export async function handleUserQuery(
  userPrompt: string,
  portfolio_config: Config,
  history: { role: "user" | "model"; text: string }[] = [],
) {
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

  try {
    let contents = [
      ...history.map((m) => ({
        role: m.role,
        parts: [{ text: m.text }],
      })),
      {
        role: "user",
        parts: [{ text: userPrompt }],
      },
    ];

    const config = {
      systemInstruction: systemMessage,
      tools: [{ functionDeclarations }],
      temperature: 0.7,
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

    // Step 1: Ask AI
    const response = await safeGenerateContent(portfolio_config.apiUrl, {
      model: models,
      contents,
      config,
    });

    // Step 2: Handle function calls with proper null checking
    if (
      !response.candidates ||
      !response.candidates[0] ||
      !response.candidates[0].content
    ) {
      return `⚠️ Sorry, I couldn't get a proper response from the AI. Please try again.`;
    }

    const firstCandidate = response.candidates[0];
    const candidateContent = firstCandidate.content;

    const functionCalls =
      candidateContent?.parts
        ?.filter((part: any) => part.functionCall)
        .map((part: any) => part.functionCall) ?? [];

    if (functionCalls.length) {
      for (const functionCall of functionCalls) {
        try {
          const result = await executeFunction(functionCall, portfolio_config);

          contents.push(
            candidateContent as { role: string; parts: { text: string }[] },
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
          contents.push(
            candidateContent as { role: string; parts: { text: string }[] },
          );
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

      // Step 3: Final AI response
      const finalResponse = await safeGenerateContent(portfolio_config.apiUrl, {
        model: models,
        contents,
        config: {
          systemInstruction: systemMessage,
          temperature: 0.7,
        },
      });

      return extractText(finalResponse as GenerateContentResponse);
    }

    // No function calls → direct answer
    return extractText(response as GenerateContentResponse);
  } catch (error) {
    // Fallback answer
    return `⚠️ Sorry, I couldn't process that request right now. Try a different question or the model might get overloaded. Please try again later.`;
  }
}
