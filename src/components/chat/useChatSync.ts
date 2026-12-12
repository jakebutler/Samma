import { useEffect, useRef, useState } from "react";
import type { StoredChatConversation } from "./chatPersistence";
import type { Message } from "./types";

interface Changes {
  conversations: Set<string>;
  messages: Set<string>;
}

// A pull announces individual items, often hundreds of messages in one page.
export function useChatSync(refresh: (changes: Changes) => void): void {
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let conversations = new Set<string>();
    let messages = new Set<string>();
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        latest.current({ conversations, messages });
        conversations = new Set();
        messages = new Set();
      }, 100);
    };
    const offConversation = window.electronAPI?.onConversationSynced?.(({ itemId }) => {
      conversations.add(itemId);
      schedule();
    });
    const offMessage = window.electronAPI?.onMessageSynced?.(({ itemId }) => {
      messages.add(itemId);
      schedule();
    });
    return () => {
      clearTimeout(timer);
      offConversation?.();
      offMessage?.();
    };
  }, []);
}

// A message event names the message, not its conversation. Check against the saved
// rows (including newly arrived ones) and look for removed rows in the shown history.
// Don't replace an unrelated chat's transient errors or disturb its claim.
function touchesChat(changes: Changes, row: StoredChatConversation, shown: Message[]): boolean {
  if (!row.client_conversation_id || changes.conversations.has(row.client_conversation_id))
    return true;
  if (!changes.messages.size) return false;
  const saved = new Set<number>();
  for (const message of row.messages) {
    if (!message.client_message_id || changes.messages.has(message.client_message_id)) return true;
    saved.add(message.id);
  }
  return shown.some((message) => message.dbId != null && !saved.has(message.dbId));
}

export function useSyncedConversation(
  id: number | null,
  busy: boolean,
  messages: Message[],
  reload: (row: StoredChatConversation | null) => Promise<void>
): void {
  const latest = useRef({ messages, reload });
  latest.current = { messages, reload };
  const [pending, setPending] = useState<(Changes & { id: number }) | null>(null);
  useChatSync((changes) => {
    if (id === null) return;
    setPending((previous) =>
      previous?.id === id
        ? {
            id,
            conversations: new Set([...previous.conversations, ...changes.conversations]),
            messages: new Set([...previous.messages, ...changes.messages]),
          }
        : { id, ...changes }
    );
  });

  useEffect(() => {
    if (!pending) return;
    if (pending.id !== id) {
      setPending(null);
      return;
    }
    if (busy) return;
    let cancelled = false;
    const consume = () => setPending((current) => (current === pending ? null : current));
    void window.electronAPI
      ?.getAgentConversation?.(id)
      .then((row) => {
        if (cancelled) return;
        // Opening the saved chat can itself set busy. Consume this batch first.
        consume();
        if (row === null || touchesChat(pending, row, latest.current.messages))
          return latest.current.reload(row);
      })
      .catch(() => {
        // A failed background read isn't evidence of deletion. Keep the shown chat.
        if (!cancelled) consume();
      });
    return () => {
      cancelled = true;
    };
  }, [id, pending, busy]);
}
