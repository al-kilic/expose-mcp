import http from "node:http";

export interface ExposeAppStatus {
  running: boolean;
  port?: number;
  note?: string;
}

const CACHE_TTL_MS = 15_000;
const PROBE_TIMEOUT_MS = 300;

function probePort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/v2/settings/permissions",
        method: "GET",
        timeout: PROBE_TIMEOUT_MS,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );

    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => {
      resolve(false);
    });
    req.end();
  });
}

export class ExposeHandoffDetector {
  private readonly explicitPort?: number;
  private cached: { status: ExposeAppStatus; expiresAt: number } | null = null;

  constructor(explicitPort?: number) {
    this.explicitPort = explicitPort;
  }

  private candidatePorts(): number[] {
    if (this.explicitPort !== undefined) {
      return [this.explicitPort];
    }
    return [4757, 4747];
  }

  invalidate(): void {
    this.cached = null;
  }

  async detect(forceRefresh = false): Promise<ExposeAppStatus> {
    const now = Date.now();
    if (!forceRefresh && this.cached && now < this.cached.expiresAt) {
      return this.cached.status;
    }

    let result: ExposeAppStatus = { running: false };
    for (const port of this.candidatePorts()) {
      const ok = await probePort(port);
      if (ok) {
        result = {
          running: true,
          port,
          note: "exposé is running on this Mac (port " + port + "); visual browsing, Faces, Looks, and Composer are available in the app.",
        };
        break;
      }
    }

    this.cached = {
      status: result,
      expiresAt: now + CACHE_TTL_MS,
    };
    return result;
  }
}
