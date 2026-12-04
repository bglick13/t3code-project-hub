import { useEffect, useEffectEvent, useRef } from "react";
import { Keyboard } from "react-native";

/**
 * Blurs the active native input and dismisses the keyboard when a kept-mounted
 * pane transitions from visible to suspended so an off-layer input cannot keep
 * first-responder focus while preserving draft text and scroll state.
 */
export function useDismissKeyboardOnSuspend(options: {
  readonly suspended?: boolean | undefined;
  readonly onBlurInput?: (() => void) | undefined;
}) {
  const isSuspended = options.suspended === true;
  const wasSuspendedRef = useRef(isSuspended);
  const blurAndDismiss = useEffectEvent(() => {
    options.onBlurInput?.();
    Keyboard.dismiss();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses native first-responder focus when an off-layer pane suspends
  useEffect(() => {
    const wasSuspended = wasSuspendedRef.current;
    wasSuspendedRef.current = isSuspended;
    if (isSuspended && !wasSuspended) {
      blurAndDismiss();
    }
  }, [isSuspended]);
}
