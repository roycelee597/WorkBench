import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import { ProgramCacheContext, type ProgramCandidate } from "./program-cache";

export { ProgramIcon, ProgramMetadataProvider } from "./ProgramMetadataView";

const missing = () => undefined;
const emptySnapshot = () => missing;
const noSubscribe = () => () => undefined;

export function processProgram(row: {
  pid?: number | null | undefined;
  startedAt?: string | null | undefined;
  programKey?: string | null | undefined;
}): ProgramCandidate | null {
  return row.pid != null && row.startedAt
    ? {
        target: { kind: "process", pid: row.pid, startedAt: row.startedAt },
        programKey: row.programKey,
      }
    : null;
}

export function startupProgram(row: {
  id?: string | null | undefined;
  programKey?: string | null | undefined;
}): ProgramCandidate | null {
  return row.id ? { target: { kind: "startup", id: row.id }, programKey: row.programKey } : null;
}

export function useProgramInfo() {
  const cache = useContext(ProgramCacheContext);
  return useSyncExternalStore(cache?.subscribe ?? noSubscribe, cache?.snapshot ?? emptySnapshot);
}

export function useVisiblePrograms(candidates: readonly (ProgramCandidate | null)[]) {
  const cache = useContext(ProgramCacheContext);
  const [owner] = useState(() => Symbol("可见程序"));
  useEffect(() => {
    cache?.report(owner, candidates);
  }, [cache, candidates, owner]);
  useEffect(() => () => cache?.forget(owner), [cache, owner]);
}
