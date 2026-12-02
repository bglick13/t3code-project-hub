// B3 Project Hub (fork) copy for the macOS About panel. The brand overlay leaves
// `**/forkNotice.*` alone, so it keeps naming the upstream project and company.
import { FORK_UPSTREAM_COMPANY, FORK_UPSTREAM_NAME } from "@t3tools/shared/forkNotice";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";

export const forkNoticeCredits = () =>
  m(
    msg`An unofficial fork based on the ${{ upstream: FORK_UPSTREAM_NAME }} source code. Not affiliated with ${{ company: FORK_UPSTREAM_COMPANY }}.`,
  );
