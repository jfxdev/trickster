import type { PluginAcquisition } from '../../application/plugins/acquisition/plugin-acquisition.js';
import type { PluginMaintenance } from '../../application/plugins/maintenance.js';
import type { PluginManager } from '../../application/plugins/plugin-manager.js';
import type { ProviderDiagnostics } from '../../application/provider-diagnostics.js';

/**
 * What administration may use. The services check neither who is calling nor where a request comes from, so only
 * routes behind the operator's password or session may get them.
 */
export interface AdminServices {
  readonly maintenance?: PluginMaintenance;
  readonly diagnostics: ProviderDiagnostics;
  readonly declarative?: {
    readonly plugins: Pick<PluginManager, 'status'>;
    readonly error?: string;
  };
  /** Absent if the operator lists the plugins in the configuration, which leaves nothing to manage here. */
  readonly managed:
    | {
        readonly plugins: Omit<PluginManager, 'inspect' | 'install' | 'close'>;
        readonly acquisition: Omit<PluginAcquisition, 'close'>;
      }
    | undefined;
}
