"use client";

import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import { SubmitButton } from "@/components/form/submit-button";
import { useAction } from "@/components/form/use-action";
import {
  CARD_NAME_MAX,
  CARD_POSTAL_MAX,
  LABEL_FONTS,
  LABEL_MAX_IN,
  LABEL_MIN_IN,
  UNREADABLE,
  type LabelFont,
} from "@/lib/cards";
import { saveCardSettingsAction } from "@/server/actions/cards";
import type { CardSettings } from "@/server/queries/cards";

/**
 * The from line, return address and label setup.
 *
 * The page imports `label-fonts.css`, so each font choice shows a sample label
 * in the faces it will actually print in. A from line or return address that
 * cannot be read is shown as such and its inputs are left out entirely: the
 * action changes only the fields whose keys arrive, so the stored value
 * survives a save of the label size.
 */

const LABEL_FONT_TITLES: Record<LabelFont, { title: string; detail: string }> = {
  script: { title: "Script", detail: "A handwritten name over a serif address" },
  garamond: { title: "Garamond", detail: "A classic book face throughout" },
  playfair: { title: "Playfair", detail: "A high-contrast display face" },
  plain: { title: "Plain", detail: "This device's own sans-serif" },
};

const RETURN_FIELDS = [
  { key: "returnLine1", part: "line1", label: "Address" },
  { key: "returnLine2", part: "line2", label: "Line 2 (optional)" },
  { key: "returnCity", part: "city", label: "City" },
  { key: "returnRegion", part: "region", label: "State" },
  { key: "returnPostalCode", part: "postalCode", label: "Postal code" },
  { key: "returnCountry", part: "country", label: "Country" },
] as const;

export function CardSettingsForm({ settings }: { settings: CardSettings }) {
  const run = useAction();
  const fromLine =
    settings.fromLine === null ? "" : "value" in settings.fromLine ? settings.fromLine.value : null;
  const address = settings.returnAddress;

  return (
    // Keyed by what is stored, so the inputs re-mount on the saved values.
    <form
      key={JSON.stringify(settings)}
      action={(form) => void run(() => saveCardSettingsAction(form), "Saved")}
      className="grid gap-4"
    >
      <section aria-labelledby="card-settings-from" className="grid gap-3 rounded-xl border border-border bg-card p-4">
        <h3 id="card-settings-from" className="text-sm font-semibold">
          From
        </h3>
        {fromLine !== null ? (
          <Field label="From line" htmlFor="card-from-line" hint="How the cards are signed.">
            <Input
              id="card-from-line"
              name="cardFromLine"
              maxLength={CARD_NAME_MAX}
              defaultValue={fromLine}
              placeholder="Love from the Whitfields"
            />
          </Field>
        ) : (
          <div className="grid gap-1.5">
            <p className="text-xs font-medium text-muted-foreground">From line</p>
            <p className="text-sm italic text-muted-foreground">{UNREADABLE}</p>
          </div>
        )}
      </section>

      <section aria-labelledby="card-settings-return" className="grid gap-3 rounded-xl border border-border bg-card p-4">
        <div>
          <h3 id="card-settings-return" className="text-sm font-semibold">
            Return address
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            Stored for your records. A label leaves off the country when it matches this one.
          </p>
        </div>
        {address !== null && !("value" in address) ? (
          <p className="text-sm italic text-muted-foreground">{UNREADABLE}</p>
        ) : (
          <div className="grid min-w-0 gap-2.5 sm:grid-cols-2">
            {RETURN_FIELDS.map((field) => (
              <Field
                key={field.key}
                label={field.label}
                htmlFor={`card-${field.key}`}
                className={field.part === "line1" || field.part === "line2" ? "sm:col-span-2" : undefined}
              >
                <Input
                  id={`card-${field.key}`}
                  name={field.key}
                  maxLength={field.part === "postalCode" ? CARD_POSTAL_MAX : CARD_NAME_MAX}
                  defaultValue={address ? address.value[field.part] : ""}
                />
              </Field>
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="card-settings-label" className="grid gap-3 rounded-xl border border-border bg-card p-4">
        <div>
          <h3 id="card-settings-label" className="text-sm font-semibold">
            Labels
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            One label per page. Set the same paper size in the print dialog the first time you print.
          </p>
        </div>
        <div className="grid grid-cols-2 gap-2.5">
          <Field label="Width (inches)" htmlFor="card-label-width">
            <Input
              id="card-label-width"
              name="cardLabelWidthIn"
              type="number"
              inputMode="decimal"
              required
              min={LABEL_MIN_IN}
              max={LABEL_MAX_IN}
              step="0.01"
              defaultValue={settings.widthIn}
            />
          </Field>
          <Field label="Height (inches)" htmlFor="card-label-height">
            <Input
              id="card-label-height"
              name="cardLabelHeightIn"
              type="number"
              inputMode="decimal"
              required
              min={LABEL_MIN_IN}
              max={LABEL_MAX_IN}
              step="0.01"
              defaultValue={settings.heightIn}
            />
          </Field>
        </div>
        <fieldset className="grid min-w-0 gap-2">
          <legend className="mb-1.5 text-xs font-medium text-muted-foreground">Label font</legend>
          <div className="grid min-w-0 gap-2 sm:grid-cols-2">
            {LABEL_FONTS.map((font) => (
              <label
                key={font}
                className="grid min-w-0 cursor-pointer gap-2 rounded-lg border border-border p-3 has-[:checked]:border-accent-8 has-[:checked]:bg-accent-3/40"
              >
                <span className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="cardLabelFont"
                    value={font}
                    defaultChecked={settings.font === font}
                    aria-describedby={`card-font-${font}-detail`}
                  />
                  <span className="text-sm font-medium">{LABEL_FONT_TITLES[font].title}</span>
                </span>
                {/* Read as the radio's description rather than part of its name. */}
                <span aria-hidden id={`card-font-${font}-detail`} className="text-xs text-muted-foreground">
                  {LABEL_FONT_TITLES[font].detail}
                </span>
                {/* A sample, not content: hidden from the radio's name. */}
                <span
                  aria-hidden
                  className={`label-font-${font} block min-w-0 overflow-hidden rounded-md border border-border bg-white px-3 py-2 text-black`}
                >
                  <span className="label-name block truncate" style={{ fontSize: "13pt" }}>
                    Sam Whitfield and Alex Chen
                  </span>
                  <span className="label-address block" style={{ fontSize: "11pt" }}>
                    12 Oak Street
                  </span>
                  <span className="label-address block" style={{ fontSize: "11pt" }}>
                    Falls Church, VA 22046
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      </section>

      <div>
        <SubmitButton>Save settings</SubmitButton>
      </div>
    </form>
  );
}
