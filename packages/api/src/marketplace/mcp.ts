import { logger } from '@librechat/data-schemas';
import {
  ResourceType,
  PrincipalType,
  AccessRoleIds,
  ListingErrorCodes,
  getMarketplaceConfig,
} from 'librechat-data-provider';
import type { MCPOptions, TMarketplaceConfigInput } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { AddServerResult, ParsedServerConfig } from '~/mcp/types';
import type { ApprovalCommit, ApprovedListing } from './approval';
import type { TakedownStepHandler } from './moderation/jobs';
import type { DistributedLock } from '~/cache/lock';
import { isMCPDomainNotAllowedError, MCPCommittedWriteError } from '~/mcp/errors';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createDistributedLock } from '~/cache/lock';

type Methods = Pick<
  AllMethods,
  | 'getListing'
  | 'getListingVersion'
  | 'setListingMaterialized'
  | 'setListingMaterializedVersion'
  | 'setListingVersionTools'
  | 'findMCPServerByObjectId'
  | 'findMCPServerByListingId'
  | 'findMCPServerViewerEntries'
  | 'findMCPServerViewerUserIds'
  | 'findMCPServerOAuthTokenUserIds'
  | 'orphanListingInstalls'
>;

/** The registry operations a marketplace server goes through, the same ones a user server does. */
export interface ListingMCPRegistry {
  addListingServer(
    config: MCPOptions,
    authorId: string,
    listingId: string,
    reservedServerNames?: Iterable<string>,
  ): Promise<AddServerResult>;
  inspectServerUpdate(
    serverName: string,
    config: MCPOptions,
    storageLocation: 'DB',
    userId?: string,
  ): Promise<ParsedServerConfig>;
  commitDBServerUpdate(
    serverName: string,
    parsedConfig: ParsedServerConfig,
    userId: string,
  ): Promise<unknown>;
  removeServer(serverName: string, storageLocation: 'DB', userId?: string): Promise<boolean>;
  invalidateServerAccess(serverName: string, userId: string): Promise<void>;
}

export interface ListingMCPDeps {
  db: Methods;
  getRegistry: () => ListingMCPRegistry;
  /** Moves the shared tool-catalog fence, so every replica drops its connection on next use. */
  invalidateCachedTools: (options: { userId: string; serverName: string }) => Promise<unknown>;
  /** This process's connection manager; closing a user's connection is what server deletion does. */
  getMCPManager: () =>
    | { disconnectUserConnection: (userId: string, serverName: string) => Promise<unknown> }
    | null
    | undefined;
  grantPermission: (params: {
    principalType: string;
    principalId: string;
    resourceType: string;
    resourceId: string;
    accessRoleId: string;
    grantedBy: string;
  }) => Promise<unknown>;
  deleteAclEntries: (filter: Record<string, unknown>) => Promise<unknown>;
  /**
   * The base app config: the MCP server names it defines are reserved, so a listing's server
   * never takes one, as a user server's create path reserves them.
   */
  getAppConfig?: () => Promise<
    | {
        mcpConfig?: Record<string, unknown> | null;
        /** `marketplace.mcp.lockMs` is read from here. */
        config?: { marketplace?: TMarketplaceConfigInput } | null;
      }
    | null
    | undefined
  >;
  /** Serializes server creation and repair per listing across replicas; in-process when omitted. */
  lock?: DistributedLock;
}

