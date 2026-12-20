import type { ReactNode } from "react";

/**
 * The graph page is always drawn on a dark canvas, so it scopes the dark theme to itself: the
 * `dark` class switches the theme colours and `dark:` styles for everything inside it. Without
 * it, light mode put dark text on the dark header and panels.
 */
export function GraphPageFrame({ children }: { children: ReactNode }) {
  return (
    <div className="dark -m-6 flex h-svh flex-col overflow-hidden bg-[#171717] text-foreground [color-scheme:dark]">
      {children}
    </div>
  );
}
