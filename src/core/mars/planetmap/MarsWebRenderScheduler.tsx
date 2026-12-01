import { useEffect, useRef } from "react";
import { useThree } from "@react-three/fiber";

type Props = {
  active: boolean;
  priority: boolean;
};

/**
 * V4-E: manually scheduled frames for the mobile web globe.
 * The native bridge and desktop retain their existing frame loops.
 */
export function MarsWebRenderScheduler({
  active,
  priority,
}: Props) {
  const get = useThree((state) => state.get);
  const canvas = useThree((state) => state.gl.domElement);
  const priorityRef = useRef(priority);

  useEffect(() => {
    priorityRef.current = priority;
  }, [priority]);

  useEffect(() => {
    let disposed = false;
    let contextLost = false;
    let frame = 0;
    let lastFrame = 0;
    let interactionUntil = 0;
    let elapsed = get().clock.elapsedTime;

    const resetDwell = () => {
      document.dispatchEvent(
        new Event("bobu:mars-render-suspended")
      );
    };

    const stop = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      lastFrame = 0;
      resetDwell();
    };

    const canRender = () =>
      !disposed &&
      active &&
      !contextLost &&
      document.visibilityState === "visible";

    const tick = (now: number) => {
      frame = 0;

      if (!canRender()) {
        stop();
        return;
      }

      const fast =
        priorityRef.current || now < interactionUntil;

      const interval = fast ? 1000 / 60 : 1000 / 30;

      const gap = lastFrame ? now - lastFrame : 0;

      if (!lastFrame || gap >= interval - 1) {
        if (gap > 250) resetDwell();

        const delta = lastFrame
          ? Math.min(gap / 1000, 0.1)
          : 0;

        elapsed += delta;
        lastFrame = now;

        const state = get();

        if (state.frameloop === "never") {
          state.advance(elapsed, false);
        }
      }

      if (canRender() && !frame) {
        frame = requestAnimationFrame(tick);
      }
    };

    const start = () => {
      if (canRender() && !frame) {
        frame = requestAnimationFrame(tick);
      }
    };

    const wake = () => {
      interactionUntil = performance.now() + 1500;
      start();
    };

    const visibility = () => {
      if (canRender()) {
        start();
      } else {
        stop();
      }
    };

    const onContextLost = () => {
      contextLost = true;
      stop();
    };

    const onContextRestored = () => {
      contextLost = false;
      start();
    };

    const events = [
      "pointerdown",
      "pointermove",
      "pointerup",
      "pointercancel",
      "wheel",
      "touchstart",
      "touchmove",
    ] as const;

    for (const event of events) {
      canvas.addEventListener(event, wake, {
        passive: true,
      });
    }

    canvas.addEventListener(
      "webglcontextlost", onContextLost
    );

    canvas.addEventListener(
      "webglcontextrestored", onContextRestored
    );

    document.addEventListener(
      "visibilitychange", visibility
    );

    if (active) start();
    else resetDwell();

    return () => {
      disposed = true;
      stop();

      for (const event of events) {
        canvas.removeEventListener(event, wake);
      }

      canvas.removeEventListener(
        "webglcontextlost", onContextLost
      );

      canvas.removeEventListener(
        "webglcontextrestored", onContextRestored
      );

      document.removeEventListener(
        "visibilitychange", visibility
      );
    };
  }, [active, canvas, get]);

  return null;
}
