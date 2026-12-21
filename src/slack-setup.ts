import { logger } from "./logger.ts";

const log = logger.child({ component: "slack-setup" });

/**
 * The Slack app HuddleFM makes for itself. Socket Mode delivers its
 * interactions; messages and huddle events reach the bot through its browser
 * session instead, so the app has no events, commands or bot user, only the
 * user scopes behind the Web API calls in slack-app.ts.
 */
export const slackAppManifest = {
  display_information: { name: "HuddleFM" },
  oauth_config: {
    scopes: {
      user: [
        "chat:write",
        "canvases:write",
        "users:read",
        "im:write",
        "channels:read",
        "groups:read",
        "im:read",
        "mpim:read",
      ],
    },
  },
  settings: {
    interactivity: { is_enabled: true },
    socket_mode_enabled: true,
  },
};

/** A short fingerprint of a manifest, to notice when it changes. */
export function manifestVersion(manifest: object = slackAppManifest) {
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(manifest))
    .digest("hex")
    .slice(0, 16);
}

/** What HuddleFM keeps about the app it made, in the store. */
export type SavedSlackApp = {
  appId: string;
  // The account and workspace the app was made by and for.
  teamId: string;
  userId: string;
  // The manifest version the app was last given.
  manifest: string;
  // The manifest version the tokens were granted for.
  installedManifest?: string;
  userToken?: string;
  appToken?: string;
  // The manifest version an admin approval was last asked for, so a restart
  // waits on that request rather than asking again.
  approvalRequested?: string;
  iconSet?: boolean;
};

/** A saved app, or undefined when the value is not a whole one. */
export function parseSavedSlackApp(value: unknown): SavedSlackApp | undefined {
  if (!value || typeof value !== "object") return undefined;
  const saved = value as Record<string, unknown>;
  const text = (key: string) =>
    typeof saved[key] === "string" && saved[key] ? saved[key] : undefined;
  const appId = text("appId");
  const teamId = text("teamId");
  const userId = text("userId");
  const manifest = text("manifest");
  if (!appId || !teamId || !userId || !manifest) return undefined;
  return {
    appId,
    teamId,
    userId,
    manifest,
    installedManifest: text("installedManifest"),
    userToken: text("userToken"),
    appToken: text("appToken"),
    approvalRequested: text("approvalRequested"),
    iconSet: saved.iconSet === true,
  };
}

export type SlackResponse = Record<string, unknown> & {
  ok?: boolean;
  error?: string;
};

/**
 * Calls a Slack API method as the bot's browser session, or with `token`
 * in its place.
 */
export type SlackCall = (
  method: string,
  fields?: Record<string, string | Blob>,
  token?: string,
) => Promise<SlackResponse>;

export function sessionCall(
  session: { workspaceUrl: string; xoxc: string; xoxd: string },
  fetchImpl: typeof fetch = fetch,
): SlackCall {
  return async (method, fields = {}, token) => {
    const form = new FormData();
    form.set("token", token ?? session.xoxc);
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    const response = await fetchImpl(
      new URL(`/api/${method}`, session.workspaceUrl),
      {
        method: "POST",
        headers: token ? undefined : { cookie: `d=${session.xoxd}` },
        body: form,
      },
    );
    const body = await response.text();
    try {
      return JSON.parse(body) as SlackResponse;
    } catch {
      throw new Error(`${method} answered HTTP ${response.status}`);
    }
  };
}

export class SlackAppSetupError extends Error {}

export type SlackAppStore = {
  slackApp(): unknown;
  setSlackApp(app: SavedSlackApp | undefined): void;
};

export type SlackAppSetupOptions = {
  call: SlackCall;
  store: SlackAppStore;
  icon: () => Promise<Blob>;
  manifest?: object;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
  // How often, and for how long, to check on an admin approval request.
  pollMs?: number;
  approvalWaitMs?: number;
};

// Errors after which a saved app or token is no use any more.
const appGone = new Set(["app_not_found", "invalid_app_id", "app_deleted"]);
const tokenDead = new Set([
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
]);

const appUrl = (appId: string) => `https://api.slack.com/apps/${appId}`;

/**
 * The tokens of HuddleFM's own Slack app: made from the manifest and
 * installed for the bot on first start, then kept in step with the manifest.
 * An install that needs an admin's approval asks for it once and waits a few
 * minutes for it; if it doesn't come, this throws, and the next start waits
 * on the same request again.
 */
