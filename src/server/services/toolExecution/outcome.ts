/** Completion of an MCP exchange and success of its action are independent. */
export const toolOutcome = (
  success: boolean | undefined,
  result?: { error?: { code?: string }; state?: { isError?: unknown } },
) => {
  if (result?.error?.code === 'MCP_OUTCOME_UNKNOWN') return 'unknown';
  if (success === false || result?.state?.isError === true) return 'failed';
  return success === true ? 'completed' : 'unknown';
};
