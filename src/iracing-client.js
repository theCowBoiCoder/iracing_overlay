import crypto from 'node:crypto';

const API_BASE = 'https://members-ng.iracing.com';
const DATA_BASE = 'https://members-ng.iracing.com/data';
const TOKEN_URL = 'https://oauth.iracing.com/oauth2/token';
const EXPIRY_MARGIN_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_RATE_LIMIT_SECONDS = 150; // 24 logins an hour, shared by every app using the same client
const REJECTED_WAIT_MS = 60 * 60 * 1000;

export class IRacingClient {
  constructor(config) {
    this.config = config;
    this.accessToken = config.accessToken || '';
    this.refreshToken = config.refreshToken || '';
    this.expiresAt = 0;
    this.pending = null;
    this.blocked = null;
  }

  async getMemberProfile() {
    return this.getJson('/member/info');
  }

  async getJson(path) {
    const token = await this.getAccessToken();
    let response = await this.fetchData(path, token);
    if (response.status === 401 && this.canRenew()) {
      // iRacing ended the session early: renew it and try once more
      if (this.accessToken === token) this.accessToken = '';
      response = await this.fetchData(path, await this.getAccessToken());
    }

    if (!response.ok) {
      throw new Error(`iRacing API ${path} failed with ${response.status}`);
    }

    const body = await response.json();
    if (body?.link) {
      const linked = await fetch(body.link, { headers: { accept: 'application/json' } });
      if (!linked.ok) throw new Error(`iRacing signed data link failed with ${linked.status}`);
      return linked.json();
    }

    return body;
  }

  fetchData(path, token) {
    return fetch(`${DATA_BASE}${path}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json'
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  }

  usesPassword() {
    return ['password_limited', 'pw-limited', 'pw_limited'].includes(this.config.authMode);
  }

  canRenew() {
    return Boolean(this.refreshToken) || this.usesPassword();
  }

  // Calls made during a renewal share it: refresh tokens work only once and logins are limited.
  async getAccessToken() {
    if (this.accessToken && Date.now() < this.expiresAt - EXPIRY_MARGIN_MS) return this.accessToken;

    if (!this.canRenew()) {
      if (this.accessToken) return this.accessToken;
      throw new Error('No iRacing auth method configured');
    }

    if (!this.pending) {
      this.pending = this.renew().finally(() => { this.pending = null; });
    }
    return this.pending;
  }

  async renew() {
    if (this.blocked && Date.now() < this.blocked.until) {
      throw new Error(`${this.blocked.reason} (not trying again until ${new Date(this.blocked.until).toISOString()})`);
    }
    this.blocked = null;

    try {
      if (this.refreshToken) {
        try {
          return await this.refreshAccessToken();
        } catch (error) {
          // Only a refused refresh token means logging in again; it will never work again
          if (!error.rejected || !this.usesPassword()) throw error;
          console.log('iRacing session ended, logging in again:', error.message);
          this.refreshToken = '';
        }
      }
      return await this.passwordLimitedToken();
    } catch (error) {
      if (error.rejected) {
        // Every failed login counts towards a lockout, so don't keep repeating it
        this.blocked = { until: Date.now() + REJECTED_WAIT_MS, reason: error.message };
        console.error('iRacing login rejected. Check the IRACING_ settings in .env, then restart. Next try in 1 hour.', error.message);
      }
      throw error;
    }
  }

  async refreshAccessToken() {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: this.config.clientId,
      client_secret: maskSecret(this.config.clientSecret, this.config.clientId),
      refresh_token: this.refreshToken
    });
    return this.requestToken(body);
  }

  async passwordLimitedToken() {
    const { clientId, clientSecret, username, password } = this.config;
    if (!username || !password) {
      throw new Error('IRACING_USERNAME and IRACING_PASSWORD are required for password_limited auth');
    }

    const body = new URLSearchParams({
      grant_type: 'password_limited',
      client_id: clientId,
      client_secret: maskSecret(clientSecret, clientId),
      username,
      password: maskSecret(password, username),
      scope: 'iracing.auth'
    });
    return this.requestToken(body);
  }

  async requestToken(body) {
    const { clientId, clientSecret } = this.config;
    if (!clientId || !clientSecret) {
      throw new Error('IRACING_CLIENT_ID and IRACING_CLIENT_SECRET are required');
    }

    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json'
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    const token = await response.json().catch(() => ({}));
    if (!response.ok || !token.access_token) throw this.tokenError(response, token);

    this.accessToken = token.access_token;
    // A refresh token works only once, so never keep the old one
    this.refreshToken = token.refresh_token || '';
    this.expiresAt = Date.now() + Number(token.expires_in || 3600) * 1000;
    return this.accessToken;
  }

  tokenError({ status, headers }, body) {
    const detail = body.error_description || body.error || 'unexpected reply';
    const requestId = headers.get('x-request-id');
    const error = new Error(`iRacing OAuth failed with ${status}: ${detail}${requestId ? ` [request ${requestId}]` : ''}`);
    const retryAfter = headers.get('retry-after');

    if (status === 429 || retryAfter || /rate limit/i.test(detail)) {
      const seconds = Number(retryAfter || /retry after (\d+)/i.exec(detail)?.[1]) || DEFAULT_RATE_LIMIT_SECONDS;
      this.blocked = { until: Date.now() + (seconds + 1) * 1000, reason: error.message };
    } else {
      error.rejected = status >= 400 && status < 500;
    }
    return error;
  }
}

function maskSecret(secret, identifier) {
  const normalizedIdentifier = String(identifier).trim().toLowerCase();
  return crypto
    .createHash('sha256')
    .update(`${secret}${normalizedIdentifier}`, 'utf8')
    .digest('base64');
}
