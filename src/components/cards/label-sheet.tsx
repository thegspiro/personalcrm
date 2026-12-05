"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Icon } from "@/components/nav/icon";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { SubmitButton } from "@/components/form/submit-button";
import { LABEL_LINE_HEIGHT, LABEL_PADDING_IN, labelFontSizePt } from "@/lib/cards";
import { markLabelsPrintedAction } from "@/server/actions/cards";
import type { LabelSheet as LabelSheetData, LabelSkipReason } from "@/server/queries/cards";

/** What the "Left out" list says for each reason the query gives. */
const SKIP_TEXT: Record<LabelSkipReason, string> = {
  "no-address": "No mailing address",
  "unreadable-name": "Name can't be read with the current key",
  "no-name": "No name for the envelope",
  "too-many-lines": "Too many lines for this label size",
};

/**
 * A sheet of mailing labels: one `<section>` per label, sized in inches to
 * the label setting, one label to a printed page.
 *
 * On screen the labels stack as cards at their real proportions. In print
 * everything else on the page is removed, so the printer sees nothing but the
 * labels. The `@page` rule is an inline `<style>` (the CSP allows inline
 * style, never inline script), and printing waits for `document.fonts.ready`
 * so no label goes out in a fallback face while the real one is loading.
 *
 * Each label's type is sized by `labelFontSizePt` for its width and height
 * and then wraps, and the section hides overflow, so one long name can never
 * push onto a second page and shift every label after it. A label whose
 * lines cannot fit even at the smallest size never reaches this list: the
 * query leaves it out with a reason, rather than have it print clipped.
 */
export function LabelSheet({ year, sheet }: { year: number; sheet: LabelSheetData }) {
  const { labels, skipped, widthIn, heightIn, font } = sheet;

  return (
    <>
      <style>{printCss(widthIn, heightIn)}</style>

      <div className="grid min-w-0 gap-4 print:hidden">
        {skipped.length > 0 ? (
          <section
            aria-labelledby="labels-skipped-heading"
            className="rounded-lg bg-[color-mix(in_oklab,var(--warning)_20%,transparent)] px-3 py-2.5 text-[var(--warning-11)]"
          >
            <h3 id="labels-skipped-heading" className="text-sm font-medium">
              {skipped.length === 1 ? "Left out: 1 card" : `Left out: ${skipped.length} cards`}
            </h3>
            <ul className="mt-1 grid gap-0.5 text-xs">
              {/* Each card with the reason the query gave; a name it cannot
                  read, or a blank one, is not shown as a name. */}
              {skipped.map((card) => {
                const name = "value" in card.envelopeName ? card.envelopeName.value.trim() : "";
                return (
                  <li key={card.cardId} className="truncate">
                    {name !== "" && card.reason !== "unreadable-name"
                      ? `${name}: ${SKIP_TEXT[card.reason]}`
                      : SKIP_TEXT[card.reason]}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {labels.length === 0 ? (
          <EmptyState
            icon={<Icon name="Printer" />}
            title="No labels to print"
            description={`Every ${year} card with an address has its label printed. To reprint one, use Print label on its card.`}
            action={
              <Button asChild size="sm" variant="outline">
                <Link href={`/cards?year=${year}`}>Back to {year}</Link>
              </Button>
            }
          />
        ) : (
          <div className="grid gap-2">
            <p className="text-xs text-muted-foreground">
              {labels.length === 1 ? "1 label" : `${labels.length} labels`}, {widthIn} × {heightIn} in, one per
              page. Set this paper size in the print dialog.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <PrintButton />
              <MarkPrinted year={year} cardIds={labels.map((label) => label.cardId)} />
            </div>
          </div>
        )}
      </div>

      {labels.length > 0 ? (
        <div className="mt-4 overflow-x-auto pb-2">
          <div className="label-print-sheet flex flex-col items-start gap-3">
            {labels.map((label) => {
              const [name = "", ...address] = label.lines;
              const { namePt, addressPt } = labelFontSizePt(label.lines, font, widthIn, heightIn);
              return (
                <section
                  key={label.cardId}
                  aria-label={`Label for ${name}`}
                  className={`label-font-${font} shrink-0 rounded-md border border-border bg-white text-black shadow-sm`}
                  style={{
                    width: `${widthIn}in`,
                    height: `${heightIn}in`,
                    padding: `${LABEL_PADDING_IN}in`,
                    overflow: "hidden",
                    breakAfter: "page",
                    breakInside: "avoid",
                    lineHeight: LABEL_LINE_HEIGHT,
                    overflowWrap: "anywhere",
                  }}
                >
                  <p className="label-name m-0" style={{ fontSize: `${namePt}pt` }}>
                    {name}
                  </p>
                  {address.map((line, index) => (
                    <p key={index} className="label-address m-0" style={{ fontSize: `${addressPt}pt` }}>
                      {line}
                    </p>
                  ))}
                </section>
              );
            })}
          </div>
        </div>
      ) : null}
    </>
  );
}

/**
 * The page size, and print rules that keep only the sheet: every element that
 * neither is, holds nor sits inside the sheet is removed, and the ones that
 * hold it lose their padding, borders and fixed widths so the first label
 * starts at the page's corner.
 */
function printCss(widthIn: number, heightIn: number): string {
  return `
@page { size: ${widthIn}in ${heightIn}in; margin: 0; }
@media print {
  html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
  body *:not(:has(.label-print-sheet)):not(.label-print-sheet):not(.label-print-sheet *) { display: none !important; }
  body *:has(.label-print-sheet) {
    display: block !important; position: static !important; margin: 0 !important; padding: 0 !important;
    border: 0 !important; width: auto !important; max-width: none !important; min-height: 0 !important;
    overflow: visible !important; box-shadow: none !important; background: none !important;
  }
  .label-print-sheet { display: block !important; gap: 0 !important; }
  .label-print-sheet > section { margin: 0 !important; border: 0 !important; border-radius: 0 !important; box-shadow: none !important; }
  .label-print-sheet > section:last-child { break-after: auto !important; }
}`;
}

/** Waits for every label face to load, then opens the print dialog. */
function PrintButton() {
  const [waiting, setWaiting] = React.useState(false);

  async function print() {
    setWaiting(true);
    try {
      await document.fonts.ready;
      window.print();
    } finally {
      setWaiting(false);
    }
  }

  return (
    <Button type="button" onClick={() => void print()} loading={waiting}>
      <Icon name="Printer" />
      Print labels
    </Button>
  );
}

/**
 * Confirms these labels came out. A button rather than automatic, because the
 * page cannot know whether the printer actually printed.
 */
function MarkPrinted({ year, cardIds }: { year: number; cardIds: string[] }) {
  const router = useRouter();

  async function mark(form: FormData) {
    const result = await markLabelsPrintedAction(form);
    if (!result.ok) {
      const detail = Object.values(result.fieldErrors ?? {});
      toast.error(detail.length > 0 ? detail.join(" ") : (result.error ?? "Something went wrong."));
      return;
    }
    const marked = result.data?.marked ?? 0;
    toast.success(marked === 1 ? "Marked 1 label as printed" : `Marked ${marked} labels as printed`);
    router.push(`/cards?year=${year}`);
  }

  return (
    <form action={mark}>
      {cardIds.map((id) => (
        <input key={id} type="hidden" name="cardIds" value={id} />
      ))}
      <SubmitButton variant="outline">Mark these as printed</SubmitButton>
    </form>
  );
}
