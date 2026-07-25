// In-flight submission guard, shared by the submit route, the status route, and
// the phase-2 job chain to prevent a submission being processed twice
// concurrently. ESM modules are singletons, so this one Set instance is shared
// by every importer — do NOT construct a second Set anywhere; that would split
// the guard and silently break phase-2 de-duplication.
export const processingSubmissions = new Set();
