const { CacheKeys } = require('librechat-data-provider');
const { createMarketplaceInstallers } = require('@librechat/api');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const { getSkillManagementFileSaver } = require('~/server/services/Endpoints/agents/skillDeps');
const { grantPermission, checkPermission } = require('~/server/services/PermissionService');
const { getMCPManager, getMCPServersRegistry } = require('~/config');
const { invalidateCachedTools, getAppConfig } = require('~/server/services/Config');
const { deleteSkillById } = require('~/server/services/Skills/deletion');
const { getLogStores } = require('~/cache');
const { distributedLock } = require('~/cache/distributedLock');
const db = require('~/models');

/** The Marketplace v2 installer for each kind, shared by the install routes and the repair sweep. */
const { installers, listingMCP } = createMarketplaceInstallers({
  db,
  grantPermission,
  checkPermission,
  getStrategyFunctions,
  deleteSkill: deleteSkillById,
  saveSkillFile: getSkillManagementFileSaver(),
  mcp: {
    getAppConfig,
    getMCPManager,
    invalidateCachedTools,
    lock: distributedLock,
    getRegistry: getMCPServersRegistry,
  },
  caches: {
    linkedInstructions: getLogStores(CacheKeys.AGENT_LINKED_INSTRUCTIONS),
    authUserDoc: getLogStores(CacheKeys.AUTH_USER_DOC),
  },
});

module.exports = { installers, listingMCP };
