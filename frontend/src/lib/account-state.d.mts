export type AccountViewState = 'signed_in' | 'signed_out' | 'expired' | 'unreachable';
export function accountViewState(data: Record<string, unknown> | undefined, error?: unknown): AccountViewState;