export async function setUpSlackApp(options: SlackAppSetupOptions) {
  const {
    call,
    store,
    manifest = slackAppManifest,
    sleep = Bun.sleep,
    now = Date.now,
    pollMs = 5_000,
    approvalWaitMs = 5 * 60_000,
  } = options;
  const version = manifestVersion(manifest);
  const manifestJson = JSON.stringify(manifest);

  const auth = await call("auth.test");
  if (!auth.ok || typeof auth.user_id !== "string")
    throw new Error(`auth.test failed: ${auth.error ?? "unknown_error"}`);
  const userId = auth.user_id;
  const teamId = String(auth.team_id ?? "");

  const save = (app: SavedSlackApp | undefined) => {
    store.setSlackApp(app);
    return app;
  };

  let app = parseSavedSlackApp(store.slackApp());
  if (app && (app.userId !== userId || app.teamId !== teamId)) {
    log.warn(
      { event: "slack_app_account_changed", appId: app.appId },
      `The saved Slack app ${app.appId} belongs to another account; setting up a new one`,
    );
    app = save(undefined);
  }

  const create = async () => {
    const created = await call("apps.manifest.create", {
      manifest: manifestJson,
    });
    if (!created.ok || typeof created.app_id !== "string")
      throw new Error(
        `apps.manifest.create failed: ${created.error ?? "unknown_error"}`,
      );
    log.info(
      { event: "slack_app_created", appId: created.app_id },
      `Created Slack app ${created.app_id}`,
    );
    return save({
      appId: created.app_id,
      teamId,
      userId,
      manifest: version,
    })!;
  };

  // Brings the app up to the current manifest, or answers undefined when it
  // no longer exists.
  const update = async (saved: SavedSlackApp) => {
    if (saved.manifest === version) return saved;
    const updated = await call("apps.manifest.update", {
      app_id: saved.appId,
      manifest: manifestJson,
    });
    if (!updated.ok && appGone.has(String(updated.error))) return undefined;
    if (!updated.ok)
      throw new Error(
        `apps.manifest.update failed: ${updated.error ?? "unknown_error"}`,
      );
    log.info(
      {
        event: "slack_app_updated",
        appId: saved.appId,
        permissionsUpdated: updated.permissions_updated === true,
      },
      `Updated Slack app ${saved.appId} to the current manifest`,
    );
    // Tokens keep working through a change that adds no permissions.
    return save({
      ...saved,
      manifest: version,
      installedManifest:
        updated.permissions_updated === true
          ? saved.installedManifest
          : saved.installedManifest && version,
    })!;
  };

  const setIcon = async (saved: SavedSlackApp) => {
    try {
      const result = await call("apps.icon.set", {
        app_id: saved.appId,
        file: new File([await options.icon()], "huddlefm.png", {
          type: "image/png",
        }),
      });
      if (!result.ok) throw new Error(result.error ?? "unknown_error");
      return save({ ...saved, iconSet: true })!;
    } catch (error) {
      // The app works without its icon; the next start tries again.
      log.warn(
        { event: "slack_app_icon_failed", appId: saved.appId, err: error },
        "Could not set the Slack app's icon",
      );
      return saved;
    }
  };

  const tokenWorks = async (token: string) => {
    const result = await call("auth.test", {}, token);
    if (result.ok) return result.user_id === userId;
    if (tokenDead.has(String(result.error))) return false;
    throw new Error(`auth.test failed: ${result.error ?? "unknown_error"}`);
  };

  // Where the app's latest approval request stands once it is settled, or
  // "pending" if it is still open when the wait runs out.
  const awaitApproval = async (saved: SavedSlackApp) => {
    log.warn(
      { event: "slack_app_approval_waiting", appId: saved.appId },
      `Waiting for a Slack admin to approve HuddleFM's app ${saved.appId}`,
    );
    const deadline = now() + approvalWaitMs;
    while (now() < deadline) {
      await sleep(pollMs);
      const listed = await call("apps.approvals.requests.list", {
        app_id: saved.appId,
      });
      if (!listed.ok) {
        log.warn(
          {
            event: "slack_app_approval_check_failed",
            appId: saved.appId,
            error: listed.error,
          },
          "Could not check the Slack app's approval request",
        );
        continue;
      }
      const requests = Array.isArray(listed.requests)
        ? (listed.requests as { team_id?: string; status?: string }[])
        : [];
      const status = (
        requests.find((request) => request.team_id === teamId) ?? requests[0]
      )?.status;
      if (status && status !== "pending") return status;
    }
    return "pending";
  };

  if (app) app = await update(app);
  if (!app) app = await create();
  if (!app.iconSet) app = await setIcon(app);

  const previous =
    app.userToken && app.appToken && (await tokenWorks(app.userToken))
      ? { xoxp: app.userToken, xapp: app.appToken }
      : undefined;
  // Tokens granted for an older manifest still do what they did, so they
  // carry on while a change to the app waits for approval.
  if (previous && app.installedManifest === version) return previous;

  let recreated = false;
  for (;;) {
    const installed = await call("apps.developerInstall", {
      app_id: app.appId,
    });
    const tokens = installed.api_access_tokens as
      { user?: string; app_level?: string } | undefined;
    if (installed.ok && tokens?.user && tokens.app_level) {
      save({
        ...app,
        userToken: tokens.user,
        appToken: tokens.app_level,
        installedManifest: version,
        approvalRequested: undefined,
      });
      log.info(
        { event: "slack_app_installed", appId: app.appId },
        `Installed Slack app ${app.appId}`,
      );
      return { xoxp: tokens.user, xapp: tokens.app_level };
    }
    const error = String(installed.error ?? "unknown_error");
    if (appGone.has(error) && !recreated) {
      log.warn(
        { event: "slack_app_missing", appId: app.appId },
        `Slack app ${app.appId} no longer exists; setting up a new one`,
      );
      recreated = true;
      app = await setIcon(await create());
      continue;
    }

    let status = error;
    if (error === "app_approval_request_eligible") {
      if (app.approvalRequested === version) {
        // Asked already, and the request is no longer open.
        status = "app_approval_request_denied";
      } else {
        const team =
          typeof installed.team_id === "string" &&
          installed.team_id.startsWith("T")
            ? installed.team_id
            : undefined;
        const requested = await call("apps.approvals.requests.create", {
          app: app.appId,
          ...(team ? { team_id: team } : {}),
        });
        if (!requested.ok)
          throw new Error(
            `apps.approvals.requests.create failed: ${requested.error ?? "unknown_error"}`,
          );
        app = save({ ...app, approvalRequested: version })!;
        log.info(
          { event: "slack_app_approval_requested", appId: app.appId },
          `Asked Slack admins to approve HuddleFM's app ${app.appId}`,
        );
        status = "app_approval_request_pending";
      }
    }
    if (status === "app_approval_request_pending") {
      const outcome = await awaitApproval(app);
      if (outcome === "approved") continue;
      if (outcome === "pending") {
        if (previous) {
          log.warn(
            { event: "slack_app_approval_pending", appId: app.appId },
            `Slack app ${app.appId} is still waiting for an admin's approval of its changes; carrying on with its current permissions`,
          );
          return previous;
        }
        log.error(
          { event: "slack_app_approval_pending", appId: app.appId },
          `Slack app ${app.appId} is still waiting for an admin's approval`,
        );
        throw new SlackAppSetupError(
          `HuddleFM's Slack app ${app.appId} needs a Slack admin's approval before it can be installed. HuddleFM will check again when it next starts.`,
        );
      }
      status = "app_approval_request_denied";
    }
    if (status === "app_approval_request_denied") {
      if (previous) {
        log.warn(
          { event: "slack_app_approval_denied", appId: app.appId },
          `Slack admins did not approve the changes to app ${app.appId}; carrying on with its current permissions`,
        );
        return previous;
      }
      log.error(
        { event: "slack_app_approval_denied", appId: app.appId },
        `Slack admins did not approve app ${app.appId}`,
      );
      throw new SlackAppSetupError(
        `Slack admins did not approve HuddleFM's Slack app ${app.appId}. To ask again, delete it at ${appUrl(app.appId)} and restart HuddleFM.`,
      );
    }
    throw new Error(`apps.developerInstall failed: ${error}`);
  }
}

/**
 * The Slack app tokens HuddleFM runs with: the ones it was given, or else
 * those of the app it sets up for itself.
 */
export async function slackAppTokens(
  config: {
    workspaceUrl: string;
    xoxp?: string;
    xapp?: string;
    workspaceXoxc?: string;
    xoxd: string;
  },
  store: SlackAppStore,
) {
  if (config.xoxp && config.xapp)
    return { xoxp: config.xoxp, xapp: config.xapp };
  if (!config.workspaceXoxc)
    throw new SlackAppSetupError(
      "Set SLACK_XOXC, the workspace's own browser session token, so HuddleFM can set up its Slack app, or set SLACK_XOXP and SLACK_XAPP",
    );
  return setUpSlackApp({
    call: sessionCall({
      workspaceUrl: config.workspaceUrl,
      xoxc: config.workspaceXoxc,
      xoxd: config.xoxd,
    }),
    store,
    icon: async () =>
      Bun.file(new URL("./slack-app-icon.png", import.meta.url)),
  });
}
