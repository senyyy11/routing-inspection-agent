import { randomUUID } from 'node:crypto';

// Task IDs are minted by the agent platform. The fixed `agt_` prefix keeps them disjoint from IDs
// created by other platforms that also dispatch to the same robot dog.
export const AGENT_SOURCE_ID = 'inspection-agent';
export const generateAgentTaskId = () => 'agt_' + randomUUID().replaceAll('-', '');
export const isAgentTaskId = id => typeof id === 'string' && /^agt_[0-9a-f]{32}$/i.test(id);
