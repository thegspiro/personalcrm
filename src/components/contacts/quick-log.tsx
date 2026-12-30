"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { Icon } from "@/components/nav/icon";
import { cn, displayName } from "@/lib/utils";
import type { TermOption } from "@/components/form/term-select";
import { createInteraction, deleteInteraction } from "@/server/actions/interactions";

/** Enough for the everyday kinds on one or two lines; the full form has the rest. */
const TYPES_SHOWN = 5;

interface Draft {
  notes: string;
  typeId: string;
}

const EMPTY: Draft = { notes: "", typeId: "" };

/**
 * Unsaved notes, by person, for as long as this browser tab is open.
 *
 * The list of people sits right beside this box, so one stray click would
 * otherwise throw away whatever was being written. Held in memory only: a
 * draft is as sensitive as the note it becomes, and must not reach the disk.
 */
const drafts = new Map<string, Draft>();

/**
 * Boxes on screen, told when an undo puts a note back. The undo on Today can be
 * pressed after opening the person's own page, where a box has already read the
 * map and found it empty.
 */
const restoredListeners = new Set<(contactId: string, draft: Draft) => void>();

/**
 * Log something that just happened, without opening the form.
 *
 * Always dated now, on purpose. Anything that happened earlier, or that needs a
 * place or another person, goes through "Log interaction", which asks when.
 */
export function QuickLog({
  contactId,
  firstName,
  types,
  nextUp = null,
  replacedWhenLogged = false,
}: {
  contactId: string;
  firstName: string;
  types: TermOption[];
  /** The next person who is due, so finishing one leads to the next. */
  nextUp?: { id: string; firstName: string; lastName: string | null; nickname: string | null } | null;
  /**
   * On Today, logging somebody replaces them with the next person due, and
   * this box goes with them. The confirmation and its undo then have to live
   * somewhere that outlasts it.
   */
  replacedWhenLogged?: boolean;
}) {
  const router = useRouter();
  const [draft, setDraft] = React.useState<Draft>(() => drafts.get(contactId) ?? EMPTY);
  const [logged, setLogged] = React.useState<{ id: string; draft: Draft } | null>(null);
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    const onRestored = (id: string, restored: Draft) => {
      if (id === contactId) setDraft(restored);
    };
    restoredListeners.add(onRestored);
    return () => {
      restoredListeners.delete(onRestored);
    };
  }, [contactId]);

  const empty = draft.notes.trim() === "" && draft.typeId === "";

  function update(next: Draft) {
    if (next.notes === "" && next.typeId === "") drafts.delete(contactId);
    else drafts.set(contactId, next);
    setDraft(next);
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (saving || empty) return;
    setSaving(true);
    try {
      const form = new FormData();
      form.set("contactIds", contactId);
      form.set("typeId", draft.typeId);
      form.set("notes", draft.notes);
      const result = await createInteraction(form);
      if (!result.ok || !result.data) {
        toast.error(result.error ?? "Could not log that.");
        return;
      }
      const entry = { id: result.data.id, draft };
      if (replacedWhenLogged) {
        // No name in it: a toast is drawn outside the pages the privacy lock
        // clears, so a private person's would stay up after locking.
        toast.success("Logged.", {
          duration: 10_000,
          action: { label: "Undo", onClick: () => void undoFromToast(entry) },
        });
      } else {
        setLogged(entry);
      }
      update(EMPTY);
      router.refresh();
    } catch {
      // The connection, not the input: the text stays in the box to try again.
      toast.error("Could not reach the server. Your note is still here.");
    } finally {
      setSaving(false);
    }
  }

  async function undoFromToast(entry: { id: string; draft: Draft }) {
    try {
      const result = await deleteInteraction(entry.id);
      if (!result.ok) {
        toast.error(result.error ?? "Could not undo that.");
        return;
      }
      // Read when this person's box comes back, and handed to one already on
      // screen. A newer draft wins: anything typed since is in the map.
      if (!drafts.has(contactId)) {
        drafts.set(contactId, entry.draft);
        for (const listener of restoredListeners) listener(contactId, entry.draft);
      }
      router.refresh();
    } catch {
      toast.error("Could not reach the server. It is still logged.");
    }
  }

  async function undo() {
    if (saving || !logged) return;
    setSaving(true);
    try {
      const result = await deleteInteraction(logged.id);
      if (!result.ok) {
        toast.error(result.error ?? "Could not undo that.");
        return;
      }
      // Put back only into an empty box, so undoing never eats a newer note.
      if (empty) update(logged.draft);
      setLogged(null);
      router.refresh();
    } catch {
      toast.error("Could not reach the server. It is still logged.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      onSubmit={save}
      aria-label={`Quick log for ${firstName}`}
      className="grid min-w-0 gap-2.5 rounded-xl border border-border bg-card p-3"
    >
      <Textarea
        rows={2}
        aria-label="Quick note"
        placeholder={`Just talked to ${firstName}? Jot it down.`}
        value={draft.notes}
        disabled={saving}
        onChange={(event) => update({ ...draft, notes: event.target.value })}
      />

      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {types.slice(0, TYPES_SHOWN).map((type) => {
          const active = draft.typeId === type.id;
          return (
            <button
              key={type.id}
              type="button"
              aria-pressed={active}
              disabled={saving}
              onClick={() => update({ ...draft, typeId: active ? "" : type.id })}
              className={cn(
                "inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors lg:min-h-9",
                active
                  ? "border-transparent bg-primary text-primary-foreground"
                  : "border-border hover:bg-muted",
              )}
            >
              {type.icon ? <Icon name={type.icon} className="size-3.5" /> : null}
              {type.label}
            </button>
          );
        })}
        <Button type="submit" size="sm" loading={saving} disabled={empty} className="ml-auto min-h-11 lg:min-h-9">
          Log now
        </Button>
      </div>

      {/* Always in the page, so a screen reader hears the change of contents. */}
      <div role="status" className={cn("text-xs text-muted-foreground", !logged && "sr-only")}>
        {logged ? (
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-medium text-[var(--success-11)]">Logged.</span>
            {nextUp ? (
              <Link
                href={`/people/${nextUp.id}`}
                className="inline-flex min-h-11 items-center font-medium text-accent-11 underline underline-offset-4 lg:min-h-6"
              >
                Next up: {displayName(nextUp)}
              </Link>
            ) : null}
            <button
              type="button"
              disabled={saving}
              onClick={() => void undo()}
              className="inline-flex min-h-11 items-center font-medium text-accent-11 underline underline-offset-4 lg:min-h-6"
            >
              Undo
            </button>
          </span>
        ) : null}
      </div>
    </form>
  );
}
