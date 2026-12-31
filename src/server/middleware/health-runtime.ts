import type { Request } from 'express';
import {
  getServerRuntimeStatus,
  type EffectiveCall,
  type RuntimeStatus,
} from '../../runtime/runtime-status.js';
import { isLocalOperatorRequest } from './auth.js';

/** What `/api/health` tells a caller that is not the direct local operator. */
export interface PublicRuntimeStatus {
  package: Pick<RuntimeStatus['package'], 'name' | 'version' | 'layout'>;
  execution: Pick<RuntimeStatus['execution'], 'kind' | 'version' | 'revision' | 'verified'>;
  lastEffectiveCall: EffectiveCall | null;
}

/**
 * Fields are listed one by one: a field added to `RuntimeStatus` stays private
 * until someone names it here. Paths, services, options and alerts stay local.
 */
export function toPublicRuntimeStatus(status: RuntimeStatus): PublicRuntimeStatus {
  const { package: identity, execution, lastEffectiveCall } = status;
  return {
    package: { name: identity.name, version: identity.version, layout: identity.layout },
    execution: {
      kind: execution.kind,
      version: execution.version,
      revision: execution.revision,
      verified: execution.verified,
    },
    lastEffectiveCall,
  };
}

/** The health route is mounted before authentication: only a direct local call sees everything. */
export function runtimeStatusForRequest(req: Request): RuntimeStatus | PublicRuntimeStatus {
  const status = getServerRuntimeStatus();
  return isLocalOperatorRequest(req) ? status : toPublicRuntimeStatus(status);
}
