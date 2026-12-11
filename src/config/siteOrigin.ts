/**
 * Public Sammā site URLs. Origin lives in productHelpFallback so the packaged
 * main-process help helper stays self-contained; this module adds path helpers
 * for the renderer and menu.
 */
import { DOCS_ORIGIN, SITE_ORIGIN } from "../helpers/productHelpFallback.js";

export { DOCS_ORIGIN, SITE_ORIGIN };
export const TERMS_URL = `${SITE_ORIGIN}/terms`;
export const PRIVACY_URL = `${SITE_ORIGIN}/privacy`;
export const HOME_URL = SITE_ORIGIN;
export const GITHUB_REPO_URL = "https://github.com/jakebutler/Samma";
