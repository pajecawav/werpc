import { TRPCClient } from "@trpc/client";
import { AnyRouter } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createClient, createHandler, type WERPCHandler, initWERPC } from "../src/index.ts";
import { type PortLike, router } from "../src/router.ts";
import { FakeExtension, sleep } from "./harness/hub.ts";
import { inContext, swMode } from "./harness/werpc.ts";

/**
 * An owner can die while its subscriber lives on — a content script
 * unloaded by a navigation, a panel closed — and the subscriber cannot
 * know: it retries a start only until the first ack. The router hands the
 * start to the owner's successor instead; the stream continues from there.
 *
 * An owner "dies" here through `handler.dispose()`: its port closes for
 * good. `ext.disconnect()` would not do — a living context reconnects its
 * port and comes back, which is the resurrection case, not this one.
 */

beforeEach(() => {
	router.reset();
});

const ns = <R extends AnyRouter>(client: unknown, name: string): TRPCClient<R> => {
	const value = (client as Record<string, TRPCClient<R>>)[name];
	if (!value) {
		throw new Error(`namespace ${name} not found on client`);
	}
	return value;
};

type T = ReturnType<typeof initWERPC>;

/** An endless ticker whose values say which owner produced them. */
const ticker = (t: T, label: string) =>
	t.router({
		ticks: t.procedure.subscription(async function* ({ signal }) {
			// oxlint-disable-next-line eslint/no-unmodified-loop-condition
			for (let n = 0; !signal?.aborted; n++) {
				yield `${label}${n}`;
				await sleep(20);
			}
		}),
	});

type Ticker = ReturnType<typeof ticker>;

const setup = () => {
	const ext = new FakeExtension();
	const t = initWERPC();

	// the router only sees ports once a background handler listens for them
	inContext(ext, "bg", "sw", undefined, () => {
		swMode(() => {
			createHandler({ namespace: "background", router: t.router({}) });
		});
	});

	return { ext, t };
};

/** A new owner of `content` in a tab: a page in that tab just loaded. */
const host = (ext: FakeExtension, t: T, id: string, tab: number, label: string) => {
	let handler: WERPCHandler<"content", Ticker> | undefined;
	inContext(ext, id, "content", { tab: { id: tab } }, () => {
		handler = createHandler({ namespace: "content", router: ticker(t, label) });
	});
	return handler as WERPCHandler<"content", Ticker>;
};

/** A side panel watching a tab: no sender tab of its own, an explicit one. */
const panel = (ext: FakeExtension, tab: number, fanout = false) => {
	let client: ReturnType<typeof createClient> | undefined;
	inContext(ext, `panel-${tab}-${fanout}`, "page", undefined, () => {
		client = createClient(
			fanout
				? { clientName: "panel", tabId: tab, scopeToTab: true, fanout: true }
				: { clientName: "panel", tabId: tab, scopeToTab: true },
		);
	});
	return client as ReturnType<typeof createClient>;
};

const subscribe = (client: unknown) => {
	const seen = { values: [] as string[], errors: [] as unknown[], completed: false };
	const subscription = ns<Ticker>(client, "content").ticks.subscribe(undefined, {
		onData: value => seen.values.push(value),
		onError: error => seen.errors.push(error),
		onComplete: () => {
			seen.completed = true;
		},
	});
	return { seen, subscription };
};

/** Starts the router handed to an owner. */
const startsTo = (ext: FakeExtension, id: string) =>
	ext.log.filter(
		entry => entry.type === "subscription.start" && entry.from === "bg" && entry.to === id,
	).length;

