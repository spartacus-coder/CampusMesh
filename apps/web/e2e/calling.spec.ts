import {
  test,
  expect,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";

/**
 * Drives CampusMesh's REAL CallSessionManager (imported from @campusmesh/messaging
 * via Vite at http://localhost:4173/e2e/harness/index.html) inside two isolated
 * Chromium browser contexts using fake media flags.
 */

const FP = {
  A: "a".repeat(64),
  B: "b".repeat(64),
};

interface PeerHandle {
  name: "A" | "B";
  ctx: BrowserContext;
  page: Page;
}

interface PeerOptions {
  dropSignals?: () => boolean;
  ringTimeoutMs?: number;
  offerResendMs?: number;
}

async function mountPeer(
  browser: Browser,
  name: "A" | "B",
  getOther: () => PeerHandle | null,
  opts: PeerOptions = {},
): Promise<PeerHandle> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto("/e2e/harness/index.html");
  await page.exposeFunction("__sendSignal", async (sigJson: string) => {
    if (opts.dropSignals?.()) return;
    const other = getOther();
    if (!other) return;
    await other.page
      .evaluate((raw) => {
        return window.__mgr.handleIncomingSignal(JSON.parse(raw));
      }, sigJson)
      .catch(() => {});
  });
  await page.evaluate(
    ({ fp, displayName, ringTimeoutMs, offerResendMs }) => {
      window.__mountCampusMeshPeer({
        localFingerprint: fp,
        localDisplayName: displayName,
        ...(ringTimeoutMs !== undefined ? { ringTimeoutMs } : {}),
        ...(offerResendMs !== undefined ? { offerResendMs } : {}),
      });
    },
    {
      fp: FP[name],
      displayName: `Peer-${name}`,
      ringTimeoutMs: opts.ringTimeoutMs,
      offerResendMs: opts.offerResendMs,
    },
  );
  return { name, ctx, page };
}

async function createPair(
  browser: Browser,
  opts: { A?: PeerOptions; B?: PeerOptions } = {},
) {
  let peerA: PeerHandle | null = null;
  let peerB: PeerHandle | null = null;
  peerA = await mountPeer(browser, "A", () => peerB, opts.A);
  peerB = await mountPeer(browser, "B", () => peerA, opts.B);
  return {
    A: peerA,
    B: peerB,
    async close() {
      await peerA?.ctx.close();
      await peerB?.ctx.close();
    },
  };
}

const getSnap = (peer: PeerHandle) =>
  peer.page.evaluate(() => window.__peerSnapshot());

