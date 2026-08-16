import { describe, expect, it } from "vitest";
import { SyncStatusStore } from "../src/syncStatus";

describe("sync status store", () => {
  it("shows authenticated peers separately from transport scanning", () => {
    const store = new SyncStatusStore();
    store.updateTransport({ id: "mobile-bridge", label: "Mobile bridge", phase: "authenticating", detail: "Verifying sync key", address: "192.168.6.125" });
    expect(store.getSnapshot().peers).toHaveLength(0);
    expect(store.getSnapshot().transports[0]?.phase).toBe("authenticating");

    store.connectPeer("phone-a", "Phone", { transport: "mobile-bridge", address: "192.168.6.125" });
    const connected = store.getSnapshot();
    expect(connected.phase).toBe("connected");
    expect(connected.peers[0]).toMatchObject({ name: "Phone", transport: "mobile-bridge", address: "192.168.6.125" });
  });

  it("keeps transfer direction, progress, and version decision explicit", () => {
    const store = new SyncStatusStore();
    store.startTransfer("phone-a", "Phone", "incoming", 2);
    store.advanceTransfer("phone-a", "Phone", "incoming", "new.md", "Added to this device", "completed");
    store.advanceTransfer("phone-a", "Phone", "incoming", "older.md", "This device is newer; kept this version", "skipped");

    const snapshot = store.getSnapshot();
    expect(snapshot.transfers[0]).toMatchObject({ direction: "incoming", total: 2, completed: 1, skipped: 1, failed: 0 });
    expect(snapshot.transfers[0]?.finishedAt).toBeTypeOf("number");
    expect(snapshot.activities.map((item) => [item.direction, item.peerName, item.result])).toEqual([
      ["incoming", "Phone", "This device is newer; kept this version"],
      ["incoming", "Phone", "Added to this device"]
    ]);
  });

  it("records reading-state direction and note separately from file activity", () => {
    const store = new SyncStatusStore();
    store.recordReadingActivity("outgoing", "Phone", "notes/read.md", "Sent source scroll");
    store.recordReadingActivity("incoming", "Phone", "notes/read.md", "Applied folds");
    expect(store.getSnapshot().readingActivities.map((item) => [item.direction, item.peerName, item.path, item.result])).toEqual([
      ["incoming", "Phone", "notes/read.md", "Applied folds"],
      ["outgoing", "Phone", "notes/read.md", "Sent source scroll"]
    ]);
  });
});
