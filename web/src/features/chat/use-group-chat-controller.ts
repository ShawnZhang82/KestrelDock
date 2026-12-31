import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api } from '../../lib/api';
import {
  groupTurnIsRunning,
  shouldSyncSettledGroupTurn,
  type GroupConfigView,
  type GroupMemberView,
  type GroupResponsePolicyValue,
} from './group-chat-model';

export interface UseGroupChatControllerOptions {
  enabled: boolean;
  threadId: string | null;
  teamId?: string;
  fallbackMembers: GroupMemberView[];
  fallbackPolicy?: GroupResponsePolicyValue;
  onLoadMessages: (threadId: string) => Promise<void> | void;
  onTurnSettled: () => Promise<void> | void;
  onTeamUpdated?: () => Promise<void> | void;
}

export function useGroupChatController(opts: UseGroupChatControllerOptions) {
  const { enabled, threadId, teamId, fallbackMembers, fallbackPolicy = 'smart_host' } = opts;
  const [serverGroup, setServerGroup] = useState<GroupConfigView | null>(null);
  const [draftGroup, setDraftGroup] = useState<{ members: GroupMemberView[]; policy: GroupResponsePolicyValue; discussionRounds?: number } | null>(null);

  const loadMessagesRef = useRef(opts.onLoadMessages);
  loadMessagesRef.current = opts.onLoadMessages;
  const onSettledRef = useRef(opts.onTurnSettled);
  onSettledRef.current = opts.onTurnSettled;
  const onTeamUpdatedRef = useRef(opts.onTeamUpdated);
  onTeamUpdatedRef.current = opts.onTeamUpdated;

  useEffect(() => {
    let alive = true;
    setDraftGroup(null);
    if (!enabled || !threadId) {
      setServerGroup(null);
      return () => { alive = false; };
    }
    api.getGroupConfig(threadId)
      .then((res) => { if (alive && res.group) setServerGroup(res.group); })
      .catch(() => { if (alive) setServerGroup(null); });
    return () => { alive = false; };
  }, [enabled, threadId]);

  const group: GroupConfigView = useMemo(() => {
    if (threadId && serverGroup) return serverGroup;
    if (threadId && !serverGroup) {
      return { members: fallbackMembers, policy: fallbackPolicy, activeTurn: null, latestTurn: null };
    }
    return {
      members: draftGroup?.members ?? fallbackMembers,
      policy: draftGroup?.policy ?? fallbackPolicy,
      activeTurn: null,
      latestTurn: null,
    };
  }, [threadId, serverGroup, fallbackMembers, fallbackPolicy, draftGroup]);

  const isRunning = groupTurnIsRunning(group);
  const activeTurnId = group.activeTurn?.turnId ?? null;

  useEffect(() => {
    if (!enabled || !threadId || !isRunning || !activeTurnId) return;
    let stopped = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const res = await api.getGroupConfig(threadId);
        if (stopped || !res.group) return;
        setServerGroup(res.group);
        await loadMessagesRef.current(threadId);
        if (groupTurnIsRunning(res.group) && !stopped) {
          timer = window.setTimeout(() => void tick(), 1800);
        } else if (!stopped) {
          await onSettledRef.current();
        }
      } catch {
        if (!stopped) timer = window.setTimeout(() => void tick(), 3500);
      }
    };
    timer = window.setTimeout(() => void tick(), 1200);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [enabled, threadId, isRunning, activeTurnId]);

  const refreshGroup = useCallback(async (overrideThreadId?: string) => {
    const target = overrideThreadId ?? threadId;
    if (!target) return;
    const res = await api.getGroupConfig(target);
    if (res.group) setServerGroup(res.group);
  }, [threadId]);

  const settledSig = isRunning || !group.latestTurn ? '' : `${group.latestTurn.turnId}:${group.latestTurn.status}:${group.latestTurn.stage ?? ''}`;
  const lastSyncedTurnKeyRef = useRef<string | null>(null);
  const syncedThreadRef = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || !threadId || !settledSig) return;
    if (syncedThreadRef.current !== threadId) {
      syncedThreadRef.current = threadId;
      lastSyncedTurnKeyRef.current = null;
    }
    const nextKey = shouldSyncSettledGroupTurn(group, lastSyncedTurnKeyRef.current);
    if (!nextKey) return;
    lastSyncedTurnKeyRef.current = nextKey;
    void Promise.resolve(loadMessagesRef.current(threadId)).then(() => onSettledRef.current());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, threadId, settledSig]);

  const applyConfig = useCallback(
    async (
      members: GroupMemberView[],
      policy: GroupResponsePolicyValue,
      options?: {
        syncToTeam?: boolean;
        discussionRounds?: number;
        budget?: { maxWallClockMs?: number; maxTotalTokens?: number; earlyStopOnConvergence?: boolean } | null;
      },
    ) => {
      const syncToTeam = options?.syncToTeam === true;
      if (threadId) {
        const res = await api.saveGroupConfig(threadId, {
          policy,
          ...(options?.discussionRounds !== undefined ? { discussion_rounds: options.discussionRounds } : {}),
          ...(options?.budget !== undefined ? { budget: options.budget } : {}),
          ...(syncToTeam ? { sync_to_team: true } : {}),
          members: members.map((m) => ({
            memberKey: m.memberKey,
            agentId: m.agentId,
            roleId: m.roleId,
            label: m.label,
            responsibility: m.responsibility,
            workerRef: m.workerRef,
            nodeId: m.nodeId ?? null,
            remoteAgentId: m.remoteAgentId ?? null,
            isCoordinator: m.isCoordinator,
          })),
        });
        if (res.group) setServerGroup(res.group);
        if (syncToTeam) await onTeamUpdatedRef.current?.();
      } else {
        if (syncToTeam && teamId) {
          const coord = members.find((m) => m.isCoordinator) ?? members[0];
          await api.updateTeam(teamId, {
            default_group_policy: policy,
            members: members.map((m) => ({
              memberId: m.memberKey,
              agentId: m.agentId,
              roleId: m.roleId,
              label: m.label,
              responsibility: m.responsibility,
              workerRef: m.workerRef,
            })),
            lead_agent_id: coord?.agentId ?? null,
            lead_role_id: coord?.agentId ? null : (coord?.roleId ?? null),
          });
          setDraftGroup(null);
          await onTeamUpdatedRef.current?.();
        } else {
          setDraftGroup({ members, policy, ...(options?.discussionRounds !== undefined ? { discussionRounds: options.discussionRounds } : {}) });
        }
      }
    },
    [threadId, teamId],
  );

  const cancelActiveTurn = useCallback(async () => {
    const tid = activeTurnId;
    if (!tid) return;
    await api.cancelGroupTurn(tid);
    await refreshGroup(tid ? threadId ?? undefined : undefined);
  }, [activeTurnId, refreshGroup]);

  return { group, isRunning, refreshGroup, applyConfig, cancelActiveTurn, customDraft: draftGroup !== null };
}
