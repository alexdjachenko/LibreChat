import { KeyRound } from 'lucide-react';
import { Button } from '@librechat/client';
import ServerInitializationSection from '~/components/MCP/ServerInitializationSection';
import MCPConfigDialog from '~/components/MCP/MCPConfigDialog';
import { useLocalize, useMCPServerManager } from '~/hooks';

/**
 * The Connect step for an installed MCP server that needs the user's own credentials: the same
 * sign-in and key controls the MCP settings use. The server is found by the name the install
 * reports; the title is only a fallback for an older server response.
 * OAuth is required when the listing declares it or the resolved server config says so (a server
 * can need it only after inspection).
 */
export default function Connect({
  serverName,
  title,
  oauth,
  credentials,
}: {
  serverName?: string;
  title: string;
  oauth: boolean;
  credentials: boolean;
}) {
  const localize = useLocalize();
  const manager = useMCPServerManager({});
  const { availableMCPServers } = manager;
  const configProps = manager.getConfigDialogProps();
  const server = availableMCPServers.find((item) =>
    serverName != null ? item.serverName === serverName : item.config.title === title,
  );
  if (server == null) {
    return (
      <p className="text-text-secondary text-sm">{localize('com_marketplace_connect_wait')}</p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="text-text-secondary text-sm">{localize('com_marketplace_connect_hint')}</p>
      <ServerInitializationSection
        serverName={server.serverName}
        requiresOAuth={oauth || server.config.requiresOAuth === true}
        hasCustomUserVars={credentials}
      />
      {credentials && (
        <Button
          variant="outline"
          onClick={(event) =>
            manager.getServerStatusIconProps(server.serverName)?.onConfigClick(event)
          }
        >
          <KeyRound className="size-4" aria-hidden="true" />
          {localize('com_nav_mcp_configure_server', { 0: server.serverName })}
        </Button>
      )}
      {configProps && <MCPConfigDialog {...configProps} />}
    </div>
  );
}
