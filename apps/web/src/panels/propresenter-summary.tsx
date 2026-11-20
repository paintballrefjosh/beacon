import type { SummaryPart } from '../lib/propresenter.js';

/** A rule's sentence with the names and numbers it is about in bold. */
export function RuleSummary({ parts }: { parts: readonly SummaryPart[] }) {
  return (
    <>
      {parts.map((part, index) =>
        part.strong ? (
          <strong key={index}>{part.text}</strong>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}
