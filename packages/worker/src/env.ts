export interface Env {
  DB: D1Database;
  PHOTOS: KVNamespace;
  ASSETS: Fetcher;
  SETUP_CODE?: string;
  GRAPH_BASE: string;
  /** Optional "Connect Instagram" button: the Instagram app ID and secret from Meta's "API setup with Instagram login". */
  IG_APP_ID?: string;
  IG_APP_SECRET?: string;
  /** Overridable in tests. */
  IG_OAUTH_BASE?: string;
  IG_API_BASE?: string;
}
