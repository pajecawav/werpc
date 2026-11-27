import {
	BridgeErrorOutput,
	BridgeRequest,
	isBridgeAnnounce,
	isBridgeEvent,
	isBridgeHello,
	isBridgeRequest,
	PROTOCOL_VERSION,
} from "./bridge";

export interface PortLike {
	postMessage(message: unknown): void;
	sender?: chrome.runtime.MessageSender;
}

/** A handler running in the same context as the router (the service worker). */
export interface RoutingHandler {
	acceptRequest(request: BridgeRequest["werpc_request"], fromPort: PortLike): Promise<void>;
	/** Abort all subscriptions belonging to a client whose port died. */
	dropClient(clientId: string): void;
}

type Owner =
	| { kind: "local"; handler: RoutingHandler }
	| { kind: "port"; port: PortLike; tabId: number | undefined };

type PortOwner = Extract<Owner, { kind: "port" }>;

/**
 * A `subscription.start` on its way to, or already with, a port owner.
 *
 * An owner can die while its client lives on — a content script unloaded
 * by a navigation, a panel closed — and the client would never know: it
 * retries a start only until the first ack, and its stream would simply
 * stop. So a start outlives its owner: it is parked when the owner's port
 * is forgotten and handed to the next owner that announces the namespace
 * in the same scope. The successor acks and streams from its own initial
 * state, as if the client had started over.
 */
interface HandedStart {
	message: BridgeRequest;
	/** The port the client's request arrived on. */
	fromPort: PortLike;
	clientId: string;
}

/**
 * How long an unroutable request waits for a late `announce` before failing.
 * Covers the SW-restart race where a client's request can beat the target
 * handler's re-announce.
 */
const ROUTING_GRACE_MS = 300;

const safePost = (port: PortLike, message: unknown) => {
	try {
		port.postMessage(message);
		return true;
	} catch {
		return false;
	}
};

/**
 * Message router running in the service worker. Shared by all handler
 * instances in the same context. Non-SW handlers announce their namespaces
 * over their port; requests are routed to exactly one owner, events are
 * delivered to the port the requesting client lives on. A live
 * subscription follows its owner: when an owner dies, the router hands the
 * starts it was serving to an owner that may take them, now or later.
 */
class Router {
	private owners = new Map<string, Owner[]>();
	private clientPorts = new Map<string, PortLike>();
	private localHandlers = new Set<RoutingHandler>();
	/** Starts delivered to port owners, per owner port. */
	private served = new Map<PortLike, Map<string, HandedStart>>();
	/** Starts whose owner died, waiting for a successor. */
	private parked = new Map<string, HandedStart>();

	public registerLocal = (namespace: string, handler: RoutingHandler) => {
		this.addOwner(namespace, { kind: "local", handler });
		this.localHandlers.add(handler);
	};

	public unregisterLocal = (namespace: string, handler: RoutingHandler) => {
		this.removeOwners(namespace, owner => owner.kind === "local" && owner.handler === handler);
		this.localHandlers.delete(handler);
	};

	public registerPortNamespace = (
		namespace: string,
		port: PortLike,
		tabId: number | undefined,
	) => {
		this.removeOwners(namespace, owner => owner.kind === "port" && owner.port === port);
		const owner: PortOwner = { kind: "port", port, tabId };
		this.addOwner(namespace, owner);
		this.handOver(namespace, owner);
	};

	public forgetPort = (port: PortLike) => {
		const droppedClients = [...this.clientPorts.entries()]
			.filter(([, clientPort]) => clientPort === port)
			.map(([clientId]) => clientId);

		// The port owned namespaces. The starts it was serving outlive it,
		// unless the client died with it.
		const served = this.served.get(port);
		this.served.delete(port);

		for (const namespace of this.owners.keys()) {
			this.removeOwners(namespace, owner => owner.kind === "port" && owner.port === port);

			if (!this.owners.get(namespace)?.length) {
				this.owners.delete(namespace);
			}
		}

		const starts = [...(served ?? [])].filter(
			([, start]) => !droppedClients.includes(start.clientId),
		);

		// The port was a client's: its subscriptions end everywhere.
		for (const clientId of droppedClients) {
			this.forgetClient(clientId);
		}

		for (const [key, start] of starts) {
			// A fan-out client already hears every other owner: its start
			// waits for a successor instead of doubling a survivor's stream.
			if (!start.message.werpc_request.context.fanout && this.successors(start).length > 0) {
				this.routeRequest(start.message, start.fromPort, 0);
			} else {
				this.parked.set(key, start);
			}
		}

		for (const clientId of droppedClients) {
			this.clientPorts.delete(clientId);

			// abort subscriptions owned by local handlers
			for (const handler of this.localHandlers) {
				handler.dropClient(clientId);
			}

			// tell remote handlers to drop this client's subscriptions too
			for (const owner of this.allPortOwners()) {
				safePost(owner.port, { werpc_drop: { v: PROTOCOL_VERSION, clientId } });
			}
		}
	};

