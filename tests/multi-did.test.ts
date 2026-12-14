// Multi-DID surface tests — `Layr8Client.joinDid` / `leaveDid` /
// `DidHandle.send` / per-DID handler dispatch / topic routing.
//
// These exercise the W0 (multi-channel over one WS) surface: a single
// `Layr8Client` holds one Connection and N joined Channels; inbound frames
// route by topic to the right Channel; per-DID handlers fire first, with
// the client-global registry as the fallback.

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { WebSocketServer, WebSocket as WS } from "ws";
import { Layr8Client, NotConnectedError, type ErrorHandler } from "../src/index.js";
import { delay, ephemeralServer, readyUrl } from "./helpers/mock-ws-server.js";

const discardErrors: ErrorHandler = () => {};

/** Minimal Phoenix Channel V2 mock server. Auto-replies "ok" to phx_join +
 *  any tracked send. Tracks `joined` topics and lets tests push messages
 *  on a specific topic. */
class MockServer {
  private wss: WebSocketServer;
  private client: WS | null = null;
  readonly joinedTopics: string[] = [];
  /**
   * Topics whose `phx_leave` the server ACCEPTED. Phoenix 1.7
   * (`Phoenix.Socket.handle_in/4`, the `phx_leave` clause) forwards a leave to
   * the channel only when its `join_ref` equals the one the topic was joined
   * with; any other leave — including `join_ref: null` on a V2 socket — is
   * dropped with no reply and the channel stays joined. This mock applies the
   * same rule, so a leave the real node would ignore does not land here.
   * Join refs are tracked per connection, as Phoenix does: a new socket knows
   * none of the previous one's joins.
   */
  readonly leftTopics: string[] = [];
  /** Every accepted phx_join, in order, with the join ref it carried. */
  readonly joinLog: Array<{ topic: string; joinRef: string | null }> = [];
  readonly sent: Array<{ event: string; topic: string; payload: unknown }> = [];

  /**
   * Reject the next N phx_join attempts for the given topic with
   * `{status: "error", response: {reason: "test_reject"}}`. Each rejection
   * decrements the counter; once 0, subsequent joins are accepted as
   * normal. Used to exercise reconnect-time rejoin failure paths.
   */
  readonly rejectJoinAttempts = new Map<string, number>();

  /**
   * Kill the socket, with no reply, on the next N phx_join attempts for the
   * given topic. Used to make the WebSocket die while the reconnect loop is
   * still rejoining its Channels.
   */
  readonly dropOnJoinAttempts = new Map<string, number>();

  /** How many WebSocket connections the server has accepted. */
  connections = 0;
  /** Topics joined on the most recent connection, the only one still live. */
  liveJoinedTopics = new Set<string>();

  /** When true, accepted `phx_leave`s get no reply — a node that never answers. */
  silentLeaves = false;
  /**
   * `sent.length` at the moment the client's WebSocket closed, or `null`
   * while it is open. Frames at indexes below this arrived before the close.
   */
  sentBeforeClose: number | null = null;

