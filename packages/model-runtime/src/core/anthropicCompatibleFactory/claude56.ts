export const isClaude56 = (model: string) => /^claude-(?:opus|sonnet)-5-6$/.test(model);

// Studio's authenticated billing proxy owns the provider key. Never send these
// requests to an SDK default, a user-defined endpoint or another runtime.
export function assertClaudeRoute(model: string, provider?: string, baseURL?: string) {
  if (!/(?:^|\/)claude-(?:opus|sonnet)-5[.-]6(?:$|:)/i.test(model)) return;
  if (
    !isClaude56(model) ||
    provider !== 'anthropic' ||
    baseURL?.replace(/\/$/, '') !== 'http://127.0.0.1:8202/api/billing-proxy/anthropic'
  ) {
    throw new Error('Claude 5.6 requires the Studio Anthropic route');
  }
}
