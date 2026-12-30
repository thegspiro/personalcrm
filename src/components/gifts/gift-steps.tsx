"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import type { GiftItem } from "@/components/contacts/sections/gifts";
import { plainDateKey } from "@/lib/dates";
import { giftGroupOf, shoppingLink, type GiftStatusValue } from "@/lib/gifts";
import { setGiftStatus } from "@/server/actions/details";

const STEP_SIZE = "h-11 px-3.5 text-sm lg:h-8 lg:px-3 lg:text-xs";

/**
 * What to do next about one gift: open the shop, or say it is bought or given.
 *
 * Shared by /gifts and the person page. Both steps save on the tap, so both
 * can be taken back from the toast, which outlasts the row moving to another
 * group.
 */
export function GiftSteps({ gift }: { gift: GiftItem }) {
  const router = useRouter();
  const [saving, setSaving] = React.useState(false);

  const group = giftGroupOf(gift);
  const link = shoppingLink(gift.url);
  const canBuy = group === "to-buy";
  const canGive = group === "to-buy" || group === "ready";
  if (!link && !canGive) return null;

  async function write(status: GiftStatusValue, occurredOn?: string | null): Promise<boolean> {
    try {
      const result = await setGiftStatus(gift.id, status, occurredOn);
      if (!result.ok) {
        toast.error(result.error ?? "Could not save.");
        return false;
      }
      router.refresh();
      return true;
    } catch {
      toast.error("Could not reach the server. Nothing changed.");
      return false;
    }
  }

  async function mark(status: "PURCHASED" | "GIVEN") {
    if (saving) return;
    setSaving(true);
    const before = {
      status: gift.status,
      occurredOn: gift.occurredOn ? plainDateKey(gift.occurredOn) : null,
    };
    if (await write(status)) {
      // The gift is not named: a toast stays up when the privacy lock closes,
      // and a gift can give away who it is for.
      toast.success(status === "GIVEN" ? "Marked given" : "Marked bought", {
        duration: 10_000,
        action: { label: "Undo", onClick: () => void write(before.status, before.occurredOn) },
      });
    }
    setSaving(false);
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      {canBuy ? (
        <Button
          type="button"
          variant="outline"
          className={STEP_SIZE}
          disabled={saving}
          aria-label={`Bought: ${gift.name}`}
          onClick={() => void mark("PURCHASED")}
        >
          Bought
        </Button>
      ) : null}
      {canGive ? (
        <Button
          type="button"
          variant="outline"
          className={STEP_SIZE}
          disabled={saving}
          aria-label={`Given: ${gift.name}`}
          onClick={() => void mark("GIVEN")}
        >
          Given
        </Button>
      ) : null}
      {link ? (
        <a
          href={link.href}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex h-11 min-w-0 max-w-full items-center gap-1.5 rounded-lg px-2 text-sm font-medium text-accent-11 underline-offset-4 hover:underline lg:h-8 lg:text-xs"
        >
          <span className="truncate">{link.host}</span>
          <ExternalLink className="size-3.5 shrink-0" aria-hidden />
          <span className="sr-only">(opens in a new tab)</span>
        </a>
      ) : null}
    </div>
  );
}