  constructor() {
    this.wss = ephemeralServer();
    this.wss.on("connection", (ws: WS) => {
      this.client = ws;
      this.connections++;
      const liveJoins = new Set<string>();
      this.liveJoinedTopics = liveJoins;
      this.sentBeforeClose = null;
      ws.on("close", () => {
        this.sentBeforeClose = this.sent.length;
      });
      const joinRefs = new Map<string, string | null>();
      ws.on("message", (data: Buffer) => {
        const arr = JSON.parse(data.toString()) as unknown[];
        const joinRef = arr[0] as string | null;
        const ref = arr[1] as string | null;
        const topic = arr[2] as string;
        const event = arr[3] as string;
        const payload = arr[4];
        this.sent.push({ event, topic, payload });

        if (event === "phx_join") {
          const dropsLeft = this.dropOnJoinAttempts.get(topic) ?? 0;
          if (dropsLeft > 0) {
            this.dropOnJoinAttempts.set(topic, dropsLeft - 1);
            ws.terminate();
            return;
          }
          const rejectsLeft = this.rejectJoinAttempts.get(topic) ?? 0;
          if (rejectsLeft > 0) {
            this.rejectJoinAttempts.set(topic, rejectsLeft - 1);
            ws.send(JSON.stringify([
              ref, ref, topic, "phx_reply",
              { status: "error", response: { reason: "test_reject" } },
            ]));
            return;
          }
          this.joinedTopics.push(topic);
          liveJoins.add(topic);
          joinRefs.set(topic, joinRef);
          this.joinLog.push({ topic, joinRef });
          ws.send(JSON.stringify([
            ref, ref, topic, "phx_reply",
            {
              status: "ok",
              // A join without a DID (`"plugins:"`) is assigned one, as the
              // auto-DID path expects.
              response: { did: topic === "plugins:" ? ASSIGNED : topic.replace("plugins:", "") },
            },
          ]));
          return;
        }
        if (event === "phx_leave") {
          if (!joinRefs.has(topic)) return;
          const existing = joinRefs.get(topic);
          // Phoenix: `existing_join_ref in [join_ref, nil]`, otherwise ignored.
          if (existing !== joinRef && existing !== null) return;
          joinRefs.delete(topic);
          this.leftTopics.push(topic);
          if (this.silentLeaves) return;
          ws.send(JSON.stringify([joinRef, ref, topic, "phx_reply", { status: "ok", response: {} }]));
          return;
        }
        if (ref) {
          ws.send(JSON.stringify([
            null, ref, topic, "phx_reply",
            { status: "ok", response: {} },
          ]));
        }
      });
    });
  }

  /** Resolve with the ws:// URL once the kernel has assigned a port. */
  ready(): Promise<string> {
    return readyUrl(this.wss);
  }

  sendOnTopic(topic: string, payload: unknown): void {
    if (this.client && this.client.readyState === WS.OPEN) {
      this.client.send(JSON.stringify([null, null, topic, "message", payload]));
    }
  }

  /**
   * Force-close the server-side socket to simulate a connection drop.
   * The client's WS will see this as a "close" event and start its
   * reconnect backoff loop.
   */
  dropClient(): void {
    if (this.client) {
      this.client.terminate();
      this.client = null;
    }
  }

  async close(): Promise<void> {
    return new Promise((resolve) => this.wss.close(() => resolve()));
  }
}

let server: MockServer;
let wsUrl: string;

beforeEach(async () => {
  server = new MockServer();
  wsUrl = await server.ready();
});

afterEach(async () => {
  if (server) await server.close();
});

const ALICE = "did:web:alice";
const BOB = "did:web:bob";
const CAROL = "did:web:carol";
const ASSIGNED = "did:web:assigned-by-node";

function newClient() {
  const client = new Layr8Client(discardErrors, {
    nodeUrl: wsUrl,
    apiKey: "test-key",
    agentDid: ALICE,
  });
  // Make sure connect's protocol-derivation produces a non-empty payload
  // by registering at least one handler.
  client.handle("https://layr8.io/protocols/echo/1.0/request", async () => null);
  return client;
}

