import type { ConnectorDescriptor, SourceConnector } from './connector-types.ts';

export interface ConnectorRegistry {
  register(connector: SourceConnector): void;
  get(id: string): SourceConnector | undefined;
  require(id: string): SourceConnector;
  list(): readonly SourceConnector[];
  descriptors(): readonly ConnectorDescriptor[];
  legacyPrefixOwners(): readonly { readonly prefix: string; readonly connector: SourceConnector }[];
  hasActiveRemote(): boolean;
}

export function createConnectorRegistry(): ConnectorRegistry {
  const connectors = new Map<string, SourceConnector>();
  const all = () => [...connectors.values()];
  return {
    register: connector => {
      connectors.set(connector.descriptor.id, connector);
    },
    get: id => connectors.get(id),
    require: id => {
      const found = connectors.get(id);
      if (!found) throw new Error(`Unknown connector: ${id}`);
      return found;
    },
    list: all,
    descriptors: () => all().map(c => c.descriptor),
    legacyPrefixOwners: () =>
      all().flatMap(connector =>
        connector.descriptor.legacyRoutePrefix
          ? [{ prefix: connector.descriptor.legacyRoutePrefix.replace(/\/+$/, ''), connector }]
          : [],
      ),
    hasActiveRemote: () => all().some(c => c.hasActiveRemote()),
  };
}
