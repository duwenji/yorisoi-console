import v1 from './agent-tools.v1.json' with { type: 'json' };

/**
 * The tools the preparer may ask for (platform ADR-AGENT A-11・A-45), by version: a copy of platform's
 * docs/contracts/api/agent-tools.v{n}.json, which the validator's tests compare with core-agent's own. The
 * relay builds Bedrock's toolConfig from these and takes from the app only the version and the names.
 */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const AGENT_TOOLS: Record<number, ToolDefinition[]> = {
  [v1.version]: v1.tools as ToolDefinition[],
};
