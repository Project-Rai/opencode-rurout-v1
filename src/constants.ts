export { API_KEY_ENV, BASE_URL_ENV, DEFAULT_BASE_URLS, PROVIDER_ID, PROVIDER_NAME, SHOW_KEY_LABEL } from "./branding.js";
// A domain that failed is tried last for this long, then primary order resumes.
export const DOMAIN_SUSPECT_MS = 5 * 60 * 1000;
export const DISCOVERY_TIMEOUT_MS = 15000;
export const PROVIDER_PACKAGE = "@opencode/ai/providers/openai";
export const FALLBACK_CONTEXT = 200000;
export const FALLBACK_OUTPUT = 32000;
