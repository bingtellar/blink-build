import { useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useStore } from '../store/useStore';

export const useIdleTimeout = (timeoutMinutes: number = 45) => {
  const navigate = useNavigate();
  const disconnect = useStore((state) => state.disconnect);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const enforceLogout = useCallback(async () => {
    console.warn(`[Security] Session idle for ${timeoutMinutes} minutes. Enforcing secure logout.`);

    try {
      await disconnect();
    } catch {
      localStorage.removeItem("bingtellar_auth_token");
      localStorage.removeItem("token");
      localStorage.removeItem("jwt");
      localStorage.removeItem("bingtellar_user");
    }

    navigate('/login', { replace: true });
  }, [navigate, disconnect, timeoutMinutes]);

  const resetTimer = useCallback(() => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = setTimeout(enforceLogout, timeoutMinutes * 60 * 1000);
  }, [enforceLogout, timeoutMinutes]);

  useEffect(() => {
    const activityEvents = ['mousemove', 'keydown', 'scroll', 'click', 'touchstart'];

    activityEvents.forEach(event => window.addEventListener(event, resetTimer));
    resetTimer();

    return () => {
      activityEvents.forEach(event => window.removeEventListener(event, resetTimer));
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    };
  }, [resetTimer]);
};