import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export const FOCUS_VISIBLE_RING_CLASS =
  "focus-visible:outline-none focus-visible:ring-ring/50 focus-visible:ring-[3px]";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
