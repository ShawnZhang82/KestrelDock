import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, type OnboardingStatusSnapshot } from '../lib/api';

const WIZARD_SKIPPED_KEY = 'kdk_onboarding_wizard_skipped_v1';
const CHECKLIST_DISMISSED_KEY = 'kdk_onboarding_checklist_dismissed_v1';
const CHECKLIST_COLLAPSED_KEY = 'kdk_onboarding_checklist_collapsed_v1';

function readBoolFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeBoolFlag(key: string, val: boolean): void {
  try {
    if (val) localStorage.setItem(key, '1');
    else localStorage.removeItem(key);
  } catch {
    // ignore storage failures
  }
}

export function useOnboarding(authenticated: boolean) {
  const [status, setStatus] = useState<OnboardingStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);
  const [conceptsOpen, setConceptsOpen] = useState(false);
  const [checklistDismissed, setChecklistDismissed] = useState<boolean>(() => readBoolFlag(CHECKLIST_DISMISSED_KEY));
  const [checklistCollapsed, setChecklistCollapsed] = useState<boolean>(() => readBoolFlag(CHECKLIST_COLLAPSED_KEY));
  const autoOpenedRef = useRef(false);

  const refreshOnboarding = useCallback(async (opts?: { scanLocal?: boolean; probe?: boolean }) => {
    setLoading(true);
    try {
      const snap = await api.getOnboardingStatus(opts);
      setStatus(snap);
      if (snap.needsSetup && !autoOpenedRef.current && !readBoolFlag(WIZARD_SKIPPED_KEY)) {
        autoOpenedRef.current = true;
        setWizardOpen(true);
      }
      return snap;
    } catch {
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!authenticated) return;
    void refreshOnboarding({ scanLocal: true, probe: true });
  }, [authenticated, refreshOnboarding]);

  const closeWizard = useCallback((markSkipped = true) => {
    setWizardOpen(false);
    if (markSkipped) writeBoolFlag(WIZARD_SKIPPED_KEY, true);
  }, []);

  const openWizard = useCallback(() => {
    setWizardOpen(true);
    void refreshOnboarding({ scanLocal: true, probe: true });
  }, [refreshOnboarding]);

  const dismissChecklist = useCallback(() => {
    setChecklistDismissed(true);
    writeBoolFlag(CHECKLIST_DISMISSED_KEY, true);
  }, []);

  const toggleChecklistCollapsed = useCallback(() => {
    setChecklistCollapsed((prev) => {
      const next = !prev;
      writeBoolFlag(CHECKLIST_COLLAPSED_KEY, next);
      return next;
    });
  }, []);

  return {
    onboarding: status,
    onboardingLoading: loading,
    refreshOnboarding,
    wizardOpen,
    openWizard,
    closeWizard,
    tourOpen,
    setTourOpen,
    conceptsOpen,
    setConceptsOpen,
    checklistDismissed,
    dismissChecklist,
    checklistCollapsed,
    toggleChecklistCollapsed,
  };
}
