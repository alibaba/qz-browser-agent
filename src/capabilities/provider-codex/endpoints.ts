export const OPENAI_CODEX_DEFAULT_BASE_URL = "https://chatgpt.com/backend-api";
const OPENAI_CODEX_RESPONSES_CLIENT_VERSION = "0.0.0";
const OPENAI_CODEX_MODELS_CLIENT_VERSION = "0.169.0";

export function resolveCodexEndpoint(baseUrl: unknown) {
  const raw = String(baseUrl || OPENAI_CODEX_DEFAULT_BASE_URL).trim();
  try {
    const url = new URL(raw);
    const path = url.pathname.replace(/\/+$/, "");
    if (path.endsWith("/codex/responses")) url.pathname = path;
    else if (path.endsWith("/codex")) url.pathname = `${path}/responses`;
    else url.pathname = `${path}/codex/responses`.replace(/\/{2,}/g, "/");
    return withCodexClientVersion(url.href, OPENAI_CODEX_RESPONSES_CLIENT_VERSION);
  } catch(_e) {
    const endpoint = String(raw || OPENAI_CODEX_DEFAULT_BASE_URL).replace(/\/+$/, "");
    if (endpoint.endsWith("/codex/responses")) return withCodexClientVersion(endpoint, OPENAI_CODEX_RESPONSES_CLIENT_VERSION);
    if (endpoint.endsWith("/codex")) return withCodexClientVersion(`${endpoint}/responses`, OPENAI_CODEX_RESPONSES_CLIENT_VERSION);
    return withCodexClientVersion(`${endpoint}/codex/responses`, OPENAI_CODEX_RESPONSES_CLIENT_VERSION);
  }
}

export function resolveCodexModelsEndpoint(baseUrl: unknown) {
  const raw = String(baseUrl || OPENAI_CODEX_DEFAULT_BASE_URL).trim();
  try {
    const url = new URL(raw);
    const path = url.pathname.replace(/\/+$/, "");
    if (path.endsWith("/codex/models")) url.pathname = path;
    else if (path.endsWith("/codex/responses")) url.pathname = path.replace(/\/responses$/, "/models");
    else if (path.endsWith("/codex")) url.pathname = `${path}/models`;
    else url.pathname = `${path}/codex/models`.replace(/\/{2,}/g, "/");
    return withCodexClientVersion(url.href, OPENAI_CODEX_MODELS_CLIENT_VERSION, OPENAI_CODEX_RESPONSES_CLIENT_VERSION);
  } catch(_e) {
    const endpoint = String(raw || OPENAI_CODEX_DEFAULT_BASE_URL).replace(/\/+$/, "");
    if (endpoint.endsWith("/codex/models")) return withCodexClientVersion(endpoint, OPENAI_CODEX_MODELS_CLIENT_VERSION, OPENAI_CODEX_RESPONSES_CLIENT_VERSION);
    if (endpoint.endsWith("/codex/responses")) return withCodexClientVersion(`${endpoint.replace(/\/responses$/, "")}/models`, OPENAI_CODEX_MODELS_CLIENT_VERSION, OPENAI_CODEX_RESPONSES_CLIENT_VERSION);
    if (endpoint.endsWith("/codex")) return withCodexClientVersion(`${endpoint}/models`, OPENAI_CODEX_MODELS_CLIENT_VERSION, OPENAI_CODEX_RESPONSES_CLIENT_VERSION);
    return withCodexClientVersion(`${endpoint}/codex/models`, OPENAI_CODEX_MODELS_CLIENT_VERSION, OPENAI_CODEX_RESPONSES_CLIENT_VERSION);
  }
}

function withCodexClientVersion(endpoint: string, clientVersion: string, replaceDefaultVersion = "") {
  try {
    const url = new URL(endpoint);
    const existing = url.searchParams.get("client_version");
    if (!url.searchParams.has("client_version") || (replaceDefaultVersion && existing === replaceDefaultVersion)) {
      url.searchParams.set("client_version", clientVersion);
    }
    return url.href;
  } catch(_e) {
    const separator = String(endpoint || "").includes("?") ? "&" : "?";
    return `${endpoint}${separator}client_version=${encodeURIComponent(clientVersion)}`;
  }
}

