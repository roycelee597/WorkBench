import { createContext } from "react";
import type { ProgramMetadataItem, ProgramMetadataSource, ProgramMetadataTarget } from "./api";

export type ProgramCandidate = {
  target: ProgramMetadataTarget;
  programKey?: string | null | undefined;
};

function keyFor(target: ProgramMetadataTarget) {
  return target.kind === "startup"
    ? `startup:${target.id}`
    : `process:${target.pid}:${target.startedAt}`;
}

const cacheLimit = 512;
const batchSize = 12;

export class ProgramCache {
  private readonly entries = new Map<string, ProgramMetadataItem>();
  private readonly programs = new Map<string, ProgramMetadataItem>();
  private readonly demand = new Map<symbol, readonly (ProgramCandidate | null)[]>();
  private readonly listeners = new Set<() => void>();
  private reader = (candidate: ProgramCandidate | null) => this.get(candidate);
  private timer: ReturnType<typeof setTimeout> | undefined;
  private request: AbortController | undefined;
  private active = false;

  constructor(private source: ProgramMetadataSource) {}

  configure(source: ProgramMetadataSource, active: boolean) {
    this.source = source;
    if (this.active === active) return;
    this.active = active;
    if (active) this.schedule();
    else {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.request?.abort();
    }
  }

  get = (candidate: ProgramCandidate | null): ProgramMetadataItem | undefined => {
    if (!candidate) return undefined;
    const { target, programKey } = candidate;
    return (
      (programKey ? this.programs.get(programKey) : undefined) ?? this.entries.get(keyFor(target))
    );
  };

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = () => this.reader;

  report(owner: symbol, candidates: readonly (ProgramCandidate | null)[]) {
    this.demand.set(owner, candidates);
    this.schedule();
  }

  forget(owner: symbol) {
    this.demand.delete(owner);
    if (this.demand.size === 0) this.request?.abort();
  }

  private schedule() {
    if (!this.active || this.timer !== undefined || this.request) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.load();
    }, 65);
  }

  private batch() {
    const seen = new Set<string>();
    const targets: ProgramCandidate[] = [];
    for (const candidates of this.demand.values()) {
      for (const candidate of candidates) {
        if (!candidate || this.get(candidate)) continue;
        const key = candidate.programKey ?? keyFor(candidate.target);
        if (seen.has(key)) continue;
        seen.add(key);
        targets.push(candidate);
        if (targets.length === batchSize) return targets;
      }
    }
    return targets;
  }

  private async load() {
    const pending = this.batch();
    if (!this.active || !pending.length) return;
    const request = new AbortController();
    this.request = request;
    let items: ProgramMetadataItem[];
    try {
      items = await this.source.read(
        pending.map(({ target }) => target),
        request.signal,
      );
    } catch {
      items = [];
    }
    this.request = undefined;
    if (!request.signal.aborted) {
      const returned = new Map(items.map((item) => [keyFor(item.target), item]));
      for (const candidate of pending) {
        const key = keyFor(candidate.target);
        const item = returned.get(key) ?? { target: candidate.target };
        this.remember(this.entries, key, item);
        const program = item.programKey ?? candidate.programKey;
        if (program) this.remember(this.programs, program, item);
      }
      this.reader = (candidate) => this.get(candidate);
      for (const listener of this.listeners) listener();
    }
    this.schedule();
  }

  private remember(map: Map<string, ProgramMetadataItem>, key: string, item: ProgramMetadataItem) {
    map.delete(key);
    map.set(key, item);
    if (map.size > cacheLimit) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }
}

export const ProgramCacheContext = createContext<ProgramCache | null>(null);
