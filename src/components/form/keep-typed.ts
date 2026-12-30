/**
 * Keep what was typed when a save is refused.
 *
 * React empties a form once its `action` has finished, and has no notion of an
 * action that finished by saying no: a refused save cleared every box, so the
 * whole form had to be typed again to correct one of them.
 *
 * `submittedForm` has to be called before the action's first `await`, while the
 * submit event that started it is still being handled. It is null for an action
 * started some other way, by a plain button for instance, which has no form to
 * empty.
 */
export function submittedForm(): HTMLFormElement | null {
  const event = window.event;
  return event?.type === "submit" && event.target instanceof HTMLFormElement
    ? event.target
    : null;
}

/** Swallow the one reset React has queued behind the action that just failed. */
export function keepTyped(form: HTMLFormElement | null): void {
  form?.addEventListener(
    "reset",
    (event) => {
      event.preventDefault();
      // The pickers put their own defaults back when they hear a reset.
      event.stopImmediatePropagation();
    },
    { capture: true, once: true },
  );
}

/** Shown when a save never got an answer: no connection, or a server error. */
export const NOT_SAVED = "That could not be saved. Check your connection and try again.";
