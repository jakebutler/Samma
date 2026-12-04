import { getSettings } from "../../stores/settingsStore";
import type { EnterpriseTextProvider } from "../../models/ModelRegistry";
import type { InferenceScope } from "../../config/inferenceScopes";

export interface EnterpriseCallSettings {
  apiKey: string;
  bedrockRegion: string;
  bedrockProfile: string;
  bedrockAccessKeyId: string;
  bedrockSecretAccessKey: string;
  bedrockSessionToken: string;
  azureEndpoint: string;
  azureApiVersion: string;
  vertexProject: string;
  vertexLocation: string;
}

export function getEnterpriseCallSettings(
  provider: EnterpriseTextProvider,
  // Kept for signature stability across the BYOK provider registry; BYOK
  // settings are scope-independent in the local-only build.
  _inferenceScope: InferenceScope
): EnterpriseCallSettings {
  const s = getSettings();
  return {
    apiKey: provider === "azure" ? s.azureApiKey : provider === "vertex" ? s.vertexApiKey : "",
    bedrockRegion: s.bedrockRegion,
    bedrockProfile: s.bedrockProfile,
    bedrockAccessKeyId: s.bedrockAccessKeyId,
    bedrockSecretAccessKey: s.bedrockSecretAccessKey,
    bedrockSessionToken: s.bedrockSessionToken,
    azureEndpoint: s.azureEndpoint,
    azureApiVersion: s.azureApiVersion,
    vertexProject: s.vertexProject,
    vertexLocation: s.vertexLocation,
  };
}
