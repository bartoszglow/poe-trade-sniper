import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { errorMessage } from '../util/error-message.js';
import { TradeApiClient } from '../trade-api/trade-api.client.js';
import { CdpPipe } from './cdp-pipe.js';
import { SessionService } from './session.service.js';

export type LoginCaptureState = 'idle' | 'waiting-login' | 'success' | 'failed';

export interface LoginCaptureStatus {
  state: LoginCaptureState;
  detail: string | null;
}

interface CdpCookie {
  name: string;
  value: string;
  domain: string;
}

const POLL_INTERVAL_MS = 5_000;
const CAPTURE_TIMEOUT_MS = 5 * 60_000;

/**
 * In-app login for web mode (D-12): launches the user's REAL Chrome with a
 * dedicated profile on the PoE homepage; the user logs in on the genuine GGG
 * page (credentials never touch us). We attach over the DevTools protocol —
 * invisible to page JS, no automation fingerprint — and poll the cookie jar;
 * once a POESESSID set passes the /my-account probe, the session is saved and
 * Chrome is closed.
 */
@Injectable()
export class LoginCaptureService implements OnApplicationShutdown {
  private readonly logger = new Logger(LoginCaptureService.name);
  private state: LoginCaptureState = 'idle';
  private detail: string | null = null;
  private chrome: ChildProcess | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private startedAtMs = 0;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SessionService) private readonly sessionService: SessionService,
    @Inject(TradeApiClient) private readonly tradeApi: TradeApiClient,
  ) {}

  status(): LoginCaptureStatus {
    return { state: this.state, detail: this.detail };
  }

  start(): LoginCaptureStatus {
    if (this.state === 'waiting-login') return this.status();
    this.cleanup();
    this.startedAtMs = Date.now();

    const profileDir = join(this.config.LOGIN_PROFILE_DIR, 'chrome-login-profile');
    mkdirSync(profileDir, { recursive: true });

    this.chrome = spawn(
      this.config.CHROME_BINARY,
      [
        `--user-data-dir=${profileDir}`,
        // A private pipe, never a TCP port: this channel can read the whole jar.
        '--remote-debugging-pipe',
        '--no-first-run',
        '--no-default-browser-check',
        '--new-window',
        this.config.POE_BASE_URL,
      ],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
    );
    const cdp = new CdpPipe(this.chrome.stdio[3] as Writable, this.chrome.stdio[4] as Readable);
    this.chrome.on('error', (error) => this.fail(`cannot launch Chrome: ${error.message}`));
    this.chrome.on('exit', () => {
      if (this.state === 'waiting-login') this.fail('Chrome window was closed before login');
    });

    this.state = 'waiting-login';
    this.detail = 'log in on the Path of Exile page that just opened';
    this.pollTimer = setInterval(() => {
      void this.poll(cdp).catch((error: unknown) => {
        this.logger.debug(`capture poll: ${errorMessage(error)}`);
      });
    }, POLL_INTERVAL_MS);
    return this.status();
  }

  cancel(): LoginCaptureStatus {
    if (this.state === 'waiting-login') {
      this.state = 'idle';
      this.detail = null;
    }
    this.cleanup();
    return this.status();
  }

  onApplicationShutdown(): void {
    this.cleanup();
  }

  private async poll(cdp: CdpPipe): Promise<void> {
    if (Date.now() - this.startedAtMs > CAPTURE_TIMEOUT_MS) {
      this.fail('login capture timed out (5 min)');
      return;
    }

    const { cookies } = await cdp.send<{ cookies: CdpCookie[] }>('Storage.getCookies', 5_000);
    const { userAgent } = await cdp.send<{ userAgent?: string }>('Browser.getVersion', 3_000);
    const poeCookies = cookies.filter((cookie) => cookie.domain.endsWith('pathofexile.com'));
    if (!poeCookies.some((cookie) => cookie.name === 'POESESSID')) return;

    // Guests carry a POESESSID too — only a passing login probe counts.
    const cookieRecord = Object.fromEntries(
      poeCookies.map((cookie) => [cookie.name, cookie.value]),
    );
    const candidate = {
      cookies: cookieRecord,
      userAgent: userAgent ?? this.config.FALLBACK_USER_AGENT,
      capturedAt: new Date().toISOString(),
    };
    // Probe BEFORE saving: a guest jar must never replace a working session.
    const loggedIn = await this.tradeApi.probeMyAccount(randomUUID(), candidate);
    if (!loggedIn) return; // not logged in yet — keep waiting
    this.sessionService.setFromCookies(candidate.cookies, candidate.userAgent);
    this.sessionService.markProbeResult(true);

    this.state = 'success';
    this.detail = `captured ${poeCookies.length} cookies — logged in`;
    this.cleanup();
    this.logger.log('login capture succeeded');
  }

  private fail(reason: string): void {
    this.state = 'failed';
    this.detail = reason;
    this.cleanup();
    this.logger.warn(`login capture failed: ${reason}`);
  }

  private cleanup(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.chrome && !this.chrome.killed) {
      this.chrome.removeAllListeners('exit');
      this.chrome.kill();
    }
    this.chrome = null;
  }
}
