// The renderer lives in shared/ so the server (GL PDF / Excel) renders the same Arabic text.
export {
  localizeJournalLine,
  localizeJournalLineParts,
  localizeJournalMemo,
  localizeJournalMemoParts,
  type JournalLineSource,
  type JournalMemoSource,
  type JournalTextPart,
} from "@shared/journal-memo-render";
