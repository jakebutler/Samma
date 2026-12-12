import type { ActiveAccountScope } from "../types/electron";

// In-flight renderer operations still observe scope changes. The local profile
// does not acquire credentials or validate hosted sessions.
let snapshot: { observedGeneration: number | null; hasToken: boolean } = {
  observedGeneration: null,
  hasToken: false,
};
const subscribers = new Set<() => void>();

export function observeAuthTokenStateEvent(event: { generation: number; hasToken: boolean }) {
  if (event.generation === snapshot.observedGeneration && event.hasToken === snapshot.hasToken)
    return;
  snapshot = { observedGeneration: event.generation, hasToken: event.hasToken };
  subscribers.forEach((notify) => notify());
}

export function subscribeAuthRequestContext(notify: () => void) {
  subscribers.add(notify);
  return () => {
    subscribers.delete(notify);
  };
}

export const getAuthRequestContextSnapshot = () => snapshot;
export const hasUsableCredential = () => false;
export const getValidatedAuthGeneration = (): number | null => null;
export const hasValidatedAuthContext = () => false;

export function subscribeAuthBoundary(onChange: () => void): () => void {
  let generation = snapshot.observedGeneration;
  let accountScope: ActiveAccountScope | null | undefined;
  let active = true;
  let broadcastReceived = false;
  const unsubscribeAuth = subscribeAuthRequestContext(() => {
    if (generation === snapshot.observedGeneration) return;
    generation = snapshot.observedGeneration;
    onChange();
  });
  const unsubscribeScope = window.electronAPI?.onActiveAccountScopeChanged?.((scope) => {
    broadcastReceived = true;
    if (
      accountScope?.accountId !== scope?.accountId ||
      accountScope?.authGeneration !== scope?.authGeneration
    ) {
      accountScope = scope;
      onChange();
    }
  });
  void window.electronAPI?.getActiveAccountScope?.().then((scope) => {
    if (active && !broadcastReceived) accountScope = scope;
  });
  return () => {
    active = false;
    unsubscribeAuth();
    unsubscribeScope?.();
  };
}

export function subscribeAccountBoundary(onChange: () => void): () => void {
  let hadToken = snapshot.hasToken;
  let accountId: string | null | undefined = undefined;
  let active = true;
  let broadcastReceived = false;
  const updateAccount = (nextAccountId: string | null) => {
    if (accountId !== undefined && accountId !== nextAccountId) {
      accountId = nextAccountId;
      onChange();
      return;
    }
    accountId = nextAccountId;
  };
  const unsubscribeAuth = subscribeAuthRequestContext(() => {
    const signedOut = hadToken && !snapshot.hasToken;
    hadToken = snapshot.hasToken;
    if (signedOut) {
      accountId = null;
      onChange();
      return;
    }
  });
  const unsubscribeScope = window.electronAPI?.onActiveAccountScopeChanged?.((scope) => {
    broadcastReceived = true;
    updateAccount(scope?.accountId ?? null);
  });
  void window.electronAPI
    ?.getActiveAccountScope?.()
    .then((scope) => {
      if (active && !broadcastReceived && accountId === undefined)
        accountId = scope?.accountId ?? null;
    })
    .catch(() => {});
  return () => {
    active = false;
    unsubscribeAuth();
    unsubscribeScope?.();
  };
}
