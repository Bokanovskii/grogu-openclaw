/**
 * Browser profile defaults shared by SDK consumers.
 */
export type {
  ResolvedBrowserConfig,
  ResolvedBrowserProfile,
  ResolvedBrowserTabCleanupConfig,
} from "./browser-types.js";

/** Default global browser plugin enabled state. */
export const DEFAULT_OPENCLAW_BROWSER_ENABLED = true;
/** Default setting for model/tool browser page evaluation. */
export const DEFAULT_BROWSER_EVALUATE_ENABLED = true;
/** Default browser profile accent color shown in UI surfaces. */
export const DEFAULT_OPENCLAW_BROWSER_COLOR = "#FF4500";
/** Default OpenClaw-managed browser profile name. */
export const DEFAULT_OPENCLAW_BROWSER_PROFILE_NAME = "openclaw";
/** Default browser profile selected when config omits a profile name. */
export const DEFAULT_BROWSER_DEFAULT_PROFILE_NAME = "openclaw";
/** Default timeout for browser actions issued through the browser plugin. */
export const DEFAULT_BROWSER_ACTION_TIMEOUT_MS = 60_000;
/** Default maximum AI snapshot text captured from browser pages. */
export const DEFAULT_AI_SNAPSHOT_MAX_CHARS = 80_000;
/**
 * Portable SDK compatibility default; the browser plugin owns platform-aware runtime paths.
 */
export const DEFAULT_UPLOAD_DIR = "/tmp/openclaw/uploads";
