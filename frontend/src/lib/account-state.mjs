export function accountViewState(data, error) {
  if (error) return 'unreachable';
  if (data?.status === 'expired' || data?.account?.status === 'expired') return 'expired';
  if (data?.status === 'signed_in') return data.gateway_reachable === false ? 'unreachable' : 'signed_in';
  return 'signed_out';
}
