import { createProvider, type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";

/** Pi stores a session's model as { provider, modelId }. This provider owns the chat model. */
export const CHAT_PROVIDER_ID = "reco";

/** The part of agents' createAI() result this module uses. */
export interface AiFactory {
  (model: Model<Api>): Model<Api>;
  provider: Provider;
}

/**
 * A pi-ai model object for a Gemini model that pi-ai's registry does not list
 * yet, such as `gemini-helium`. pi-ai 1.10 knows Gemini 3.8 Flash, so its
 * entry supplies the wire metadata (api, thinking levels, input limits).
 * Google's model card for gemini-helium: version 3.0, 1,048,576 input and
 * 65,536 output tokens, thinking. An id the registry does list keeps its own entry.
 */
export function geminiModel(modelId: string): Model<"google-generative-ai"> {
  const models = Object.values(GOOGLE_MODELS) as Model<"google-generative-ai">[];
  const own = models.find((m) => m.id === modelId);
  if (own) return { ...own, provider: CHAT_PROVIDER_ID };
  const template = models.find((m) => m.id === "gemini-3.8-flash");
  if (!template) throw new Error("pi-ai has no gemini-3.8-flash entry to build the chat model from");
  return {
    ...template,
    id: modelId,
    name: modelId,
    provider: CHAT_PROVIDER_ID,
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  };
}

/**
 * A provider that lists the chat model and streams it through agents'
 * Cloudflare provider: AI Gateway's google-ai-studio path, with the key the
 * gateway holds (BYOK). The model's Google baseUrl picks that path.
 */
export function chatProvider(ai: AiFactory, modelId: string): Provider {
  const model = ai(geminiModel(modelId));
  return createProvider({
    id: CHAT_PROVIDER_ID,
    name: "Reco chat model",
    auth: { apiKey: { name: "AI Gateway (the AI binding)", resolve: async () => ({ auth: {} }) } },
    models: [model],
    api: {
      stream: (m, context, options) => ai.provider.stream(m, context, options),
      streamSimple: (m, context, options) => ai.provider.streamSimple(m, context, options),
    },
  });
}
