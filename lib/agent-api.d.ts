export type AgentApiProvider = "claude" | "codex" | "antigravity";

export type AgentApiProviderState = {
  provider: AgentApiProvider;
  enabled: boolean;
  hasApiKey: boolean;
  maskedKey: string;
  baseUrl: string;
  model: string;
  authStyle: "api_key" | "bearer";
  modelProviderId: string;
  wireApi: "responses" | "chat" | "";
  extraEnv: Record<string, string>;
  extraEnvMasked: Record<string, string>;
  updatedAt: string | null;
  nativeDetected: boolean;
  nativeSummary: string;
};

export type HostAgentApiResponse = {
  ok: true;
  host: string;
  platform: string;
  envFilePath: string;
  envFileExists: boolean;
  providers: Record<AgentApiProvider, AgentApiProviderState>;
};

export const API_PROVIDERS: AgentApiProvider[];
export const CODEX_WIRE_APIS: Array<"responses" | "chat">;
export const CLAUDE_AUTH_STYLES: Array<"api_key" | "bearer">;
export const DEFAULT_PROVIDER_ENDPOINTS: Record<AgentApiProvider, string>;

export function maskApiKey(raw: string): string;
export function normalizeBaseUrl(raw: string): string;
export function normalizeModelProviderId(raw: string, fallback?: string): string;
export function normalizeExtraEnv(raw: unknown): Record<string, string>;
export function normalizeAgentApiSavePayload(body?: Record<string, unknown>): {
  provider: AgentApiProvider;
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKey?: string;
  clearApiKey: boolean;
  authStyle: "api_key" | "bearer";
  modelProviderId: string;
  wireApi: "responses" | "chat" | "";
  extraEnv: Record<string, string>;
};
export function isSecretEnvKey(key: string): boolean;
