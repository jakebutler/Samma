// Local-only fork: managed-enterprise identity was deleted with the cloud-account
// surface. These types remain only for the transcription-route resolution shape.
import type { InferenceScope } from "../config/inferenceScopes";

export type ManagedEnterpriseProvider = "bedrock" | "azure" | "openai-compatible" | "anthropic";
export type ManagedEnterpriseProviderMode = "disabled" | "managed_default" | "managed_required";
export type EnterpriseSetupMode = "auto" | "managed" | "manual";

export type ManagedTranscriptionScope = "transcription";
export type ManagedEnterpriseScope = InferenceScope | ManagedTranscriptionScope;

export interface ManagedEnterpriseRequestContext {
  accountId: string;
  workspaceId: string;
  authGeneration: number;
  setupMode: EnterpriseSetupMode;
  inferenceScope: ManagedEnterpriseScope;
  provider: ManagedEnterpriseProvider;
  generation: number;
  providerVersion: number;
  operation?: "batch" | "realtime";
}

export type ManagedEnterpriseScopeResolution =
  | { kind: "manual" }
  | { kind: "error"; code: string; message: string; messageKey?: string };
