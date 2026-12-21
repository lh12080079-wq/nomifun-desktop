/**
 * Connector registry for MCP & 技能 → 连接器.
 *
 * Connectors are generic user configuration (`connectors.generic` client
 * preference), not a vendor preset list. The retired Feishu preset is
 * migrated into one generic entry by `migrateLegacyFeishuConnector`; the
 * backend Feishu crate and knowledge-base Feishu data keep working as-is.
 */
import { configService } from './config/configService';
import type { GenericConnectorConfig } from './genericConfig';

export type { GenericConnectorConfig } from './genericConfig';

/** Generic connector id (user configuration record id). */
export type ConnectorId = string;

/**
 * Skills owned by an enabled connector are hidden from the ordinary skills
 * grid and managed on the connector entry instead. Before the one-time
 * migration has run (generic list still undefined) the legacy preset's skill
 * stays hidden so it does not briefly leak into the library.
 */
export const isConnectorProvidedSkill = (
  name: string,
  connectors?: GenericConnectorConfig[]
): boolean => {
  const list = connectors ?? configService.get('connectors.generic');
  if (list === undefined) return name === 'lark-cli';
  return list.some(
    (connector) => connector.enabled && (connector.providedSkills ?? []).includes(name)
  );
};

/** Id of the enabled connector providing a skill, if any. Before migration
 * the legacy preset's skill maps to the migrated entry id. */
export const connectorIdForSkill = (
  name: string,
  connectors?: GenericConnectorConfig[]
): ConnectorId | undefined => {
  const list = connectors ?? configService.get('connectors.generic');
  if (list === undefined) return name === 'lark-cli' ? 'migrated-feishu' : undefined;
  return list.find(
    (connector) => connector.enabled && (connector.providedSkills ?? []).includes(name)
  )?.id;
};