describe("Layr8Client multi-DID — joinDid / leaveDid lifecycle", () => {
  it("throws NotConnectedError when joinDid is called before connect()", async () => {
    const client = newClient();
    await expect(
      client.joinDid(BOB, { protocols: ["https://example.org/p/1.0"] }),
    ).rejects.toThrow(NotConnectedError);
  });

  it("sends a second phx_join for the new DID's topic over the same WS", async () => {
    const client = newClient();
    await client.connect();
    expect(server.joinedTopics).toEqual([`plugins:${ALICE}`]);

    const bob = await client.joinDid(BOB, {
      protocols: ["https://example.org/p/1.0"],
    });

    expect(bob.did).toBe(BOB);
    expect(server.joinedTopics).toEqual([
      `plugins:${ALICE}`,
      `plugins:${BOB}`,
    ]);
    await client.close();
  });

  it("rejects joinDid when the DID equals the primary agentDid", async () => {
    const client = newClient();
    await client.connect();
    await expect(
      client.joinDid(ALICE, { protocols: ["x"] }),
    ).rejects.toThrow(/already hosted by connect/i);
    await client.close();
  });

  it("rejects joinDid when the DID is already joined", async () => {
    const client = newClient();
    await client.connect();
    await client.joinDid(BOB, { protocols: ["x"] });
    await expect(
      client.joinDid(BOB, { protocols: ["x"] }),
    ).rejects.toThrow(/already joined/i);
    await client.close();
  });

  it("leaveDid sends phx_leave for the DID's topic and removes the Channel", async () => {
    const client = newClient();
    await client.connect();
    await client.joinDid(BOB, { protocols: ["x"] });

    const sentBefore = server.sent.length;
    await client.leaveDid(BOB);
    await delay(20);

    const newSends = server.sent.slice(sentBefore);
    const leave = newSends.find((s) => s.event === "phx_leave" && s.topic === `plugins:${BOB}`);
    expect(leave).toBeDefined();
    // Sent is not enough: the node must act on it. A leave without the
    // topic's join_ref is dropped silently by Phoenix and the child DID stays
    // bound on the node until the whole WebSocket closes.
    await client.close();
    expect(server.leftTopics).toContain(`plugins:${BOB}`);
  });

  it("leaveDid is a no-op for an unknown DID", async () => {
    const client = newClient();
    await client.connect();
    // Should not throw.
    await client.leaveDid("did:web:never-joined");
    await client.close();
  });

  it("close() leaves the additional Channels, then the primary, then closes the WS", async () => {
    const client = newClient();
    await client.connect();
    await client.joinDid(BOB, { protocols: ["x"] });
    await client.joinDid(CAROL, { protocols: ["x"] });

    const sentBefore = server.sent.length;
    await client.close();
    await delay(20);

    const leaves = server.sent.slice(sentBefore).filter((s) => s.event === "phx_leave");
    const topics = leaves.map((l) => l.topic);
    expect([...topics.slice(0, 2)].sort()).toEqual([`plugins:${BOB}`, `plugins:${CAROL}`].sort());
    expect(topics[2]).toBe(`plugins:${ALICE}`);
    expect(topics).toHaveLength(3);
    // Accepted, not just sent: each leave carried the join ref its topic was
    // joined with, so Phoenix would forward it to the channel.
    expect([...server.leftTopics].sort()).toEqual(
      [`plugins:${ALICE}`, `plugins:${BOB}`, `plugins:${CAROL}`].sort(),
    );
    // Every leave reached the server before the WebSocket closed.
    expect(server.sentBeforeClose).toBe(server.sent.length);
  });

  it("close() leaves the primary Channel with its join ref when it is the only one", async () => {
    const client = newClient();
    try {
      await client.connect();
    } finally {
      await client.close();
    }
    await delay(20);

    expect(server.leftTopics).toEqual([`plugins:${ALICE}`]);
    const primaryJoin = server.joinLog.find((j) => j.topic === `plugins:${ALICE}`);
    expect(primaryJoin?.joinRef).toBeTruthy();
  });

  it("close() sends the primary's leave to the topic the server joined on the auto-DID path", async () => {
    // No agentDid: the join goes to `"plugins:"` and the Channel renames its
    // topic to the assigned DID afterwards. Phoenix holds the join under
    // `"plugins:"`, so that is where the leave has to go.
    const client = new Layr8Client(discardErrors, { nodeUrl: wsUrl, apiKey: "test-key" });
    client.handle("https://layr8.io/protocols/echo/1.0/request", async () => null);
    try {
      await client.connect();
      expect(client.did).toBe(ASSIGNED);
    } finally {
      await client.close();
    }
    await delay(20);

    expect(server.joinLog.map((j) => j.topic)).toEqual(["plugins:"]);
    expect(server.leftTopics).toEqual(["plugins:"]);
  });

  it("close() does not wait for a reply to the leaves and still closes the WS", async () => {
    server.silentLeaves = true;
    const client = newClient();
    try {
      await client.connect();
      await client.joinDid(BOB, { protocols: ["x"] });
    } finally {
      const started = Date.now();
      await client.close();
      expect(Date.now() - started).toBeLessThan(500);
    }
    await delay(20);

    expect([...server.leftTopics].sort()).toEqual([`plugins:${ALICE}`, `plugins:${BOB}`].sort());
    expect(server.sentBeforeClose).not.toBeNull();
  });
});

