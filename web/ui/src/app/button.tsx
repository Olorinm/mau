import { Slot } from "@radix-ui/react-slot";
import clsx from "clsx";
import type { ButtonHTMLAttributes } from "react";

type ButtonVariant = "secondary" | "ghost" | "icon" | "primary";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  size?: "sm" | "md" | "lg";
  tone?: "default" | "danger";
  asChild?: boolean;
  variant?: ButtonVariant;
}

export function Button({ asChild = false, className, variant = "secondary", size = "md", tone = "default", type, ...props }: ButtonProps) {
  const Comp = asChild ? Slot : "button";
  return (
    <Comp
      className={clsx(`${variant}-button`, className)}
      data-size={size}
      data-tone={tone}
      {...props}
      type={asChild ? undefined : (type ?? "button")}
    />
  );
}
