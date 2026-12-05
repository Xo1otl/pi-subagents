import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
	AgentSession,
	CreateAgentSessionOptions,
} from "@earendil-works/pi-coding-agent";
import { errorMessage } from "./errors.ts";
import type { SubagentToolExecution } from "./live-tools.ts";
import type { RunSummary } from "./summary.ts";

export interface SpawnContext
	extends Pick<CreateAgentSessionOptions, "agentDir" | "modelRuntime"> {
	cwd: string;
	model: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	projectTrusted: boolean;
	parentSession?: string;
}

export type Notice = Parameters<AgentSession["sendCustomMessage"]>[0];

export type InputOrigin = "parent" | "user";

export interface ActiveRun {
	readonly origin: InputOrigin;
	reminded: boolean;
	preflight: Promise<unknown>;
}

export interface Subagent {
	readonly id: string;
	readonly parentId: string;
	readonly depth: number;
	readonly instructions: string;
	readonly session?: AgentSession;
	readonly context: SpawnContext;
	readonly status: "running" | RunSummary["status"];
	readonly error?: string;
	readonly cancelled: boolean;
	readonly interrupted: boolean;
	readonly delegated: boolean;
	readonly liveTools: ReadonlyMap<string, SubagentToolExecution>;
	readonly queuedInput: readonly string[];
}

export class SubagentNode implements Subagent {
	readonly id: string;
	readonly parentId: string;
	readonly depth: number;
	readonly instructions: string;
	readonly context: SpawnContext;
	readonly liveTools = new Map<string, SubagentToolExecution>();
	readonly pendingInput = new Set<{ readonly text: string }>();
	readonly queuedNotices = new Set<Notice>();
	readonly heldNotices: Notice[] = [];

	session?: AgentSession;
	status: Subagent["status"] = "running";
	error?: string;
	cancelled = false;
	interruption?: PromiseWithResolvers<void>;
	run?: ActiveRun;
	unsubscribe?: () => void;

	constructor(
		id: string,
		parentId: string,
		depth: number,
		instructions: string,
		context: SpawnContext,
	) {
		this.id = id;
		this.parentId = parentId;
		this.depth = depth;
		this.instructions = instructions;
		this.context = context;
	}

	get interrupted(): boolean {
		return this.interruption !== undefined;
	}

	get delegated(): boolean {
		return this.run?.origin === "parent";
	}

	get queuedInput(): readonly string[] {
		return [
			...(this.session?.getSteeringMessages() ?? []),
			...(this.session?.getFollowUpMessages() ?? []),
			...Array.from(this.pendingInput, ({ text }) => text),
		];
	}

	recordError(error: unknown): void {
		this.error ??= errorMessage(error);
	}

	resetForRun(): void {
		this.cancelled = false;
		this.status = "running";
		this.error = undefined;
		this.liveTools.clear();
	}

	beginInterruption(): boolean {
		if (this.status !== "running" || this.cancelled || this.interruption)
			return false;
		this.interruption = Promise.withResolvers();
		return true;
	}

	resolveInterruption(): boolean {
		const interruption = this.interruption;
		if (!interruption) return false;
		this.interruption = undefined;
		interruption.resolve();
		return true;
	}

	acknowledgeNotice(message: {
		customType: string;
		content: unknown;
		details?: unknown;
	}): void {
		for (const notice of this.queuedNotices) {
			if (
				notice.customType === message.customType &&
				notice.content === message.content &&
				notice.details === message.details
			) {
				this.queuedNotices.delete(notice);
				break;
			}
		}
	}

	clearSessionQueue(onError: (error: unknown) => void): {
		input: string[];
		lostNotices: Notice[];
	} {
		const lostNotices = [...this.queuedNotices];
		this.queuedNotices.clear();
		let input: string[] = [];
		try {
			const queued = this.session?.clearQueue();
			if (queued) input = [...queued.steering, ...queued.followUp];
		} catch (error) {
			onError(error);
		}
		return { input, lostNotices };
	}

	withdrawPendingInput(): string[] {
		const input = Array.from(this.pendingInput, ({ text }) => text);
		this.pendingInput.clear();
		return input;
	}
}