describe("owner hand-over", () => {
	it("a subscription follows its owner's successor, with nothing for the client to do", async () => {
		const { ext, t } = setup();
		const hostA = host(ext, t, "hostA", 1, "A");
		const { seen } = subscribe(panel(ext, 1));
		await vi.waitFor(() => expect(seen.values.length).toBeGreaterThanOrEqual(3));
		expect(seen.values.every(value => value.startsWith("A"))).toBe(true);

		// the page navigates away: its script, and the stream it served, are gone
		hostA.dispose();
		const before = seen.values.length;
		await sleep(1500);

		// no successor yet: the stream waits, it does not fail
		expect(seen.values).toHaveLength(before);
		expect(seen.errors).toEqual([]);
		expect(seen.completed).toBe(false);

		// the new page's script announces the namespace
		host(ext, t, "hostB", 1, "B");
		await vi.waitFor(() => expect(seen.values.at(-1)?.startsWith("B")).toBe(true), {
			timeout: 3000,
		});

		// from there on only the successor is heard, and it was started once
		const rest = seen.values.slice(before);
		expect(rest.every(value => value.startsWith("B"))).toBe(true);
		expect(startsTo(ext, "hostB")).toBe(1);
		expect(seen.errors).toEqual([]);
		expect(seen.completed).toBe(false);
	});

	it("moves the subscription at once to an owner that is already there", async () => {
		const { ext, t } = setup();
		const hostA = host(ext, t, "hostA", 1, "A");
		host(ext, t, "hostB", 1, "B");
		const { seen } = subscribe(panel(ext, 1));

		// exactly one owner serves: the first registered
		await vi.waitFor(() => expect(seen.values.length).toBeGreaterThanOrEqual(3));
		expect(seen.values.every(value => value.startsWith("A"))).toBe(true);

		hostA.dispose();
		await vi.waitFor(() => expect(seen.values.at(-1)?.startsWith("B")).toBe(true), {
			timeout: 3000,
		});
		expect(startsTo(ext, "hostB")).toBe(1);
		expect(seen.errors).toEqual([]);
	});

	it("a tab-scoped subscription waits for the successor in its own tab", async () => {
		const { ext, t } = setup();
		const hostA = host(ext, t, "hostA", 1, "A");
		const { seen } = subscribe(panel(ext, 1));
		await vi.waitFor(() => expect(seen.values.length).toBeGreaterThanOrEqual(3));

		hostA.dispose();
		await sleep(100);

		// another tab's page loads: its owner is not the successor
		host(ext, t, "hostC", 2, "C");
		await sleep(500);
		expect(startsTo(ext, "hostC")).toBe(0);
		expect(seen.values.every(value => value.startsWith("A"))).toBe(true);
		expect(seen.errors).toEqual([]);

		host(ext, t, "hostB", 1, "B");
		await vi.waitFor(() => expect(seen.values.at(-1)?.startsWith("B")).toBe(true), {
			timeout: 3000,
		});
	});

	it("an unscoped subscription takes whatever owner comes next", async () => {
		const { ext, t } = setup();
		const hostA = host(ext, t, "hostA", 1, "A");

		let client: ReturnType<typeof createClient> | undefined;
		inContext(ext, "popup", "page", undefined, () => {
			client = createClient({ clientName: "popup" });
		});
		const { seen } = subscribe(client);
		await vi.waitFor(() => expect(seen.values.length).toBeGreaterThanOrEqual(3));

		hostA.dispose();
		await sleep(100);

		host(ext, t, "hostC", 2, "C");
		await vi.waitFor(() => expect(seen.values.at(-1)?.startsWith("C")).toBe(true), {
			timeout: 3000,
		});
	});

	it("a fan-out subscription loses only the dead owner's stream, and regains it with a successor", async () => {
		const { ext, t } = setup();
		const hostA = host(ext, t, "hostA", 1, "A");
		host(ext, t, "hostB", 1, "B");

		const { seen } = subscribe(panel(ext, 1, true));
		await vi.waitFor(() => {
			expect(seen.values.some(value => value.startsWith("A"))).toBe(true);
			expect(seen.values.some(value => value.startsWith("B"))).toBe(true);
		});

		// B already streams this subscription: the dead A's start must not
		// be doubled onto it, and B's tick must keep counting one by one
		hostA.dispose();
		const bBefore = seen.values.filter(value => value.startsWith("B")).length;
		await sleep(600);
		const bAfter = seen.values.filter(value => value.startsWith("B")).slice(bBefore);
		expect(bAfter.length).toBeGreaterThan(0);
		expect(
			bAfter.every((value, index) => value === `B${Number(bAfter[0]?.slice(1)) + index}`),
		).toBe(true);
		expect(startsTo(ext, "hostB")).toBe(1);

		host(ext, t, "hostC", 1, "C");
		await vi.waitFor(() => expect(seen.values.at(-1)?.startsWith("C")).toBe(true), {
			timeout: 3000,
		});
		expect(seen.errors).toEqual([]);
	});

	it("a handler whose port reconnected while the hub stayed alive keeps its streams, not restarted ones", async () => {
		const { ext, t } = setup();
		host(ext, t, "hostA", 1, "A");
		const { seen } = subscribe(panel(ext, 1));
		await vi.waitFor(() => expect(seen.values.length).toBeGreaterThanOrEqual(5));

		// the port drops; the page, its handler and its stream live on and
		// reconnect — the start comes back to the same handler, which
		// re-acks the stream it still holds
		ext.disconnect("hostA");
		await vi.waitFor(() => expect(seen.values.length).toBeGreaterThanOrEqual(25), {
			timeout: 3000,
		});

		// one stream, counting on: no restart from zero, no gap, no doubles
		expect(seen.values).toEqual(seen.values.map((_, index) => `A${index}`));
		expect(seen.errors).toEqual([]);
	});

	it("a stop while the subscription is parked ends it for good", async () => {
		const { ext, t } = setup();
		const hostA = host(ext, t, "hostA", 1, "A");
		const { seen, subscription } = subscribe(panel(ext, 1));
		await vi.waitFor(() => expect(seen.values.length).toBeGreaterThanOrEqual(3));

		hostA.dispose();
		await sleep(100);
		subscription.unsubscribe();
		await sleep(100);

		host(ext, t, "hostB", 1, "B");
		await sleep(500);
		expect(startsTo(ext, "hostB")).toBe(0);
		expect(seen.values.every(value => value.startsWith("A"))).toBe(true);
	});

	it("a client that died while its subscription was parked gets no successor stream", async () => {
		const { ext, t } = setup();
		const hostA = host(ext, t, "hostA", 1, "A");
		const client = panel(ext, 1);
		const { seen } = subscribe(client);
		await vi.waitFor(() => expect(seen.values.length).toBeGreaterThanOrEqual(3));

		hostA.dispose();
		await sleep(100);
		client.dispose();
		await sleep(100);

		host(ext, t, "hostB", 1, "B");
		await sleep(500);
		expect(startsTo(ext, "hostB")).toBe(0);
	});

	it("a port that was both the owner and its subscriber takes its subscription with it", () => {
		setup();
		const posted = vi.fn();
		const port: PortLike = {
			postMessage: posted,
			sender: { tab: { id: 1 } } as chrome.runtime.MessageSender,
		};
		const start = {
			werpc_request: {
				v: 1,
				context: {
					clientId: "client-1",
					clientName: "host",
					namespace: "content",
					tabId: 1,
					scopeToTab: true,
				},
				id: 1,
				path: "ticks",
				type: "subscription.start",
				input: undefined,
			},
		};
		const announce = { werpc_announce: { v: 1, namespace: "content", tabId: undefined } };

		router.handleMessage(announce, port);
		router.handleMessage(start, port);
		expect(posted).toHaveBeenCalledWith(
			expect.objectContaining({
				werpc_request: expect.objectContaining({ type: "subscription.start" }),
			}),
		);

		const successorPosted = vi.fn();
		const successor: PortLike = {
			postMessage: successorPosted,
			sender: { tab: { id: 2 } } as chrome.runtime.MessageSender,
		};
		router.forgetPort(port);
		router.handleMessage(announce, successor);
		expect(successorPosted).not.toHaveBeenCalledWith(
			expect.objectContaining({ werpc_request: expect.anything() }),
		);
	});

	it("a subscription that finished before the owner died is not revived", async () => {
		const { ext, t } = setup();
		let hostA: WERPCHandler<"content", Ticker> | undefined;
		inContext(ext, "hostA", "content", { tab: { id: 1 } }, () => {
			hostA = createHandler({
				namespace: "content",
				router: t.router({
					ticks: t.procedure.subscription(async function* () {
						yield "A";
					}),
				}),
			}) as unknown as WERPCHandler<"content", Ticker>;
		});
		const { seen } = subscribe(panel(ext, 1));
		await vi.waitFor(() => expect(seen.completed).toBe(true));
		expect(seen.values).toEqual(["A"]);

		hostA?.dispose();
		await sleep(100);
		host(ext, t, "hostB", 1, "B");
		await sleep(500);

		expect(startsTo(ext, "hostB")).toBe(0);
		expect(seen.values).toEqual(["A"]);
	});

	it("an owner whose death went unnoticed is left behind once a post to it fails", async () => {
		const { ext, t } = setup();
		inContext(ext, "hostA", "content", { tab: { id: 1 } }, () => {
			createHandler({
				namespace: "content",
				router: t.router({
					// one value, then silence: nothing it posts would give
					// its dead port away
					ticks: t.procedure.subscription(async function* () {
						yield "A0";
						await new Promise<void>(() => {});
					}),
				}),
			});
		});
		const { seen } = subscribe(panel(ext, 1));
		await vi.waitFor(() => expect(seen.values).toEqual(["A0"]));

		// the stream just stops: no onDisconnect ever reaches the hub
		ext.killSilently("hostA");
		host(ext, t, "hostB", 1, "B");
		await sleep(300);
		// A is still listed as an owner, so nothing was handed over yet
		expect(startsTo(ext, "hostB")).toBe(0);

		// the next request routed at A finds its port dead: the router
		// forgets A, and the parked start follows to B, together with the
		// request that found A
		const probeSeen = subscribe(panel(ext, 1));
		await vi.waitFor(() => expect(seen.values.at(-1)?.startsWith("B")).toBe(true), {
			timeout: 3000,
		});
		expect(startsTo(ext, "hostB")).toBe(2);
		await vi.waitFor(() => expect(probeSeen.seen.values.length).toBeGreaterThan(0));
	});
});