describe("Layr8Client multi-DID — inbound routing by topic", () => {
  it("routes inbound messages to the per-DID handler when registered", async () => {
    const client = newClient();
    await client.connect();

    const seen: Array<{ did: string; ack: string }> = [];
    const bobHandler = async (msg: any) => {
      seen.push({ did: "bob", ack: msg.id });
      return null;
    };

    await client.joinDid(BOB, {
      protocols: ["https://example.org/p/1.0/req"],
      handlers: { "https://example.org/p/1.0/req": bobHandler },
    });

    server.sendOnTopic(`plugins:${BOB}`, {
      plaintext: {
        id: "m1",
        type: "https://example.org/p/1.0/req",
        from: "did:web:peer",
        body: {},
      },
    });
    await delay(100);

    expect(seen).toEqual([{ did: "bob", ack: "m1" }]);
    await client.close();
  });

  it("falls back to the client-global handler when the per-DID registry has no match", async () => {
    const seen: string[] = [];
    const client = new Layr8Client(discardErrors, {
      nodeUrl: wsUrl,
      apiKey: "test-key",
      agentDid: ALICE,
    });
    client.handle("https://example.org/p/1.0/req", async (msg) => {
      seen.push(`global:${msg.id}`);
      return null;
    });
    await client.connect();

    await client.joinDid(BOB, {
      protocols: ["https://example.org/p/1.0/req"],
      // No per-DID handler for this type — should fall back to client-global.
      handlers: { "https://example.org/other/1.0/x": async () => null },
    });

    server.sendOnTopic(`plugins:${BOB}`, {
      plaintext: {
        id: "m2",
        type: "https://example.org/p/1.0/req",
        from: "did:web:peer",
        body: {},
      },
    });
    await delay(100);

    expect(seen).toEqual(["global:m2"]);
    await client.close();
  });

  it("per-DID handler overrides client-global for the SAME message type", async () => {
    const seen: string[] = [];
    const client = new Layr8Client(discardErrors, {
      nodeUrl: wsUrl,
      apiKey: "test-key",
      agentDid: ALICE,
    });
    client.handle("https://example.org/p/1.0/req", async (msg) => {
      seen.push(`global:${msg.id}`);
      return null;
    });
    await client.connect();

    await client.joinDid(BOB, {
      protocols: ["https://example.org/p/1.0/req"],
      handlers: {
        "https://example.org/p/1.0/req": async (msg) => {
          seen.push(`bob:${msg.id}`);
          return null;
        },
      },
    });

    // Primary DID receives → global handler.
    server.sendOnTopic(`plugins:${ALICE}`, {
      plaintext: {
        id: "to-alice",
        type: "https://example.org/p/1.0/req",
        from: "did:web:peer",
        body: {},
      },
    });
    // Bob DID receives → per-DID handler (overrides global for this DID).
    server.sendOnTopic(`plugins:${BOB}`, {
      plaintext: {
        id: "to-bob",
        type: "https://example.org/p/1.0/req",
        from: "did:web:peer",
        body: {},
      },
    });
    await delay(150);

    expect(seen.sort()).toEqual(["bob:to-bob", "global:to-alice"]);
    await client.close();
  });

  it("messages on an unrelated topic do not reach any handler", async () => {
    const errors: any[] = [];
    const client = new Layr8Client((e) => errors.push(e), {
      nodeUrl: wsUrl,
      apiKey: "test-key",
      agentDid: ALICE,
    });
    const fired: string[] = [];
    client.handle("https://example.org/p/1.0/req", async (msg) => {
      fired.push(msg.id);
      return null;
    });
    await client.connect();

    server.sendOnTopic(`plugins:did:web:never-joined`, {
      plaintext: {
        id: "ghost",
        type: "https://example.org/p/1.0/req",
        from: "did:web:peer",
        body: {},
      },
    });
    await delay(100);

    expect(fired).toEqual([]);
    expect(errors).toEqual([]);
    await client.close();
  });
});

