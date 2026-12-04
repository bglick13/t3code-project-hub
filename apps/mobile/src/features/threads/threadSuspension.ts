import { useCallback, useEffectEvent, useLayoutEffect, useRef } from "react";
import { Keyboard } from "react-native";

/**
 * Blurs the active native input when a kept-mounted pane suspends and returns a
 * live visibility check so async callbacks do not refocus a hidden composer.
 */
export function useDismissKeyboardOnSuspend(options: {
  readonly suspended?: boolean | undefined;
  readonly onBlurInput?: (() => void) | undefined;
}): () => boolean {
  const isSuspended = options.suspended === true;
  const suspendedRef = useRef(isSuspended);
  const blurAndDismiss = useEffectEvent(() => {
    options.onBlurInput?.();
    Keyboard.dismiss();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks pane suspension and dismisses native first-responder focus when an off-layer pane suspends
  useLayoutEffect(() => {
    const wasSuspended = suspendedRef.current;
    suspendedRef.current = isSuspended;
    if (isSuspended && !wasSuspended) {
      blurAndDismiss();
    }
  }, [isSuspended]);

  return useCallback(() => !suspendedRef.current, []);
}
