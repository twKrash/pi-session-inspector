import { createTrackingStorage } from "../storage/tracking.ts";
import { startTracking } from "./tracking.ts";

/** Starts Inspector tracking through Pi's public marker append seam. */
export async function trackPiSession({
  root,
  sessionId,
  sessionFile,
  sourceFile,
  appendEntry,
  revalidateSession,
}: {
  root: string;
  sessionId: string;
  sessionFile?: string;
  sourceFile: string;
  appendEntry(type: string, data: unknown): void;
  revalidateSession(): boolean;
}): Promise<boolean> {
  try {
    return await startTracking(
      createTrackingStorage({
        root,
        sessionId,
        sourceFile,
        sessionFile,
        appendEntry,
      }),
      sessionId,
      revalidateSession,
    );
  } catch {
    return false;
  }
}