describe("Layr8Client multi-DID — reconnect", () => {
  it("rejoins every Channel after the WS drops", async () => {
    const client = newClient();
    await client.connect();
    await client.joinDid(BOB, { protocols: ["x"] });
    await client.joinDid(CAROL, { protocols: ["x"] });

    // Sanity: each topic joined exactly once so far.
    expect(server.joinedTopics.filter((t) => t === `plugins:${ALICE}`).length).toBe(1);
    expect(server.joinedTopics.filter((t) => t === `plugins:${BOB}`).length).toBe(1);
    expect(server.joinedTopics.filter((t) => t === `plugins:${CAROL}`).length).toBe(1);

    const reconnected = new Promise<void>((resolve) =>
      client.once("reconnect", resolve),
    );
    server.dropClient();
    await reconnected;

    // After reconnect, every Channel has rejoined exactly once on top of
    // the original join — so each topic appears in `joinedTopics` twice.
    expect(server.joinedTopics.filter((t) => t === `plugins:${ALICE}`).length).toBe(2);
    expect(server.joinedTopics.filter((t) => t === `plugins:${BOB}`).length).toBe(2);
    expect(server.joinedTopics.filter((t) => t === `plugins:${CAROL}`).length).toBe(2);

    // All three Channels can send again post-reconnect.
    await client.send({
      type: "https://didcomm.org/basicmessage/2.0/message",
      to: ["did:web:peer"],
      body: { content: "alice post-reconnect" },
    });

    await client.close();
  }, 15_000);

  it("leaveDid after a reconnect carries the rejoin's join ref, not the first join's", async () => {
    const client = newClient();
    await client.connect();
    // Connection.dialImpl resets the ref counter on every dial, so a rejoin in
    // the same order usually gets the same ref as the first join and a stale
    // ref would go unnoticed. A send before the first joinDid moves BOB's
    // first join ref past the one its rejoin will get.
    await client.send({
      type: "https://didcomm.org/basicmessage/2.0/message",
      to: ["did:web:peer"],
      body: { content: "shift the ref counter" },
    });
    await client.joinDid(BOB, { protocols: ["x"] });

    const reconnected = new Promise<void>((resolve) =>
      client.once("reconnect", resolve),
    );
    server.dropClient();
    await reconnected;

    const bobJoins = server.joinLog.filter((j) => j.topic === `plugins:${BOB}`);
    expect(bobJoins).toHaveLength(2);
    expect(bobJoins[1].joinRef).not.toEqual(bobJoins[0].joinRef);

    await client.leaveDid(BOB);
    await delay(50);

    // The mock's join refs are per connection: only the rejoin's ref matches.
    expect(server.leftTopics).toEqual([`plugins:${BOB}`]);

    await client.close();
  }, 15_000);

  it("isolates a single Channel's rejoin failure — others rejoin and serve normally", async () => {
    // W1 / shared multi-tenant gateway concern: when the WS drops and one
    // Instance Channel's rejoin is rejected by the server (e.g. the
    // Instance was revoked, the DID's auth changed mid-flight), the OTHER
    // joined Channels must continue to serve. Without per-channel isolation,
    // a single Instance failure would stall the whole gateway.
    const client = newClient();
    await client.connect();
    const bob = await client.joinDid(BOB, { protocols: ["x"] });
    await client.joinDid(CAROL, { protocols: ["x"] });

    // After the drop, the server will reject Bob's rejoin with an error
    // reply, while Alice and Carol rejoin normally.
    server.rejectJoinAttempts.set(`plugins:${BOB}`, 99);

    const reconnected = new Promise<void>((resolve) =>
      client.once("reconnect", resolve),
    );
    server.dropClient();
    await reconnected;

    // Alice + Carol rejoined; Bob did not.
    expect(server.joinedTopics.filter((t) => t === `plugins:${ALICE}`).length).toBe(2);
    expect(server.joinedTopics.filter((t) => t === `plugins:${CAROL}`).length).toBe(2);
    expect(server.joinedTopics.filter((t) => t === `plugins:${BOB}`).length).toBe(1);

    // Alice and Carol can still send.
    await client.send({
      type: "https://didcomm.org/basicmessage/2.0/message",
      to: ["did:web:peer"],
      body: { content: "alice survives" },
    });

    // Bob's Channel is not joined — send must surface NotConnectedError
    // rather than silently writing to the wire where the cloud-node has
    // no subscription. This is what the `!this.joined` guard in
    // Channel.send was added for.
    await expect(
      bob.send({
        type: "https://didcomm.org/basicmessage/2.0/message",
        to: ["did:web:peer"],
        body: { content: "bob is stuck" },
      }),
    ).rejects.toThrow(NotConnectedError);

    await client.close();
  }, 15_000);

  it("single-DID rejoin failure retries the reconnect backoff loop", async () => {
    // Single-DID parity with the pre-refactor PhoenixChannel: a transient
    // server hiccup that rejects the first rejoin must trigger the outer
    // backoff retry, not silently leave the client in a "reconnected but
    // unjoined" state. Ember (single-DID) relies on this.
    const client = newClient();
    await client.connect();

    // Reject the FIRST rejoin attempt — backoff will fire a SECOND attempt
    // ~1s later, which the server accepts.
    server.rejectJoinAttempts.set(`plugins:${ALICE}`, 1);

    const reconnected = new Promise<void>((resolve) =>
      client.once("reconnect", resolve),
    );
    server.dropClient();
    await reconnected;

    // The initial join (1) plus the second rejoin attempt (1) means Alice
    // is in joinedTopics exactly twice; the first rejected attempt did
    // NOT increment joinedTopics (the mock only records accepted joins).
    expect(server.joinedTopics.filter((t) => t === `plugins:${ALICE}`).length).toBe(2);
    // And the client can send again post-recovery.
    await client.send({
      type: "https://didcomm.org/basicmessage/2.0/message",
      to: ["did:web:peer"],
      body: { content: "alice recovered" },
    });

    await client.close();
  }, 15_000);
});