	public handleMessage = (message: unknown, fromPort: PortLike) => {
		if (isBridgeHello(message)) {
			// port handshake: the sender queues its messages until this ack,
			// so nothing is lost while listeners are still being attached
			safePost(fromPort, { werpc_hello_ack: { v: PROTOCOL_VERSION } });
			return;
		}

		if (isBridgeAnnounce(message)) {
			this.registerPortNamespace(
				message.werpc_announce.namespace,
				fromPort,
				message.werpc_announce.tabId,
			);
			return;
		}

		if (isBridgeEvent(message)) {
			const event = message.werpc_event;
			const key = this.startKey(event.context.clientId, event.context.namespace, event.id);

			// The subscription is over on its owner's side: an error, or a
			// stream that finished. Nothing is left to hand over.
			if (event.type === "subscription.stop" || event.type === "error") {
				this.forgetStart(key);
			}

			const clientPort = this.clientPorts.get(event.context.clientId);

			if (clientPort && !safePost(clientPort, message)) {
				this.forgetPort(clientPort);
			}

			return;
		}

		if (isBridgeRequest(message)) {
			const request = message.werpc_request;
			this.clientPorts.set(request.context.clientId, fromPort);
			// propagate the resolved tab id so the owning handler sees it in ctx
			request.context.tabId ??= fromPort.sender?.tab?.id;

			// The client ended the subscription: it must not come back to
			// life through a hand-over, parked or waiting for one.
			if (request.type === "subscription.stop") {
				this.forgetStart(
					this.startKey(request.context.clientId, request.context.namespace, request.id),
				);
			}

			this.routeRequest(message, fromPort, 0);
		}
	};

	/** @internal -- test isolation only */
	public reset = () => {
		this.owners.clear();
		this.clientPorts.clear();
		this.served.clear();
		this.parked.clear();
	};

	private routeRequest = (message: BridgeRequest, fromPort: PortLike, attempt: number) => {
		const request = message.werpc_request;
		const { namespace, scopeToTab, fanout } = request.context;
		const tabId = request.context.tabId ?? fromPort.sender?.tab?.id;
		const key = this.startKey(request.context.clientId, namespace, request.id);
		const owners = this.resolveOwners(namespace, scopeToTab ? tabId : undefined);

		// A start that fails here is over for good: it must not come back
		// to life through a hand-over.
		const fail = (output: BridgeErrorOutput) => {
			if (request.type === "subscription.start") {
				this.forgetStart(key);
			}

			safePost(fromPort, {
				werpc_event: {
					v: PROTOCOL_VERSION,
					context: request.context,
					id: request.id,
					type: "error",
					output,
				},
			});
		};

		if (owners.length === 0) {
			if (attempt === 0) {
				// the target handler may still be re-announcing after a SW restart
				setTimeout(() => this.routeRequest(message, fromPort, 1), ROUTING_GRACE_MS);
				return;
			}

			fail({
				message: `Namespace not found: ${namespace}`,
				code: "NOT_FOUND",
				path: request.path,
			});

			return;
		}

		// fan-out requests (and subscription stops, which must reach every
		// owner that may hold a subscription) go to all matching owners;
		// everything else goes to exactly one for exactly-once semantics
		const targets = fanout || request.type === "subscription.stop" ? owners : [owners[0]!];

		let delivered = 0;

		for (const owner of targets) {
			if (owner.kind === "local") {
				void owner.handler.acceptRequest(request, fromPort);
				delivered++;
				continue;
			}

			if (request.type === "subscription.start") {
				// remembered before the post: one that fails forgets the owner
				// right below, and the start is handed over from there
				this.rememberStart(owner, key, {
					message,
					fromPort,
					clientId: request.context.clientId,
				});
			}

			if (safePost(owner.port, message)) {
				delivered++;
				continue;
			}

			this.forgetPort(owner.port);

			// The owner's death handed the start on to a live successor:
			// that delivery counts. Parked, it does not: the client is told.
			if (request.type === "subscription.start" && this.isServed(key)) {
				delivered++;
			}
		}

		if (delivered === 0) {
			fail({
				message: `Target context for namespace "${namespace}" disconnected`,
				code: "INTERNAL_SERVER_ERROR",
				path: request.path,
			});
		}
	};

