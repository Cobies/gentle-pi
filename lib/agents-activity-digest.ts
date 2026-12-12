// Gentle Agents activity digest (dynamic specialists, S4).
//
// A finished child's report says what it ANSWERED. The parent sometimes needs
// what the child DID: which files the examination actually opened, which
// commands ran, what failed, what it decided to skip. The thread already
// records that, but handing the raw thread to the parent would cost far more
// context than the report. This module reduces it to a bounded, deterministic
// digest and is honest about the slices it did not read.

import { THREAD_ITEM, type TaskThread, type ToolItem } from "./agents-protocol.ts";

export interface DigestLimits {
	/** Hard ceiling on the rendered digest. */
	maxBytes: number;
	/** Entries listed per section; the rest are summarized as a count. */
	maxEntries: number;
	/** Characters kept from one entry, command or note. */
	maxEntryChars: number;
}

export const DIGEST_LIMITS: DigestLimits = { maxBytes: 8_192, maxEntries: 20, maxEntryChars: 160 };

export interface DigestCounts {
	tools: number;
	reads: number;
	commands: number;
	writes: number;
	web: number;
	memory: number;
	delegations: number;
	failures: number;
	notes: number;
	other: number;
}

export interface ActivityDigest {
	text: string;
	bytes: number;
	truncated: boolean;
	/** Entries actually listed, after dedupe and section bounds. */
	entries: number;
	counts: DigestCounts;
}

export interface DigestOptions {
	maxBytes?: number;
	maxEntries?: number;
	/** Analyze only the most recent N thread items. */
	tail?: number;
}

const READ_TOOLS = new Set(["read", "grep", "find", "ls", "glob", "ast_grep_search", "ast_grep_outline", "symbol_search", "module_report", "project_report", "read_symbol", "read_enclosing", "lens_diagnostics", "codegraph_explore", "pdf_extract"]);
const COMMAND_TOOLS = new Set(["bash", "bash_background", "monitor"]);
const WRITE_TOOLS = new Set(["write", "edit", "ast_grep_replace"]);
const WEB_TOOLS = new Set(["web_search", "fetch_content", "get_search_content", "source_check"]);

type Section = "reads" | "commands" | "writes" | "web" | "memory" | "delegations" | "failures" | "notes" | "other";

const SECTION_TITLES: Record<Section, string> = {
	reads: "Reads",
	commands: "Commands",
	writes: "Writes",
	web: "Web",
	memory: "Memory",
	delegations: "Delegation",
	failures: "Failures",
	notes: "Notes",
	other: "Other",
};
const SECTION_ORDER: readonly Section[] = ["reads", "commands", "writes", "web", "memory", "delegations", "failures", "notes", "other"];

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const clip = (value: string, limit: number): string => (value.length <= limit ? value : `${value.slice(0, Math.max(0, limit - 1))}…`);
const firstLine = (value: string): string => value.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";

function classify(name: string): Section {
	if (READ_TOOLS.has(name)) return "reads";
	if (COMMAND_TOOLS.has(name)) return "commands";
	if (WRITE_TOOLS.has(name)) return "writes";
	if (WEB_TOOLS.has(name)) return "web";
	if (name.startsWith("mem_")) return "memory";
	if (name.startsWith("subagent_")) return "delegations";
	return "other";
}

function entryFor(section: Section, name: string, args: Record<string, unknown>, item: ToolItem): string {
	const path = text(args.path) ?? text(args.filePath) ?? text(args.file_path);
	const pattern = text(args.pattern) ?? text(args.query) ?? text(args.symbol);
	switch (section) {
		case "commands": {
			const command = text(args.command);
			return command ? `$ ${firstLine(command)}` : name;
		}
		case "writes":
			return path ? `${name} ${path}` : name;
		case "web":
			return pattern ? `${name} "${pattern}"${path ? ` → ${path}` : ""}` : name;
		case "delegations": {
			const agent = text(args.agent);
			const label = text(args.label);
			return agent ? `${agent}${label ? ` — ${label}` : ""}` : name;
		}
		case "memory":
			return pattern ? `${name} "${pattern}"` : name;
		case "reads": {
			if (name === "read" && path) return `read ${path}`;
			if (name === "grep" && pattern) return `grep "${pattern}"${path ? ` in ${path}` : ""}`;
			if (name === "find" && pattern) return `find ${pattern}`;
			if (path) return `${name} ${path}`;
			if (pattern) return `${name} "${pattern}"`;
			return name;
		}
		default: {
			const failure = item.isError ? firstLine(item.output) : "";
			return failure ? `${name} — ${failure}` : name;
		}
	}
}

interface Bucket {
	order: string[];
	counts: Map<string, number>;
}

const emptyBucket = (): Bucket => ({ order: [], counts: new Map() });

