import { setImmediate } from "node:timers/promises";
import type {
	AgentSession,
	ExtensionError,
	SessionEntry,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { updateLiveTools } from "./live-tools.ts";
import {
	type ActiveRun,
	type InputOrigin,
	type Notice,
	type SpawnContext,
	type Subagent,
	SubagentNode,
} from "./node.ts";
import { createPendingWork, type Leftover } from "./pending-work.ts";
import {
	billUsage,
	createUsageLedger,
	type RunSummary,
	summarizeOwnUsage,
	summarizeRun,
	type UsageLedger,
} from "./summary.ts";
import { createIndexedTree, ROOT } from "./tree.ts";

export type { SubagentToolExecution } from "./live-tools.ts";
export type { Notice, SpawnContext, Subagent } from "./node.ts";
export type { Leftover } from "./pending-work.ts";
export { ROOT } from "./tree.ts";

export interface SessionOwner {
	runtime: Subagents;
	id: string;
}

export interface Leftovers {
	children: string[];
	work: Leftover[];
}

export interface SessionRequest {
	context: SpawnContext;
	owner: SessionOwner;
	onCreated: (session: AgentSession) => void;
	onError: (error: ExtensionError) => void;
}

export interface SubagentsOptions {
	createSession: (request: SessionRequest) => Promise<void>;
	remindSession: (session: AgentSession) => Promise<void>;
	disposeSession: (session: AgentSession) => Promise<void>;
	reportOf: (entry: SessionEntry) => string | undefined;
	rootSessionManager?: SessionManager;
	maxDepth?: number;
}

export interface SubagentResult extends RunSummary {
	id: string;
}

export interface Subagents {
	readonly closed: boolean;
	readonly maxDepth: number;
	setMaxDepth(override?: number): void;
	onMaxDepthChange(listener: () => void): () => void;
	canSpawn(parentId: string): boolean;
	get(id: string): Subagent | undefined;
	tree(): Subagent[];
	subscribe(listener: () => void): () => void;
	start(
		parentId: string,
		instructions: string,
		context: SpawnContext,
	): { id: string; result: Promise<SubagentResult> };
	trackCompletion(
		parentId: string,
		completion: Promise<void>,
		leftover?: Leftover,
	): void;
	leftovers(id: string): Leftovers;
	settled(parentId: string): Promise<void>;
	send(id: string, instructions: string): Promise<void>;
	notify(
		id: string,
		notice: Notice,
		deliverAs: "steer" | "followUp",
	): Promise<void>;
	interrupt(id: string): readonly string[];
	abort(id?: string): ReadonlyMap<string, readonly string[]>;
	dispose(): Promise<void>;
}

function createListeners() {
	const callbacks = new Set<() => void>();
	return {
		subscribe(listener: () => void): () => void {
			callbacks.add(listener);
			return () => callbacks.delete(listener);
		},
		emit(): void {
			for (const listener of callbacks) listener();
		},
		clear(): void {
			callbacks.clear();
		},
	};
}

function validateMaxDepth(depth: number): number {
	if (!(depth >= 1 && (Number.isSafeInteger(depth) || depth === Infinity)))
		throw new RangeError(`Invalid subagent max depth: ${depth}`);
	return depth;
}

export function createSubagents({
	createSession,
	remindSession,
	disposeSession,
	reportOf,
	rootSessionManager,
	maxDepth: configuredDepth = Number.POSITIVE_INFINITY,
}: SubagentsOptions): Subagents {
	let maxDepth = validateMaxDepth(configuredDepth);
	const rootLedger =
		rootSessionManager && createUsageLedger(rootSessionManager);
	const nodes = createIndexedTree<SubagentNode>();
	const pending = createPendingWork(fail);
	const cleanupErrors: unknown[] = [];
	const listeners = createListeners();
	const depthListeners = createListeners();
	let closing: Promise<void> | undefined;

	function assertOpen(): void {
		if (closing) throw new Error("Subagents have been shut down.");
	}

	function fail(id: string, error: unknown): void {
		const node = nodes.get(id);
		if (node?.run) node.recordError(error);
		else cleanupErrors.push(error);
	}

	function start(
		parentId: string,
		instructions: string,
		context: SpawnContext,
	) {
		assertOpen();
		if (!instructions.trim())
			throw new Error("Subagent instructions must not be empty.");
		const parent = nodes.get(parentId);
		if (parentId !== ROOT && !parent)
			throw new Error(`Unknown parent: ${parentId}`);
		if (parent?.cancelled) throw new Error(`Parent ${parentId} was aborted.`);
		const depth = (parent?.depth ?? 0) + 1;
		if (depth > maxDepth)
			throw new Error(
				`Subagent depth limit reached: ${parentId} is at the maximum depth (${maxDepth}).`,
			);
		const node = new SubagentNode(
			nodes.nextId(parentId),
			parentId,
			depth,
			instructions,
			context,
		);
		nodes.add(node);
		const result = run(node, instructions, "parent");
		void result.catch(() => {});
		return { id: node.id, result };
	}

	function trackCompletion(
		parentId: string,
		completion: Promise<void>,
		leftover?: Leftover,
	): void {
		const active = nodes.get(parentId)?.run;
		if (active) active.reminded = false;
		pending.track(parentId, completion, leftover);
	}

	function submit(
		node: SubagentNode,
		active: ActiveRun,
		instructions: string,
		origin: InputOrigin,
	): Promise<void> {
		const previous = active.preflight;
		const preflight = Promise.withResolvers<void>();
		active.preflight = preflight.promise;
		const input = origin === "user" ? { text: instructions } : undefined;
		if (input) node.pendingInput.add(input);
		const accepted = (disposition?: string) => {
			const withdrawn = input && !node.pendingInput.delete(input);
			if (withdrawn && disposition === "queued") clearQueue(node);
			releaseHeld(node);
			preflight.resolve();
		};
		const live = () =>
			!node.cancelled && !closing && (!input || node.pendingInput.has(input));
		const prompt = previous.then(async () => {
			try {
				if (input && node.interrupted && live())
					await node.session?.waitForIdle();
				const session = node.session;
				if (!session || !live()) return;
				if (input && node.resolveInterruption()) listeners.emit();
				await session.prompt(instructions, {
					streamingBehavior: "steer",
					preflightResult: accepted,
				});
			} finally {
				accepted();
			}
		});
		trackCompletion(node.id, prompt);
		return prompt;
	}

	async function send(id: string, instructions: string): Promise<void> {
		assertOpen();
		const node = nodes.get(id);
		if (!node) throw new Error(`Unknown subagent: ${id}`);
		if (!instructions.trim()) return;
		if (node.run) {
			if (node.cancelled) throw new Error(`Subagent ${id} is stopping.`);
			const prompt = submit(node, node.run, instructions, "user");
			listeners.emit();
			await prompt;
			listeners.emit();
		} else await run(node, instructions, "user");
	}

	async function wake(
		node: SubagentNode,
		session: AgentSession,
		notice: Notice,
		deliverAs: "steer" | "followUp",
	): Promise<void> {
		const queued = session.isStreaming;
		if (queued) node.queuedNotices.add(notice);
		try {
			await session.sendCustomMessage(notice, {
				deliverAs,
				triggerTurn: true,
			});
		} catch (error) {
			if (queued) node.queuedNotices.delete(notice);
			throw error;
		}
	}

	async function notify(
		id: string,
		notice: Notice,
		deliverAs: "steer" | "followUp",
	): Promise<void> {
		const node = nodes.get(id);
		const session = node?.session;
		if (!node || !session) throw new Error(`Subagent ${id} has no session.`);
		if (node.cancelled || closing) return;
		if (node.interrupted) {
			node.heldNotices.push(notice);
			return;
		}
		await wake(node, session, notice, deliverAs);
	}

	function releaseHeld(node: SubagentNode): void {
		const session = node.session;
		if (!session || node.interrupted) return;
		for (const notice of node.heldNotices.splice(0))
			trackCompletion(node.id, wake(node, session, notice, "steer"));
	}

	async function initialize(node: SubagentNode): Promise<void> {
		try {
			await createSession({
				context: node.context,
				owner: { runtime, id: node.id },
				onCreated: (session) => attach(node, session),
				onError: ({ error }) => {
					fail(node.id, new Error(error));
					listeners.emit();
				},
			});
		} catch (error) {
			node.recordError(error);
			const session = node.session;
			node.session = undefined;
			if (session) await detach(node, session);
		}
	}

	async function prepareRun(node: SubagentNode): Promise<number> {
		let firstEntry: number | undefined;
		try {
			firstEntry = node.session?.sessionManager.getEntries().length;
			await setImmediate();
			if (!node.session && !node.cancelled && !closing) await initialize(node);
			if (node.cancelled || closing) abort(node.id);
			firstEntry ??= node.session?.sessionManager.getEntries().length;
		} catch (error) {
			node.recordError(error);
		}
		return firstEntry ?? 0;
	}

	async function remind(session: AgentSession): Promise<void> {
		await remindSession(session);
	}

	async function run(
		node: SubagentNode,
		instructions: string,
		origin: InputOrigin,
	): Promise<SubagentResult> {
		node.resetForRun();
		const ready = prepareRun(node);
		const active: ActiveRun = {
			origin,
			reminded: false,
			preflight: ready,
		};
		const settlement = Promise.withResolvers<void>();
		node.run = active;
		const ledgers: UsageLedger[] = rootLedger ? [rootLedger] : [];
		for (const ancestor of nodes.ancestors(node)) {
			if (ancestor.session)
				ledgers.push(createUsageLedger(ancestor.session.sessionManager));
			if (ancestor.run) trackCompletion(ancestor.id, settlement.promise);
		}
		trackCompletion(ROOT, settlement.promise);
		void submit(node, active, instructions, origin);
		try {
			listeners.emit();
			const firstEntry = await ready;
			for (;;) {
				try {
					await pending.settled(node.id);
					await node.session?.waitForIdle();
					if (pending.has(node.id) || node.session?.isIdle === false) continue;
				} catch (error) {
					node.recordError(error);
				}
				if (node.interruption) {
					await node.interruption.promise;
					continue;
				}
				const entries =
					node.session?.sessionManager.getEntries().slice(firstEntry) ?? [];
				const { unreported, ...summary } = summarizeRun(entries, {
					cancelled: node.cancelled,
					error: node.error,
					reportOf: origin === "parent" ? reportOf : undefined,
				});
				if (unreported && !active.reminded && node.session && !closing) {
					active.reminded = true;
					pending.track(node.id, remind(node.session));
					continue;
				}
				node.status = summary.status;
				node.error = summary.error;
				billUsage(
					ledgers,
					node.id,
					node.session?.model ?? node.context.model,
					summarizeOwnUsage(entries),
				);
				return { id: node.id, ...summary };
			}
		} finally {
			node.run = undefined;
			settlement.resolve();
			listeners.emit();
		}
	}

	function leftovers(id: string): Leftovers {
		return {
			children: nodes
				.childrenOf(id)
				.filter((child) => child.delegated && !child.cancelled)
				.map((child) => child.id),
			work: pending.running(id),
		};
	}

	function attach(node: SubagentNode, session: AgentSession): void {
		node.unsubscribe?.();
		node.session = session;
		node.unsubscribe = session.subscribe((event) => {
			if ((node.cancelled || node.interrupted) && event.type === "agent_start")
				stopSession(session);
			if (event.type === "message_end" && event.message.role === "custom")
				node.acknowledgeNotice(event.message);
			updateLiveTools(node.liveTools, event);
			listeners.emit();
		});
		listeners.emit();
	}

	async function detach(
		node: SubagentNode,
		session: AgentSession | undefined,
	): Promise<void> {
		try {
			if (session) await disposeSession(session);
		} catch (error) {
			cleanupErrors.push(error);
		}
		try {
			node.unsubscribe?.();
		} catch (error) {
			cleanupErrors.push(error);
		}
		node.unsubscribe = undefined;
	}

	function stopSession(session: AgentSession): void {
		try {
			trackCompletion(ROOT, session.abort());
		} catch (error) {
			cleanupErrors.push(error);
		}
	}

	function clearQueue(node: SubagentNode): string[] {
		const { input, lostNotices } = node.clearSessionQueue((error) =>
			cleanupErrors.push(error),
		);
		if (!node.cancelled && !closing) {
			node.heldNotices.push(...lostNotices);
			releaseHeld(node);
		}
		return input;
	}

	function withdraw(node: SubagentNode): string[] {
		const pendingInput = node.withdrawPendingInput();
		return [...clearQueue(node), ...pendingInput];
	}

	function interrupt(id: string): string[] {
		if (closing) return [];
		const node = nodes.get(id);
		if (!node?.beginInterruption()) return [];
		const input = withdraw(node);
		if (node.session) stopSession(node.session);
		listeners.emit();
		return input;
	}

	function abort(id = ROOT): Map<string, string[]> {
		const discarded = new Map<string, string[]>();
		for (const node of nodes.subtree(id)) {
			if (node.status !== "running") continue;
			node.cancelled = true;
			node.heldNotices.length = 0;
			node.resolveInterruption();
			const input = withdraw(node);
			if (input.length) discarded.set(node.id, input);
			if (node.session) stopSession(node.session);
			listeners.emit();
		}
		return discarded;
	}

	function dispose(): Promise<void> {
		if (closing) return closing;
		closing = Promise.resolve().then(async () => {
			await pending.settleAll();
			await Promise.all(
				Array.from(nodes.subtree(ROOT), (node) => detach(node, node.session)),
			);
			listeners.clear();
			depthListeners.clear();
			nodes.clear();
			if (cleanupErrors.length)
				throw new AggregateError(cleanupErrors, "Subagent cleanup failed.");
		});
		abort();
		listeners.emit();
		return closing;
	}

	const runtime: Subagents = {
		get closed() {
			return closing !== undefined;
		},
		get maxDepth() {
			return maxDepth;
		},
		setMaxDepth(override = configuredDepth) {
			assertOpen();
			if (override === maxDepth) return;
			maxDepth = validateMaxDepth(override);
			depthListeners.emit();
		},
		onMaxDepthChange: depthListeners.subscribe,
		canSpawn: (parentId) => (nodes.get(parentId)?.depth ?? 0) < maxDepth,
		get: (id) => nodes.get(id),
		tree: nodes.preorder,
		subscribe: listeners.subscribe,
		start,
		trackCompletion,
		leftovers,
		settled: pending.settled,
		send,
		notify,
		interrupt,
		abort,
		dispose,
	};
	return runtime;
}
