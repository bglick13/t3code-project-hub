import { T } from "gt-react";
import { MOBILE_APP_URL } from "~/branding";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/**
 * Setup steps for another computer: install `t3`, then run `command`. Platform guidance covers
 * the currently published release targets because the browser is often not the target computer.
 */
export function InstallT3Commands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">
        <T>Linux (x64, arm64)</T>
      </p>
      <CommandBlock command="curl -fsSL https://raw.githubusercontent.com/bglick13/t3code-project-hub/main/scripts/install.sh | T3CODE_CHANNEL=nightly sh" />
      <p className="text-xs text-muted-foreground">
        <T>
          macOS (Apple Silicon): install the B3 Project Hub desktop app from{" "}
          <a
            className="underline underline-offset-2 hover:text-foreground"
            href={MOBILE_APP_URL}
            target="_blank"
            rel="noreferrer noopener"
          >
            b3hub.dev/start
          </a>
          , then use <strong>Settings → About → t3 command</strong> to install{" "}
          <code className="font-mono">t3</code> or add it to PATH. A Windows CLI installer is not
          published yet.
        </T>
      </p>
      <p className="text-xs text-muted-foreground">
        <T>Then</T>
      </p>
      <CommandBlock command={command} />
      <p className="text-xs text-muted-foreground">
        <T>
          Skip the install if you already have <code className="font-mono">t3</code>. If{" "}
          <code className="font-mono">t3</code> is not found after installing, add the folder the
          installer names to your PATH.
        </T>
      </p>
    </div>
  );
}
