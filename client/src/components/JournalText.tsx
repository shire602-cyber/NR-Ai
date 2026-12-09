import { Fragment } from "react";
import type { JournalTextPart } from "@/lib/journal-memo";

/**
 * Journal memo / line text from `localizeJournalMemoParts`. Only the parts a person typed (party
 * name, free text) carry `translate="no"`; the generated wording stays translatable so a missing
 * Arabic string is caught by the Arabic runtime gate.
 */
export function JournalText({ parts }: { parts: JournalTextPart[] }) {
  return (
    <>
      {parts.map((part, i) =>
        part.user ? (
          <span
            key={i}
            translate="no"
            dir="auto"
            className="inline-block max-w-full truncate align-bottom"
          >
            {part.text}
          </span>
        ) : (
          <Fragment key={i}>{part.text}</Fragment>
        )
      )}
    </>
  );
}
