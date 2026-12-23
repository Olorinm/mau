import type { ButtonHTMLAttributes } from "react";

export function Switch({ checked, onCheckedChange, ...props }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> & {
  checked: boolean;
  onCheckedChange(checked: boolean): void;
}) {
  return <button {...props} className="agent-switch" type="button" role="switch" aria-checked={checked}
    onClick={() => onCheckedChange(!checked)} />;
}
