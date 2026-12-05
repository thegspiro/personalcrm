import { describe, expect, it, vi } from "vitest";

// Only the pure boundary check is exercised here; the session lookup needs a
// request and a database (tests/integration/cards-labels.test.ts).
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("@/server/db/client", () => ({ prisma: {} }));
vi.mock("@/server/auth/session", () => ({
  SESSION_COOKIE: "pcrm_session",
  hashSessionToken: (token: string) => token,
}));

const { REAUTH_WINDOW_MS, isReauthFresh } = await import("@/server/auth/recent-reauth");

describe("password re-entry window", () => {
  const now = new Date(Date.UTC(2026, 11, 5, 15));
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it("is ten minutes long", () => {
    expect(REAUTH_WINDOW_MS).toBe(10 * 60 * 1000);
  });

  it("is open at 9 minutes 59 seconds", () => {
    expect(isReauthFresh(ago(9 * 60 * 1000 + 59 * 1000), now)).toBe(true);
    expect(isReauthFresh(ago(REAUTH_WINDOW_MS - 1), now)).toBe(true);
  });

  it("is closed at exactly 10 minutes and after", () => {
    expect(isReauthFresh(ago(REAUTH_WINDOW_MS), now)).toBe(false);
    expect(isReauthFresh(ago(REAUTH_WINDOW_MS + 1), now)).toBe(false);
  });

  it("is closed when the password was never re-entered", () => {
    expect(isReauthFresh(null, now)).toBe(false);
  });

  it("is open just now", () => {
    expect(isReauthFresh(now, now)).toBe(true);
  });

  it("tolerates a minute of clock skew but not a timestamp further in the future", () => {
    expect(isReauthFresh(ago(-60 * 1000), now)).toBe(true);
    expect(isReauthFresh(ago(-60 * 1000 - 1), now)).toBe(false);
    expect(isReauthFresh(ago(-24 * 60 * 60 * 1000), now)).toBe(false);
  });
});
