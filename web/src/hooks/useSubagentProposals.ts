import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, type ChatMessageItem, type SubagentProposalView } from '../lib/api';
import { normalizeChatMessages } from '../lib/domain-normalizers';
import {
  hasProposalCompletionMessage,
  shouldPollSubagentProposals,
  subagentProposalSignature,
} from '../lib/subagent-cards';

export interface UseSubagentProposalsParams {
  activeThreadId: string | null;
  activeThreadIdRef: { current: string | null };
  setMessages: (next: ChatMessageItem[] | ((prev: ChatMessageItem[]) => ChatMessageItem[])) => void;
  setSendError: (err: string | null) => void;
}

/**
 * Manages thread-scoped subagent delegation proposals, session grants,
 * active-proposal polling, and approve/inline/cancel decisions.
 */
export function useSubagentProposals({
  activeThreadId,
  activeThreadIdRef,
  setMessages,
  setSendError,
}: UseSubagentProposalsParams) {
  const [subagentProposals, setSubagentProposals] = useState<SubagentProposalView[]>([]);
  const [subagentBusyId, setSubagentBusyId] = useState<string | null>(null);
  const [subagentSessionGrants, setSubagentSessionGrants] = useState<Array<{ category: string }>>([]);
  const subagentSigRef = useRef<string>('');

  const refreshSubagentProposals = useCallback(async (threadId: string | null) => {
    if (!threadId) {
      setSubagentProposals([]);
      subagentSigRef.current = '';
      return;
    }
    try {
      const res = await api.getSubagentProposals(threadId);
      if (activeThreadIdRef.current !== threadId) return;
      const next = res.proposals ?? [];
      subagentSigRef.current = subagentProposalSignature(next);
      setSubagentProposals(next);
    } catch { /* proposal polling is best-effort */ }
  }, [activeThreadIdRef]);

  const refreshSubagentGrants = useCallback(async (threadId: string | null) => {
    if (!threadId) {
      setSubagentSessionGrants([]);
      return;
    }
    try {
      const res = await api.getThreadSubagentGrants(threadId);
      if (activeThreadIdRef.current !== threadId) return;
      setSubagentSessionGrants(res.grants ?? []);
    } catch { /* best-effort */ }
  }, [activeThreadIdRef]);

  const hasRunningSubagentProposal = shouldPollSubagentProposals(subagentProposals);

  useEffect(() => {
    if (!activeThreadId) {
      subagentSigRef.current = '';
      setSubagentProposals([]);
      setSubagentSessionGrants([]);
      return;
    }
    void refreshSubagentGrants(activeThreadId);
  }, [activeThreadId, refreshSubagentGrants]);

  useEffect(() => {
    if (!activeThreadId || !hasRunningSubagentProposal) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void (async () => {
        try {
          const res = await api.getSubagentProposals(activeThreadId);
          if (cancelled || activeThreadIdRef.current !== activeThreadId) return;
          const next = res.proposals ?? [];
          const nextSig = subagentProposalSignature(next);
          const changed = subagentSigRef.current !== nextSig;
          subagentSigRef.current = nextSig;
          setSubagentProposals(next);
          if (changed) {
            const mres = await api.getChatMessages(activeThreadId);
            if (!cancelled && activeThreadIdRef.current === activeThreadId && mres.messages) {
              setMessages(normalizeChatMessages(mres.messages));
            }
          }
        } catch { /* keep polling while proposal is running */ }
      })();
    }, 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [activeThreadId, activeThreadIdRef, hasRunningSubagentProposal, setMessages]);

  const handleSubagentProposalDecision = useCallback(async (
    proposalId: string,
    decision: 'approve' | 'inline' | 'cancel',
    selectedItemIds?: string[],
    rememberSession?: boolean,
  ) => {
    setSubagentBusyId(proposalId);
    setSendError(null);
    try {
      const res = await api.decideSubagentProposal(proposalId, {
        decision,
        ...(selectedItemIds !== undefined ? { selected_item_ids: selectedItemIds } : {}),
        ...(rememberSession ? { remember_session: true } : {}),
      });
      const tid = activeThreadId;
      if (tid && decision !== 'cancel' && res.started !== false) {
        const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        for (let i = 0; i < 80; i += 1) {
          const [pres, mres] = await Promise.all([
            api.getSubagentProposals(tid).catch(() => null),
            api.getChatMessages(tid).catch(() => null),
          ]);
          if (activeThreadIdRef.current !== tid) return;
          const list = pres?.proposals ?? [];
          if (pres) {
            subagentSigRef.current = subagentProposalSignature(list);
            setSubagentProposals(list);
          }
          const msgs = mres?.messages;
          if (msgs) setMessages(normalizeChatMessages(msgs));
          const p = list.find((x) => x.proposalId === proposalId);
          const terminal = Boolean(p && p.status !== 'pending' && p.status !== 'running');
          if (terminal && (!msgs || hasProposalCompletionMessage(proposalId, msgs))) break;
          await sleep(700);
        }
        await refreshSubagentGrants(tid);
      } else {
        await Promise.all([refreshSubagentProposals(tid), refreshSubagentGrants(tid)]);
        if (tid && activeThreadIdRef.current === tid) {
          const reloaded = await api.getChatMessages(tid);
          if (reloaded.messages && activeThreadIdRef.current === tid) {
            setMessages(normalizeChatMessages(reloaded.messages));
          }
        }
      }
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Subagent decision failed');
    } finally {
      setSubagentBusyId(null);
    }
  }, [activeThreadId, activeThreadIdRef, refreshSubagentGrants, refreshSubagentProposals, setMessages, setSendError]);

  return {
    subagentProposals,
    setSubagentProposals,
    subagentBusyId,
    subagentSessionGrants,
    refreshSubagentProposals,
    refreshSubagentGrants,
    handleSubagentProposalDecision,
  };
}
