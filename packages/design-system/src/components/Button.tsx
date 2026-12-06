import type { LucideIcon } from "lucide-react";
import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";

/** critical: the confirming button of something that can't be undone (ConfirmBar). */
export type ButtonVariant = "primary" | "secondary" | "quiet" | "critical";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  variant?: ButtonVariant;
  ref?: Ref<HTMLButtonElement>;
  icon?: LucideIcon;
  /** Button text. Say what happens: "Try again", "Continue with Gemini". */
  children?: ReactNode;
  /**
   * Can't be used for now (it is being done, the hub is away). Unlike
   * `disabled` the button keeps keyboard focus, so nothing is lost when it
   * can be used again.
   */
  unavailable?: boolean;
  /** Required when there is no visible text. */
  label?: string;
}

export function Button({ variant = "secondary", icon: Icon, children, label, className, unavailable = false, ...rest }: ButtonProps) {
  const iconOnly = children === undefined;
  return (
    <button
      type="button"
      className={["nova-button", className].filter(Boolean).join(" ")}
      data-variant={variant}
      data-icon-only={iconOnly || undefined}
      aria-label={label}
      title={iconOnly ? label : undefined}
      aria-disabled={unavailable || undefined}
      {...rest}
      {...(unavailable ? { onClick: (e) => e.preventDefault() } : {})}
    >
      {Icon ? <Icon size={16} strokeWidth={1.75} aria-hidden="true" /> : null}
      {children}
    </button>
  );
}
