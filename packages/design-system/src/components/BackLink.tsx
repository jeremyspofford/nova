import { ChevronLeft } from "lucide-react";

export interface BackLinkProps {
  /** Where Back goes, as a real link (open in a new tab, copy the address). */
  href: string;
  /** Names the place it goes back to: "Sessions", "Back to the session". */
  label: string;
  /** In-app navigation; the link's default is prevented. */
  onClick: () => void;
}

/** The back link on drill-in pages, for Header's `back`. A chevron and the place it goes back to. */
export function BackLink({ href, label, onClick }: BackLinkProps) {
  return (
    <a
      className="nova-back-link"
      href={href}
      onClick={(e) => {
        e.preventDefault();
        onClick();
      }}
    >
      <ChevronLeft size={20} strokeWidth={1.75} aria-hidden="true" />
      {label}
    </a>
  );
}