/** Reject with a clear message if `p` has not settled within `ms`. */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms)),
  ]);
}

describe("Layr8Client multi-DID — the socket dies again while the Channels rejoin", () => {
  it("dials again and ends connected with every Channel joined", async () => {
    // LAYR8-5086: the reconnect loop re-dials, the socket dies while it is
    // rejoining, and every later rejoin fails. With 2+ Channels each failure
    // is isolated, so the loop used to announce "reconnect" on the dead
    // socket and stop: nothing dialed again, and the client stayed down.
    const client = newClient();
    await client.connect();
    const bob = await client.joinDid(BOB, { protocols: ["x"] });
    await client.joinDid(CAROL, { protocols: ["x"] });

    // Alice rejoins on the new socket, then Bob's rejoin kills it; Carol's
    // rejoin finds it gone.
    server.dropOnJoinAttempts.set(`plugins:${BOB}`, 1);

    const events: string[] = [];
    client.on("disconnect", () => events.push("disconnect"));
    client.on("reconnect", () => events.push("reconnect"));
    const reconnected = new Promise<void>((resolve) => client.once("reconnect", resolve));
    server.dropClient();
    await within(reconnected, 12_000, "reconnect");

    // The first socket, the one that died during the rejoin, and a third.
    expect(server.connections).toBe(3);
    expect([...server.liveJoinedTopics].sort()).toEqual(
      [`plugins:${ALICE}`, `plugins:${BOB}`, `plugins:${CAROL}`].sort(),
    );
    expect(events).toEqual(["disconnect", "disconnect", "reconnect"]);

    await client.send({
      type: "https://didcomm.org/basicmessage/2.0/message",
      to: ["did:web:peer"],
      body: { content: "alice is back" },
    });
    await bob.send({
      type: "https://didcomm.org/basicmessage/2.0/message",
      to: ["did:web:peer"],
      body: { content: "bob is back" },
    });

    await client.close();
  }, 15_000);
});

