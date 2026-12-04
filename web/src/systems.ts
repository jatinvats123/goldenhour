import type { RoutingWhere } from "./types";

// Each gateway's Graftcode Vision page (its http port, see docker-compose.yml).
export const VISION_PORT = { java: 7102, dotnet: 7202, python: 7302, node: 7402, routing: 7502 } as const;

export const visionUrl = (port: number) => `http://localhost:${port}/GV`;

/** "Java 21.0.13.1 (Microsoft)" -> "21.0.13.1"; a runtime that did not answer shows as offline. */
export function version(info?: string) {
  return info?.match(/\d+(\.\d+)+/)?.[0] ?? "offline";
}

/** The first `parts` numbers of a version: "3.12.16" -> "3.12" for parts = 2. */
export function shortVersion(info: string | undefined, parts: number) {
  const v = version(info);
  return v === "offline" ? v : v.split(".").slice(0, parts).join(".");
}

/** Where road routing runs, in words, and the Vision page that shows it. */
export function routingPlace(where?: RoutingWhere) {
  const mode = where?.mode ?? "offline";
  return {
    mode,
    label: mode === "in-process" ? "in-process" : mode === "service" ? "own service" : "offline",
    // In-process, routing is part of the engine's module, so the engine's Vision page lists it.
    vision: visionUrl(mode === "in-process" ? VISION_PORT.python : VISION_PORT.routing),
  };
}