test.describe("Real CallSessionManager Two-Context WebRTC E2E", () => {
  test("audio call connects with live remote audio both ways and hangs up cleanly", async ({
    browser,
  }) => {
    const pair = await createPair(browser);
    try {
      await pair.A.page.evaluate(
        (fp) => void window.__mgr.initiateCall(fp, "AUDIO"),
        FP.B,
      );
      await expect
        .poll(async () => (await getSnap(pair.B)).st)
        .toBe("INCOMING_RINGING");

      await pair.B.page.evaluate(
        () => void window.__mgr.acceptCall(window.__mgr.getActiveCallId()!),
      );
      await expect
        .poll(async () => (await getSnap(pair.A)).st)
        .toBe("CONNECTED");
      await expect
        .poll(async () => (await getSnap(pair.B)).st)
        .toBe("CONNECTED");

      await expect
        .poll(async () =>
          (await getSnap(pair.A)).tracks.some((t) =>
            t.startsWith("audio:live"),
          ),
        )
        .toBe(true);
      await expect
        .poll(async () =>
          (await getSnap(pair.B)).tracks.some((t) =>
            t.startsWith("audio:live"),
          ),
        )
        .toBe(true);

      await pair.A.page.evaluate(() => window.__mgr.endCall());
      await expect.poll(async () => (await getSnap(pair.B)).st).toBe("ENDED");
      expect((await getSnap(pair.B)).reason).toBe("remote_hangup");
    } finally {
      await pair.close();
    }
  });

  test("video call delivers decoded remote frames (videoWidth > 0) both ways", async ({
    browser,
  }) => {
    const pair = await createPair(browser);
    try {
      await pair.A.page.evaluate(
        (fp) => void window.__mgr.initiateCall(fp, "VIDEO"),
        FP.B,
      );
      await expect
        .poll(async () => (await getSnap(pair.B)).st)
        .toBe("INCOMING_RINGING");
      await pair.B.page.evaluate(
        () => void window.__mgr.acceptCall(window.__mgr.getActiveCallId()!),
      );
      await expect
        .poll(async () => (await getSnap(pair.A)).st)
        .toBe("CONNECTED");
      await expect
        .poll(async () => (await getSnap(pair.B)).st)
        .toBe("CONNECTED");
      await expect
        .poll(async () => (await getSnap(pair.A)).videoWidth)
        .toBeGreaterThan(0);
      await expect
        .poll(async () => (await getSnap(pair.B)).videoWidth)
        .toBeGreaterThan(0);
    } finally {
      await pair.close();
    }
  });

  test("reject notifies caller with REJECTED", async ({ browser }) => {
    const pair = await createPair(browser);
    try {
      await pair.A.page.evaluate(
        (fp) => void window.__mgr.initiateCall(fp, "AUDIO"),
        FP.B,
      );
      await expect
        .poll(async () => (await getSnap(pair.B)).st)
        .toBe("INCOMING_RINGING");
      await pair.B.page.evaluate(() =>
        window.__mgr.rejectCall(window.__mgr.getActiveCallId()!),
      );
      await expect
        .poll(async () => (await getSnap(pair.A)).st)
        .toBe("REJECTED");
      expect((await getSnap(pair.A)).reason).toBe("rejected");
    } finally {
      await pair.close();
    }
  });

  test("glare: simultaneous calls resolve to one connected call", async ({
    browser,
  }) => {
    const pair = await createPair(browser);
    try {
      await Promise.all([
        pair.A.page.evaluate(
          (fp) => void window.__mgr.initiateCall(fp, "AUDIO"),
          FP.B,
        ),
        pair.B.page.evaluate(
          (fp) => void window.__mgr.initiateCall(fp, "AUDIO"),
          FP.A,
        ),
      ]);

      await expect
        .poll(async () => {
          const sa = (await getSnap(pair.A)).st;
          const sb = (await getSnap(pair.B)).st;
          return sa === "INCOMING_RINGING" || sb === "INCOMING_RINGING";
        })
        .toBe(true);

      for (const peer of [pair.A, pair.B]) {
        const snap = await getSnap(peer);
        if (snap.st === "INCOMING_RINGING") {
          await peer.page.evaluate(
            () => void window.__mgr.acceptCall(window.__mgr.getActiveCallId()!),
          );
        }
      }

      await expect
        .poll(async () => (await getSnap(pair.A)).st)
        .toBe("CONNECTED");
      await expect
        .poll(async () => (await getSnap(pair.B)).st)
        .toBe("CONNECTED");
    } finally {
      await pair.close();
    }
  });

  test("lost first offer: resent offer still rings callee", async ({
    browser,
  }) => {
    let drops = 1;
    const pair = await createPair(browser, {
      A: {
        dropSignals: () => drops-- > 0,
        offerResendMs: 1200,
      },
    });
    try {
      await pair.A.page.evaluate(
        (fp) => void window.__mgr.initiateCall(fp, "AUDIO"),
        FP.B,
      );
      await expect
        .poll(async () => (await getSnap(pair.B)).st, { timeout: 10_000 })
        .toBe("INCOMING_RINGING");
    } finally {
      await pair.close();
    }
  });

  test("ICE restart on healthy link stays/returns to CONNECTED", async ({
    browser,
  }) => {
    const pair = await createPair(browser);
    try {
      await pair.A.page.evaluate(
        (fp) => void window.__mgr.initiateCall(fp, "AUDIO"),
        FP.B,
      );
      await expect
        .poll(async () => (await getSnap(pair.B)).st)
        .toBe("INCOMING_RINGING");
      await pair.B.page.evaluate(
        () => void window.__mgr.acceptCall(window.__mgr.getActiveCallId()!),
      );
      await expect
        .poll(async () => (await getSnap(pair.A)).st)
        .toBe("CONNECTED");
      await expect
        .poll(async () => (await getSnap(pair.B)).st)
        .toBe("CONNECTED");

      // Trigger ICE restart on healthy connection
      await pair.A.page.evaluate(() => window.__mgr.triggerNetworkRecovery());
      await pair.A.page.waitForTimeout(2500);

      const sa = await getSnap(pair.A);
      const sb = await getSnap(pair.B);
      expect(sa.st).toBe("CONNECTED");
      expect(sb.st).toBe("CONNECTED");
      expect(sa.states).not.toContain("RECONNECTING");
    } finally {
      await pair.close();
    }
  });

  test("no-answer timeout ends caller with no_answer", async ({ browser }) => {
    const pair = await createPair(browser, {
      A: { ringTimeoutMs: 2500, offerResendMs: 1000 },
    });
    try {
      await pair.A.page.evaluate(
        (fp) => void window.__mgr.initiateCall(fp, "AUDIO"),
        FP.B,
      );
      await expect
        .poll(async () => (await getSnap(pair.B)).st)
        .toBe("INCOMING_RINGING");
      await expect
        .poll(async () => (await getSnap(pair.A)).st, { timeout: 8000 })
        .toBe("ENDED");
      expect((await getSnap(pair.A)).reason).toBe("no_answer");
    } finally {
      await pair.close();
    }
  });
});
