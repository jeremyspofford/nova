import type { LucideIcon } from "lucide-react";
import type { ButtonHTMLAttributes, ReactNode } from "react";

export type ButtonVariant = "primary" | "secondary" | "quiet";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  variant?: ButtonVariant;
  icon?: LucideIcon;
  /** Button text. Say what happens: "Try again", "Continue with Gemini". */
  children?: ReactNode;
  /** Required when there is no visible text. */
  label?: string;
}

export function Button({ variant = "secondary", icon: Icon, children, label, className, ...rest }: ButtonProps) {
  const iconOnly = children === undefined;
  return (
    <button
      type="button"
      className={["nova-button", className].filter(Boolean).join(" ")}
      data-variant={variant}
      data-icon-only={iconOnly || undefined}
      aria-label={label}
      title={iconOnly ? label : undefined}
      {...rest}
    >
      {Icon ? <Icon size={16} strokeWidth={1.75} aria-hidden="true" /> : null}
      {children}
    </button>
  );
}
