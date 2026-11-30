import { GitHubProvider } from "electron-updater/out/providers/GitHubProvider.js";

type GitHubProviderArgs = ConstructorParameters<typeof GitHubProvider>;
type Executor = GitHubProviderArgs[2]["executor"];

/** The code a check fails with when the feed has nothing published for this build. */
export const UPDATE_FEED_EMPTY_CODE = "ERR_T3_UPDATE_FEED_EMPTY";

interface FeedRequest {
  readonly path: string;
  readonly body?: string | null;
  readonly failure?: unknown;
}

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

const pathOf = (request: FeedRequest) => request.path.split("?")[0] ?? "";

const isEmptyAtomFeed = (body: string | null | undefined) =>
  typeof body === "string" && /<feed[\s>]/.test(body) && !/<entry[\s>]/.test(body);

export function isUpdateFeedEmpty(cause: unknown): boolean {
  return field(cause, "code") === UPDATE_FEED_EMPTY_CODE;
}

// Not found answers (a private repo, no release, no Stable yet, no feed file) mean nothing is
// published. Any other failure reports itself: electron-updater retries a prerelease's missing
// feed file as latest-mac.yml, and that retry's 404 would hide a dropped connection.
function classifyFeedFailure(error: unknown, requests: ReadonlyArray<FeedRequest>): unknown {
  const failed = requests.filter((request) => request.failure !== undefined);
  const transport = failed.find((request) => field(request.failure, "statusCode") !== 404);
  if (transport !== undefined) return transport.failure;

  const code = field(error, "code");
  const nothingPublished =
    field(error, "statusCode") === 404 ||
    code === "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" ||
    code === "ERR_UPDATER_NO_PUBLISHED_VERSIONS" ||
    (code === "ERR_XML_MISSED_ELEMENT" &&
      isEmptyAtomFeed(requests.find((request) => pathOf(request).endsWith(".atom"))?.body)) ||
    (code === "ERR_UPDATER_INVALID_RELEASE_FEED" &&
      failed.some((request) => pathOf(request).endsWith("/releases/latest")));
  if (!nothingPublished) return error;
  return Object.assign(
    new Error("The update feed has nothing published for this build.", { cause: error }),
    { code: UPDATE_FEED_EMPTY_CODE },
  );
}

/** electron-updater's GitHub provider, with its failures reported by `classifyFeedFailure`. */
export class ReleaseFeedProvider extends GitHubProvider {
  readonly #log: { requests: Array<FeedRequest> };

  constructor(...[options, updater, runtimeOptions]: GitHubProviderArgs) {
    const log = { requests: [] as Array<FeedRequest> };
    const executor = runtimeOptions.executor;
    const recording: Executor = Object.create(executor);
    recording.request = (requestOptions, cancellationToken, data) =>
      executor.request(requestOptions, cancellationToken, data).then(
        (body) => {
          log.requests.push({ path: requestOptions.path ?? "", body });
          return body;
        },
        (failure: unknown) => {
          log.requests.push({ path: requestOptions.path ?? "", failure });
          throw failure;
        },
      );
    super(options, updater, { ...runtimeOptions, executor: recording });
    this.#log = log;
  }

  override async getLatestVersion() {
    this.#log.requests = [];
    try {
      return await super.getLatestVersion();
    } catch (error) {
      throw classifyFeedFailure(error, this.#log.requests);
    }
  }
}