describe("Layr8Client — a rejoin whose write throws", () => {
  // `Channel.joinImpl` discards the tracked ref when the phx_join write
  // throws. The rejoin must still settle (reject), or the reconnect loop
  // would wait on it for good with `reconnecting` left true.
  function throwOnNextJoinWrite(topic: string) {
    const realSend = WS.prototype.send;
    let left = 1;
    return vi.spyOn(WS.prototype, "send").mockImplementation(function (this: WS, ...args: unknown[]) {
      const data = args[0];
      if (left > 0 && typeof data === "string" && data.includes('"phx_join"') && data.includes(`"${topic}"`)) {
        left--;
        throw new Error("write failed");
      }
      return (realSend as (...a: unknown[]) => void).apply(this, args);
    });
  }

  it("single Channel: the loop retries and ends joined", async () => {
    const client = newClient();
    await client.connect();
    const reconnected = new Promise<void>((resolve) => client.once("reconnect", resolve));
    const spy = throwOnNextJoinWrite(`plugins:${ALICE}`);
    try {
      server.dropClient();
      await within(reconnected, 10_000, "reconnect");
    } finally {
      spy.mockRestore();
    }
    expect(server.liveJoinedTopics).toEqual(new Set([`plugins:${ALICE}`]));
    await client.send({
      type: "https://didcomm.org/basicmessage/2.0/message",
      to: ["did:web:peer"],
      body: { content: "alice after a throwing rejoin" },
    });
    await client.close();
  }, 15_000);

  it("several Channels: the loop finishes, and the failed Channel stays unjoined", async () => {
    const client = newClient();
    await client.connect();
    const bob = await client.joinDid(BOB, { protocols: ["x"] });
    const reconnected = new Promise<void>((resolve) => client.once("reconnect", resolve));
    const spy = throwOnNextJoinWrite(`plugins:${BOB}`);
    try {
      server.dropClient();
      await within(reconnected, 10_000, "reconnect");
    } finally {
      spy.mockRestore();
    }
    expect(server.liveJoinedTopics).toEqual(new Set([`plugins:${ALICE}`]));
    await client.send({
      type: "https://didcomm.org/basicmessage/2.0/message",
      to: ["did:web:peer"],
      body: { content: "alice after bob's throwing rejoin" },
    });
    // Multi-DID isolation, as for a rejected rejoin: Bob is not joined.
    await expect(
      bob.send({
        type: "https://didcomm.org/basicmessage/2.0/message",
        to: ["did:web:peer"],
        body: { content: "bob" },
      }),
    ).rejects.toThrow(NotConnectedError);
    await client.close();
  }, 15_000);
});

describe("Layr8Client — liveness timers across re-dials", () => {
  it("leaves no heartbeat or ping interval running after close when the loop dialed more than once", async () => {
    // Each successful dial starts the heartbeat and WS-ping intervals. A
    // reconnect loop that dials, fails to rejoin and dials again must not
    // keep the first dial's intervals: close() only clears the latest ones.
    const live = new Set<unknown>();
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const setSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
      const handle = realSetInterval(fn, ms);
      if (ms === 30_000 || ms === 25_000) live.add(handle);
      return handle;
    }) as typeof setInterval);
    const clearSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(((handle?: Parameters<typeof clearInterval>[0]) => {
      live.delete(handle);
      realClearInterval(handle);
    }) as typeof clearInterval);
    try {
      const client = newClient();
      await client.connect();
      // The first rejoin is rejected, so the loop dials a third socket.
      server.rejectJoinAttempts.set(`plugins:${ALICE}`, 1);
      const reconnected = new Promise<void>((resolve) => client.once("reconnect", resolve));
      server.dropClient();
      await within(reconnected, 10_000, "reconnect");
      expect(server.connections).toBe(3);
      await client.close();
      expect(live.size).toBe(0);
    } finally {
      for (const h of live) realClearInterval(h as Parameters<typeof clearInterval>[0]);
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  }, 15_000);
});

describe("Layr8Client multi-DID — DidHandle.send", () => {
  it("DidHandle.send writes to the DID's own topic", async () => {
    const client = newClient();
    await client.connect();
    const bob = await client.joinDid(BOB, { protocols: ["x"] });

    const sentBefore = server.sent.length;
    await bob.send({
      type: "https://didcomm.org/basicmessage/2.0/message",
      to: ["did:web:peer"],
      body: { content: "hi from bob" },
    });
    await delay(50);

    const newSends = server.sent.slice(sentBefore);
    const msg = newSends.find((s) => s.event === "message");
    expect(msg).toBeDefined();
    expect(msg!.topic).toBe(`plugins:${BOB}`);
    // The DIDComm wire stamps `from = bob` because DidHandle.send sets it.
    const payload = msg!.payload as { from: string };
    expect(payload.from).toBe(BOB);

    await client.close();
  });

  it("client.send still uses the PRIMARY DID's topic (back-compat)", async () => {
    const client = newClient();
    await client.connect();
    await client.joinDid(BOB, { protocols: ["x"] });

    const sentBefore = server.sent.length;
    await client.send({
      type: "https://didcomm.org/basicmessage/2.0/message",
      to: ["did:web:peer"],
      body: { content: "hi from alice" },
    });
    await delay(50);

    const newSends = server.sent.slice(sentBefore);
    const msg = newSends.find((s) => s.event === "message");
    expect(msg!.topic).toBe(`plugins:${ALICE}`);
    const payload = msg!.payload as { from: string };
    expect(payload.from).toBe(ALICE);

    await client.close();
  });
});
