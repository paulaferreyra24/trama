import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Clock, Secrets } from "../application/ports.ts";

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }
}

export class NodeSecrets implements Secrets {
  random(bytes: number): string {
    return randomBytes(bytes).toString("base64url");
  }

  hash(secret: string): Uint8Array {
    return createHash("sha256").update(secret, "utf8").digest();
  }

  matches(secret: string, hash: Uint8Array): boolean {
    const candidate = this.hash(secret);
    return candidate.length === hash.length && timingSafeEqual(candidate, hash);
  }
}