	/** Client, namespace and request id: what a handler keys a subscription by. */
	private startKey = (clientId: string, namespace: string, id: number): string =>
		`${clientId}:${namespace}:${id}`;

	/** A start is on its way to a port owner: remembered for the hand-over,
	 * should the owner die. */
	private rememberStart = (owner: PortOwner, key: string, start: HandedStart): void => {
		// a start on its way supersedes its parked copy: the client re-sent
		// it, or a hand-over is routing it
		this.parked.delete(key);

		let served = this.served.get(owner.port);

		if (!served) {
			served = new Map();
			this.served.set(owner.port, served);
		}

		served.set(key, start);
	};

	/** The subscription is over, one way or another: nothing is left to hand over. */
	private forgetStart = (key: string): void => {
		this.parked.delete(key);

		for (const served of this.served.values()) {
			served.delete(key);
		}
	};

	/** The client is gone: its subscriptions end wherever they are. */
	private forgetClient = (clientId: string): void => {
		for (const [key, start] of Array.from(this.parked)) {
			if (start.clientId === clientId) {
				this.parked.delete(key);
			}
		}

		for (const served of this.served.values()) {
			for (const [key, start] of Array.from(served)) {
				if (start.clientId === clientId) {
					served.delete(key);
				}
			}
		}
	};

	private isServed = (key: string): boolean => {
		for (const served of this.served.values()) {
			if (served.has(key)) {
				return true;
			}
		}

		return false;
	};

	/** Hands the parked starts of a namespace to the owner that just announced it. */
	private handOver = (namespace: string, owner: PortOwner): void => {
		for (const [key, start] of Array.from(this.parked)) {
			if (start.message.werpc_request.context.namespace !== namespace) {
				continue;
			}

			if (!this.successors(start).includes(owner)) {
				continue;
			}

			this.parked.delete(key);
			this.routeRequest(start.message, start.fromPort, 0);
		}
	};

	/** The owners a start may follow. A tab-scoped one only follows an owner
	 * of its own tab: its stream must not be moved to another tab's owner
	 * just because that one is around. */
	private successors = (start: HandedStart): Owner[] => {
		const { context } = start.message.werpc_request;
		const tabId = context.scopeToTab
			? (context.tabId ?? start.fromPort.sender?.tab?.id)
			: undefined;

		return (this.owners.get(context.namespace) ?? []).filter(
			owner =>
				tabId === undefined ||
				(owner.kind === "port" && (owner.tabId ?? owner.port.sender?.tab?.id) === tabId),
		);
	};

	private resolveOwners = (namespace: string, tabId: number | undefined): Owner[] => {
		const owners = this.owners.get(namespace);

		if (!owners || owners.length === 0) {
			return [];
		}

		if (tabId !== undefined) {
			const tabMatches = owners.filter(
				owner =>
					owner.kind === "port" && (owner.tabId ?? owner.port.sender?.tab?.id) === tabId,
			);

			if (tabMatches.length > 0) {
				return tabMatches;
			}
		}

		return owners;
	};

	private addOwner = (namespace: string, owner: Owner) => {
		const owners = this.owners.get(namespace) ?? [];
		owners.push(owner);
		this.owners.set(namespace, owners);
	};

	private allPortOwners = (): { kind: "port"; port: PortLike; tabId: number | undefined }[] => {
		const ports = new Map<
			PortLike,
			{ kind: "port"; port: PortLike; tabId: number | undefined }
		>();

		for (const owners of this.owners.values()) {
			for (const owner of owners) {
				if (owner.kind === "port") {
					ports.set(owner.port, owner);
				}
			}
		}

		return [...ports.values()];
	};

	private removeOwners = (namespace: string, predicate: (owner: Owner) => boolean) => {
		const owners = this.owners.get(namespace);

		if (!owners) {
			return;
		}

		this.owners.set(
			namespace,
			owners.filter(owner => !predicate(owner)),
		);
	};
}

export const router = new Router();
