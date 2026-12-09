import { useMemo } from 'react';
import {
  Permissions,
  ResourceType,
  PermissionTypes,
  LISTING_KIND_PERMISSION,
} from 'librechat-data-provider';
import type { ListingKind } from 'librechat-data-provider';
import { useGetStartupConfig } from '~/data-provider';
import { useHasAccess } from '~/hooks';

/** The resource a listing of each kind is published from. */
export const PUBLISH_SOURCE: Record<ListingKind, ResourceType> = {
  prompt: ResourceType.PROMPTGROUP,
  skill: ResourceType.SKILL,
  mcpServer: ResourceType.MCPSERVER,
  agent: ResourceType.AGENT,
};

/**
 * What the caller may do with a listing of this kind: publish needs Marketplace v2 on and the
 * role's `MARKETPLACE.PUBLISH`; offering it to everyone in the tenant needs the kind's
 * `SHARE_PUBLIC`. The server checks both again.
 */
export function usePublishAccess(kind: ListingKind) {
  const { data: config } = useGetStartupConfig();
  const publish = useHasAccess({
    permissionType: PermissionTypes.MARKETPLACE,
    permission: Permissions.PUBLISH,
  });
  const everyone = useHasAccess({
    permissionType: LISTING_KIND_PERMISSION[kind],
    permission: Permissions.SHARE_PUBLIC,
  });
  return useMemo(
    () => ({ canPublish: config?.marketplaceV2 === true && publish, canShareEveryone: everyone }),
    [config?.marketplaceV2, publish, everyone],
  );
}
