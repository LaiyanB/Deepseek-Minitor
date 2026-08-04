import { createServer } from "node:net";

export interface PickedPort {
  port: number;
  message: string | null;
}

/**
 * Try to find an available port starting from `preferred`.
 * If the preferred port is taken, probes the next `range` ports.
 * If none of them work, returns port 0 (OS-assigned).
 *
 * @param preferred - The port to try first (e.g. 8716)
 * @param range - How many additional ports to probe if preferred is busy (default 10)
 * @returns An object with the picked port and a human-readable message (null if using preferred)
 */
export async function tryPickPort(preferred: number, range = 10): Promise<PickedPort> {
  if (await isPortFree(preferred)) {
    return { port: preferred, message: null };
  }

  for (let offset = 1; offset <= range; offset++) {
    const candidate = preferred + offset;
    if (await isPortFree(candidate)) {
      return {
        port: candidate,
        message: `端口 ${preferred} 被占用，已自动切换到 ${candidate}`
      };
    }
  }

  // Last resort: let the OS pick any free port
  const osPort = await pickOsPort();
  if (osPort !== null) {
    return {
      port: osPort,
      message: `端口 ${preferred} 及附近端口均被占用，已自动分配到端口 ${osPort}`
    };
  }

  // Should never happen on a normal system
  return {
    port: 0,
    message: `端口 ${preferred} 及附近端口均不可用，请检查网络配置`
  };
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, "127.0.0.1");
  });
}

function pickOsPort(): Promise<number | null> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(null));
    server.once("listening", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : null;
      server.close(() => resolve(port));
    });
    server.listen(0, "127.0.0.1");
  });
}
