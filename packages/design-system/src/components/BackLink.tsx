import { ChevronLeft } from "lucide-react";

export interface BackLinkProps {
  /** Where Back goes, as a real link (open in a new tab, copy the address). */
  href: string;
  /** Names the place it goes back to: "Sessions", "Back to the session". */
  label: string;
  /**
   * In-app navigation for a plain click; the link's default is prevented.
   * A modified click (ctrl, meta, shift, alt, a middle click) is left to the
   * browser: a new tab or window opens at `href`.
   */
  onClick: () => void;
}

/** The back link on drill-in pages, for Header's `back`. A chevron and the place it goes back to. */
export function BackLink({ href, label, onClick }: BackLinkProps) {
  return (
    <a
      className="nova-back-link"
      href={href}
      onClick={(e) => {
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        onClick();
      }}
    >
      <ChevronLeft size={20} strokeWidth={1.75} aria-hidden="true" />
      {label}
    </a>
  );
}