function add(bucket: Bucket, entry: string): void {
	const previous = bucket.counts.get(entry);
	if (previous === undefined) bucket.order.push(entry);
	bucket.counts.set(entry, (previous ?? 0) + 1);
}

/** Reduces one thread to the bounded digest the parent reads instead of the transcript. */
export function buildActivityDigest(thread: TaskThread, options: DigestOptions = {}): ActivityDigest {
	const maxBytes = Math.max(256, options.maxBytes ?? DIGEST_LIMITS.maxBytes);
	const maxEntries = Math.max(1, options.maxEntries ?? DIGEST_LIMITS.maxEntries);
	const analyzed = options.tail !== undefined && options.tail > 0 ? thread.items.slice(-options.tail) : thread.items;
	const buckets = Object.fromEntries(SECTION_ORDER.map((section) => [section, emptyBucket()])) as Record<Section, Bucket>;
	const counts: DigestCounts = { tools: 0, reads: 0, commands: 0, writes: 0, web: 0, memory: 0, delegations: 0, failures: 0, notes: 0, other: 0 };

	for (const item of analyzed) {
		if (item.kind === THREAD_ITEM.NOTE) {
			counts.notes += 1;
			add(buckets.notes, clip(firstLine(item.text) || "(note without text)", DIGEST_LIMITS.maxEntryChars));
			continue;
		}
		if (item.kind !== THREAD_ITEM.TOOL) continue;
		counts.tools += 1;
		const section = classify(item.name);
		counts[section] += 1;
		add(buckets[section], clip(entryFor(section, item.name, item.args ?? {}, item), DIGEST_LIMITS.maxEntryChars));
		if (item.isError) {
			counts.failures += 1;
			add(buckets.failures, clip(entryFor("failures", item.name, item.args ?? {}, item), DIGEST_LIMITS.maxEntryChars));
		}
	}

	const truncatedBySection = new Set<Section>();
	const head: string[] = ["## Activity digest", ""];
	const hasActivity = counts.tools > 0 || counts.notes > 0;
	if (!hasActivity) {
		head.push("No tool activity recorded for this task.");
	} else {
		const summary = [`${counts.tools} tool call${counts.tools === 1 ? "" : "s"}`, `${counts.failures} failed`];
		if (options.tail !== undefined && options.tail > 0 && analyzed.length < thread.items.length) summary.push(`last ${analyzed.length} of ${thread.items.length} thread items`);
		head.push(summary.join(" · "));
		if (thread.dropped > 0) {
			head.push("");
			head.push(`${thread.dropped} earlier item${thread.dropped === 1 ? " was" : "s were"} dropped by the thread limit: this digest cannot describe them.`);
		}
	}

	// Sections are whole units: a byte cut drops the LAST sections whole and names
	// them, so the digest never claims to have described a section it removed.
	const blocks: Array<{ title: Section; lines: string[]; entries: number }> = [];
	if (hasActivity) {
		for (const section of SECTION_ORDER) {
			const bucket = buckets[section];
			if (section === "other" && counts.tools === 0) continue;
			if (bucket.order.length === 0) continue;
			const lines: string[] = [];
			for (const entry of bucket.order.slice(0, maxEntries)) {
				const seen = bucket.counts.get(entry) ?? 1;
				lines.push(`- ${entry}${seen > 1 ? ` (×${seen})` : ""}`);
			}
			if (bucket.order.length > maxEntries) {
				truncatedBySection.add(section);
				lines.push(`- … and ${bucket.order.length - maxEntries} more`);
			}
			blocks.push({ title: section, lines, entries: Math.min(bucket.order.length, maxEntries) });
		}
	}

	const render = (kept: readonly (typeof blocks)[number][], dropped: readonly Section[]): string => {
		const out = [...head];
		for (const block of kept) out.push("", `### ${SECTION_TITLES[block.title]}`, ...block.lines);
		if (dropped.length > 0) {
			out.push("", `… bounded at ${maxBytes} bytes: ${dropped.length} section${dropped.length === 1 ? "" : "s"} dropped (${dropped.map((section) => SECTION_TITLES[section]).join(", ")}). Narrow with tail or a larger max_bytes.`);
		}
		return out.join("\n");
	};

	let kept = blocks.slice();
	let dropped: Section[] = [];
	let rendered = render(kept, dropped);
	while (Buffer.byteLength(rendered, "utf8") > maxBytes && kept.length > 0) {
		dropped = [kept.pop()!.title, ...dropped];
		rendered = render(kept, dropped);
	}
	const entries = kept.reduce((total, block) => total + block.entries, 0);
	const bytes = Buffer.byteLength(rendered, "utf8");
	return { text: rendered, bytes, truncated: dropped.length > 0 || truncatedBySection.size > 0, entries, counts };
}
