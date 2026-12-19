export interface Env {
  DB: D1Database
  /** Set by the Node entrypoint; Workers/Pages leave it unset (Cloudflare). */
  RUNTIME?: 'cloudflare' | 'node'
  /**
   * Node/Docker only: number of trusted reverse-proxy hops that append to
   * X-Forwarded-For (default 1). Use 0 when the app is exposed directly and the
   * peer address recorded by the Node entrypoint is authoritative.
   */
  TRUSTED_PROXY_HOPS?: string
  BUCKET?: R2Bucket
  APP_PASSWORD: string
  TOKEN_ENC_KEY: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  GOOGLE_MAIL_CLIENT_ID?: string
  GOOGLE_MAIL_CLIENT_SECRET?: string
  MICROSOFT_CLIENT_ID?: string
  MICROSOFT_CLIENT_SECRET?: string
  MICROSOFT_TENANT?: string
  RELAY_PROVIDER?: string
  RELAY_API_KEY?: string
  RELAY_API_SECRET?: string
  MAILGUN_DOMAIN?: string
  MAILGUN_REGION?: string
  SMTP2GO_API_KEY?: string
  VAPID_PUBLIC_KEY?: string
  VAPID_PRIVATE_KEY?: string
  VAPID_SUBJECT?: string
  CRON_SECRET?: string
  /** Public origin used by the cron worker / Node scheduler. */
  APP_URL?: string
  /** Set to `off` to stop the outbound check for new releases. */
  UPDATE_CHECK?: string
  /** Optional GitHub token, only used to raise the release-check rate limit. */
  GITHUB_TOKEN?: string
}