/** The tool names inspection found, as `ParsedServerConfig.tools` lists them. */
function toolNames(config: ParsedServerConfig): string[] {
  return (config.tools ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

function notMaterialized(error: unknown): Error {
  const code = isMCPDomainNotAllowedError(error)
    ? ListingErrorCodes.HOST_UNRESOLVED
    : ListingErrorCodes.SERVER_UNAVAILABLE;
  return Object.assign(new Error('MCP server not materialized', { cause: error }), { code });
}

export interface ListingMCP {
  /**
   * `beforeApprove` for MCP listings: inspects the version (creating the server on a first
   * approval) and returns the step that moves the live server to it once the approval lands.
   */
  materialize(approved: ApprovedListing): Promise<ApprovalCommit | void>;
  /**
   * The server installs should use: when an earlier approval's commit failed, the latest
   * approved config is applied first, so a failed commit heals on next use. `behind` says that
   * repair failed and the server still runs an older approved config.
   */
  current(listingId: string): Promise<{
    id: string;
    serverName: string;
    requiresOAuth?: boolean;
    needsAuth?: boolean;
    behind?: boolean;
  } | null>;
  /** The server a listing materialized, by name, or null before its first approval. */
  serverFor(listingId: string): Promise<{
    id: string;
    serverName: string;
    requiresOAuth?: boolean;
    needsAuth?: boolean;
  } | null>;
  /** Lets one installer use the server: a USER VIEW row only the marketplace writes. */
  grant(serverId: string, serverName: string, userId: string): Promise<void>;
  /** Removes that row on uninstall and drops the installer's live connection. */
  revoke(serverId: string, serverName: string, userId: string): Promise<void>;
  /** The takedown job's `mcpServer` step. */
  takedown: TakedownStepHandler;
}

/**
 * One marketplace-owned MCP server per listing. The first approval creates it from the approved
 * payload through the registry, so it is inspected, domain-checked, sanitized and encrypted like
 * any user server, and it gets no owner; later approvals update it through the registry's update
 * path, which invalidates the read caches on every replica.
 */
const configNeedsAuth = (
  config: { apiKey?: unknown; oauth?: unknown; requiresOAuth?: boolean } | undefined,
): boolean => config?.apiKey != null || config?.oauth != null || config?.requiresOAuth === true;

/** The error a worker throws once its listing lock lapsed; the next use repairs the server. */
const lockLost = (): Error =>
  Object.assign(new Error('MCP server lock lost'), { code: ListingErrorCodes.SERVER_UNAVAILABLE });

export function createListingMCP(deps: ListingMCPDeps): ListingMCP {
  async function serverFor(listingId: string) {
    const listing = await deps.db.getListing(listingId);
    const server = listing?.materializedId
      ? await deps.db.findMCPServerByObjectId(listing.materializedId.toString())
      : /** A server created before its id was recorded on the listing is still the listing's. */
        await deps.db.findMCPServerByListingId(listingId);
    if (server && !listing?.materializedId) {
      await deps.db.setListingMaterialized(listingId, server._id.toString());
    }
    return server
      ? {
          id: server._id.toString(),
          serverName: server.serverName,
          /** Set by inspection when the server asks for OAuth it did not declare. */
          requiresOAuth:
            (server.config as { requiresOAuth?: boolean } | undefined)?.requiresOAuth === true,
          /** Whether the materialized config asks the user for a key or a sign-in. */
          needsAuth: configNeedsAuth(server.config),
        }
      : null;
  }

  /**
   * Moves each user's access generation, drops their cached tools and closes their connection;
   * every step runs even when another fails. With `strict`, a failure is thrown after all ran,
   * so an uninstall keeps its row and can be retried; otherwise it is logged (with the server
   * gone, no replica can open it again).
   */
  async function fence(
    userIds: Iterable<string>,
    serverName: string,
    strict = false,
  ): Promise<void> {
    const results = await Promise.all(
      [...new Set(userIds)].map((userId) =>
        Promise.allSettled([
          deps.getRegistry().invalidateServerAccess(serverName, userId),
          deps.invalidateCachedTools({ userId, serverName }),
          deps.getMCPManager()?.disconnectUserConnection(userId, serverName),
        ]),
      ),
    );
    const failure = results
      .flat()
      .find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (!failure) {
      return;
    }
    logger.warn('[marketplace] MCP connection fence failed', getSafeErrorMetadata(failure.reason));
    if (strict) {
      throw failure.reason;
    }
  }

  const lock = deps.lock ?? createDistributedLock();

  /** Runs `work` holding the listing's server lock; a busy lock refuses with a retryable code. */
  async function locked<T>(
    listingId: string,
    work: (held: () => boolean) => Promise<T>,
  ): Promise<T> {
    const key = `marketplace:listing-mcp:${listingId}`;
    const app = await deps.getAppConfig?.();
    const ms = getMarketplaceConfig(app?.config?.marketplace).mcp.lockMs;
    const token = await lock.acquire(key, ms);
    if (!token) {
      throw Object.assign(new Error('MCP server busy'), {
        code: ListingErrorCodes.SERVER_UNAVAILABLE,
      });
    }
    /** Inspection can take long: keep the lock alive until the work is done. */
    let lost = false;
    const heartbeat = setInterval(
      () =>
        void lock
          .extend(key, token, ms)
          .then((extended) => {
            lost ||= extended === false;
          })
          .catch(() => {
            /** An unconfirmed renewal fails closed: another replica may hold the lock now. */
            lost = true;
          }),
      Math.floor(ms / 3),
    );
    heartbeat.unref?.();
    try {
      return await work(() => !lost);
    } finally {
      clearInterval(heartbeat);
      await lock.release(key, token).catch(() => false);
    }
  }

  /**
   * Inspects the version, creating the server on a first approval (re-checked under the lock, so
   * two approvals never create two servers), and returns the step that moves the live server.
   */
  async function prepare(
    { listingId, versionId }: ApprovedListing,
    held: () => boolean = () => true,
  ): Promise<ApprovalCommit> {
    const [listing, version] = await Promise.all([
      deps.db.getListing(listingId),
      deps.db.getListingVersion(listingId, versionId),
    ]);
    if (!listing || !version) {
      throw Object.assign(new Error('listing unavailable'), {
        code: ListingErrorCodes.NOT_FOUND,
      });
    }
    const config = version.payload as unknown as MCPOptions;
    const authorId = listing.ownerId.toString();
    const registry = deps.getRegistry();
    const existing = await serverFor(listingId);
    let parsed: ParsedServerConfig;
    let created: { serverName: string; id: string } | undefined;
    try {
      if (existing) {
        /** Inspection only: installers keep the approved config until this approval lands. */
        parsed = await registry.inspectServerUpdate(existing.serverName, config, 'DB', authorId);
      } else {
        /** A first server has no grants yet, so nobody reaches it before the approval. */
        const reserved = Object.keys((await deps.getAppConfig?.())?.mcpConfig ?? {});
        /** A first server is created once, under the lock: a worker whose lock lapsed creates none. */
        if (!held()) {
          throw lockLost();
        }
        const added = await registry.addListingServer(config, authorId, listingId, reserved);
        parsed = added.config;
        created = { serverName: added.serverName, id: added.config.dbId ?? '' };
        if (added.config.dbId) {
          await deps.db.setListingMaterialized(listingId, added.config.dbId);
        }
      }
    } catch (error) {
      throw notMaterialized(error);
    }
    return async (held: () => boolean = () => true) => {
      /**
       * Approval only moves the listing forward, so an older version approved after a newer
       * one is recorded but must not roll the shared server back to its config.
       */
      const current = await deps.db.getListing(listingId);
      const latest = current?.latestVersionId?.toString() === versionId;
      /**
       * The latest version's config is applied even to a server this step created: an older
       * approval may have committed its own config onto that server in the meantime.
       */
      const target =
        existing ?? (created ? { serverName: created.serverName, id: created.id } : null);
      /** A worker whose lock lapsed writes nothing: the next use repairs the server under the lock. */
      if (!held()) {
        throw lockLost();
      }
      if (target && latest) {
        try {
          await registry.commitDBServerUpdate(target.serverName, parsed, authorId);
        } catch (error) {
          throw notMaterialized(error);
        }
        if (!held()) {
          throw lockLost();
        }
        /** Installers reconnect to the new config: their tool caches and live connections go. */
        const entries = await deps.db.findMCPServerViewerEntries(target.id);
        const [viewers, holders] = await Promise.all([
          deps.db.findMCPServerViewerUserIds(entries),
          deps.db.findMCPServerOAuthTokenUserIds(target.serverName),
        ]);
        /** A failed fence fails the commit: the version is not recorded, so the next use repairs and fences again. */
        await fence([...viewers, ...holders], target.serverName, true);
      }
      await deps.db.setListingVersionTools(versionId, toolNames(parsed));
      /** Only the latest version is recorded; an older one leaves the next use to repair the server. */
      if (latest) {
        /** A lapsed lock records nothing: the next use sees the version behind and repairs it. */
        if (!held()) {
          throw lockLost();
        }
        await deps.db.setListingMaterializedVersion(listingId, version.version);
      }
    };
  }

  return {
    serverFor,

    /** Both halves hold the listing's lock, so a repair never interleaves with an approval. */
    materialize: async (approved) => {
      if (approved.kind !== 'mcpServer') {
        return undefined;
      }
      const commit = await locked(approved.listingId, (held) => prepare(approved, held));
      return () => locked(approved.listingId, commit);
    },

    async current(listingId) {
      const listing = await deps.db.getListing(listingId);
      const stale =
        listing?.materializedId != null &&
        listing.latestVersionId != null &&
        (listing.materializedVersion ?? 0) < (listing.latestVersion ?? 0);
      let behind = false;
      if (stale) {
        try {
          await locked(listingId, async (held) => {
            /**
             * Re-read under the lock: a takedown that finished meanwhile leaves nothing to repair,
             * and a newer approval or a repair that already ran sets what is still behind.
             */
            const now = await deps.db.getListing(listingId);
            if (
              !now?.latestVersionId ||
              now.state === 'removed' ||
              (now.materializedVersion ?? 0) >= (now.latestVersion ?? 0)
            ) {
              return;
            }
            const commit = await prepare(
              {
                listingId,
                versionId: now.latestVersionId.toString(),
                kind: 'mcpServer',
              },
              held,
            );
            await commit(held);
          });
        } catch (error) {
          /** The previous config keeps serving; the next use tries again. */
          logger.warn('[marketplace] MCP server repair failed', getSafeErrorMetadata(error));
          behind = true;
        }
      }
      const server = await serverFor(listingId);
      return server && behind ? { ...server, behind } : server;
    },

    async grant(serverId, serverName, userId) {
      await deps.grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: serverId,
        accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
        grantedBy: userId,
      });
      await deps.getRegistry().invalidateServerAccess(serverName, userId);
    },

    async revoke(serverId, serverName, userId) {
      await deps.deleteAclEntries({
        resourceType: ResourceType.MCPSERVER,
        resourceId: serverId,
        principalType: PrincipalType.USER,
        principalId: userId,
      });
      await deps.getRegistry().invalidateServerAccess(serverName, userId);
      await fence([userId], serverName, true);
    },

    /**
     * Removes the server through the registry, which deletes every ACL row on it, tombstones its
     * name and invalidates the read caches on every replica. Then each installer's shared fence
     * moves and this process drops their connections, so no replica serves the server again.
     * Viewers are collected first; a rerun after the server is gone has nothing left to do.
     */
    async takedown({ listingId }) {
      /** Under the materialization lock, so a first approval's server cannot appear mid-takedown. */
      await locked(listingId, async () => {
        const listing = await deps.db.getListing(listingId);
        if (listing?.kind !== 'mcpServer') {
          return;
        }
        const server = await serverFor(listingId);
        if (!server) {
          await deps.db.orphanListingInstalls(listingId);
          return;
        }
        const entries = await deps.db.findMCPServerViewerEntries(server.id);
        const [viewers, holders] = await Promise.all([
          deps.db.findMCPServerViewerUserIds(entries),
          deps.db.findMCPServerOAuthTokenUserIds(server.serverName),
        ]);
        try {
          await deps
            .getRegistry()
            .removeServer(server.serverName, 'DB', listing.ownerId.toString());
        } catch (error) {
          if (!(error instanceof MCPCommittedWriteError)) {
            throw error;
          }
          /** The server row is gone but its ACL cleanup was not: finish it here, or a retry would find nothing. */
          await deps.deleteAclEntries({
            resourceType: ResourceType.MCPSERVER,
            resourceId: server.id,
          });
        }
        await fence([...viewers, ...holders], server.serverName);
        await deps.db.orphanListingInstalls(listingId);
      });
    },
  };
}
