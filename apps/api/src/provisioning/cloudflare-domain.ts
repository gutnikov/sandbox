import { eq } from 'drizzle-orm';
import type { TargetChoice } from '@zerotomvp/contract';
import type { Database } from '../db/client.js';
import { sandboxes } from '../db/schema.js';
import { callProvider, type CredentialDeps } from '../oauth/credentials.js';
import { ChoiceRequiredError, ProviderNotReadyError, UserActionRequiredError } from './errors.js';
import { findResource, forgetResource, reconcileOrCreate, updateResource } from './idempotency.js';
import { cloudflareRequest, findRecords, listZones } from './cloudflare-api.js';
import { railwayQuery } from './railway-api.js';
import { environmentIdFor } from './railway-service.js';
import type { StepContext, StepOutcome } from './runner.js';
import { findSelection } from './selections.js';

/** How long a domain may stay unverified before the step says so instead of waiting on. */
const VERIFY_TIMEOUT_MS = 30 * 60_000;
const POLL_INTERVAL_MS = 30_000;

export interface CloudflareProvisioningDeps extends CredentialDeps {
  db: Database;
  targetPort?: number;
  fetchImpl?: typeof globalThis.fetch;
}

interface RailwayDnsRecord {
  fqdn: string;
  recordType: string;
  requiredValue: string;
  currentValue: string | null;
  status: string;
  zone: string;
}

export async function listCloudflareZones(
  deps: CloudflareProvisioningDeps,
  userId: string,
): Promise<TargetChoice[]> {
  const zones = await callProvider(deps, { userId, provider: 'cloudflare' }, (token) =>
    listZones(token, deps.fetchImpl),
  );
  return zones.map((zone) => ({
    id: zone.id,
    label: zone.name,
    detail: zone.status === 'active' ? null : `zone is ${zone.status}`,
  }));
}

export function createCloudflareDnsStep(deps: CloudflareProvisioningDeps) {
  const fetchImpl = deps.fetchImpl;
  const targetPort = deps.targetPort ?? 3000;

  return async function bindDomain(context: StepContext): Promise<StepOutcome> {
    const service = await findResource(deps.db, context.sandboxId, 'railway_service');
    const project = await findResource(deps.db, context.sandboxId, 'railway_project');
    if (!service || !project) throw new Error('hosting must exist before a domain is bound');

    const selection = await findSelection(deps.db, context.sandboxId, 'cloudflare');
    if (!selection) {
      const choices = await listCloudflareZones(deps, context.userId);
      if (choices.length === 0) {
        throw new UserActionRequiredError(
          'This Cloudflare account has no domain zerotomvp can point at your sandbox.',
          'Add a domain to Cloudflare, then retry.',
        );
      }
      throw new ChoiceRequiredError(
        'Choose the domain this sandbox should answer on. zerotomvp adds one DNS record and touches nothing else.',
      );
    }

    const [sandbox] = await deps.db
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.id, context.sandboxId));
    const hostname = sandbox?.customHostname ?? `${context.slug}.${selection.targetLabel}`;
    if (!sandbox?.customHostname) {
      await deps.db
        .update(sandboxes)
        .set({ customHostname: hostname, updatedAt: new Date() })
        .where(eq(sandboxes.id, context.sandboxId));
    }

    // The hosting provider is asked first: the record's value has to come from it, not from a
    // constant we would have to keep in step with Railway (design.md decision 9).
    const environmentId = await environmentIdFor(deps, {
      sandboxId: context.sandboxId,
      userId: context.userId,
    });

    const required = await callProvider(
      deps,
      { userId: context.userId, provider: 'railway' },
      async (token) => {
        const query = <T>(document: string, variables: Record<string, unknown>) =>
          railwayQuery<T>(token, document, variables, fetchImpl);

        // Registering the same hostname twice counts against the plan's domain limit, so an
        // existing registration is found and reused rather than attempted again.
        const existing = await query<{
          domains: {
            customDomains: {
              id: string;
              domain: string;
              status: { dnsRecords: RailwayDnsRecord[] };
            }[];
          };
        }>(
          `query($p:String!,$e:String!,$s:String!){
             domains(projectId:$p, environmentId:$e, serviceId:$s){
               customDomains { id domain status { dnsRecords { fqdn recordType requiredValue currentValue status zone } } }
             }
           }`,
          { p: project.externalId, e: environmentId, s: service.externalId },
        );

        const match = existing.domains.customDomains.find((domain) => domain.domain === hostname);
        if (match) return { id: match.id, records: match.status.dnsRecords };

        const created = await query<{
          customDomainCreate: { id: string; status: { dnsRecords: RailwayDnsRecord[] } };
        }>(
          `mutation($input:CustomDomainCreateInput!){
             customDomainCreate(input:$input){
               id status { dnsRecords { fqdn recordType requiredValue currentValue status zone } }
             }
           }`,
          {
            input: {
              domain: hostname,
              projectId: project.externalId,
              environmentId,
              serviceId: service.externalId,
              targetPort,
            },
          },
        );

        return {
          id: created.customDomainCreate.id,
          records: created.customDomainCreate.status.dnsRecords,
        };
      },
    );

    const record = required.records[0];
    if (!record) throw new Error('hosting asked for no DNS record');
    const recordType = dnsTypeOf(record.recordType);

    // Rebinding to a different hostname must not reuse the record of the previous one. The old
    // record is left in the zone untouched - removing it is the user's call, not ours.
    let recorded = await findResource(deps.db, context.sandboxId, 'cloudflare_record');
    if (recorded && recorded.metadata?.fqdn !== record.fqdn) {
      await forgetResource(deps.db, context.sandboxId, 'cloudflare_record');
      recorded = null;
    }

    // A recorded resource short-circuits reconciliation, so a stale value has to be corrected
    // here rather than in `find`. Hosting rotates the address it asks for - seen live when a
    // recreated custom domain wanted a different target - and our own record is ours to fix.
    if (recorded && recorded.metadata?.value !== record.requiredValue) {
      await callProvider(deps, { userId: context.userId, provider: 'cloudflare' }, (token) =>
        cloudflareRequest(
          token,
          {
            method: 'PATCH',
            path: `/zones/${selection.targetId}/dns_records/${recorded!.externalId}`,
            body: { content: record.requiredValue },
          },
          fetchImpl,
        ),
      );
      await updateResource(deps.db, context.sandboxId, 'cloudflare_record', {
        metadata: { fqdn: record.fqdn, value: record.requiredValue, boundAt: Date.now() },
      });
      recorded = await findResource(deps.db, context.sandboxId, 'cloudflare_record');
    }

    const bound = await reconcileOrCreate({
      db: deps.db,
      sandboxId: context.sandboxId,
      kind: 'cloudflare_record',

      async find() {
        const existing = await callProvider(
          deps,
          { userId: context.userId, provider: 'cloudflare' },
          (token) => findRecords(token, selection.targetId, record.fqdn, fetchImpl),
        );
        const match = existing.find((candidate) => candidate.type === recordType);
        if (!match) return null;

        // Someone else's record with the same name is never overwritten silently.
        if (match.content !== record.requiredValue) {
          throw new UserActionRequiredError(
            `${record.fqdn} already points at ${match.content}, not at your sandbox.`,
            `Remove or change that ${recordType} record in Cloudflare, then retry - zerotomvp will not overwrite it.`,
          );
        }
        return { externalId: match.id, metadata: { fqdn: record.fqdn, value: match.content } };
      },

      async create() {
        const created = await callProvider(
          deps,
          { userId: context.userId, provider: 'cloudflare' },
          (token) =>
            cloudflareRequest<{ id: string }>(
              token,
              {
                method: 'POST',
                path: `/zones/${selection.targetId}/dns_records`,
                body: {
                  type: recordType,
                  name: record.fqdn,
                  content: record.requiredValue,
                  ttl: 1,
                  // Unproxied: the hosting provider has to see the record to verify ownership and
                  // issue a certificate.
                  proxied: false,
                  comment: 'Created by zerotomvp',
                },
              },
              fetchImpl,
            ),
        );
        return {
          externalId: created.id,
          metadata: { fqdn: record.fqdn, value: record.requiredValue },
        };
      },
    });

    // A record created just now starts its own clock for the verification wait.
    if (bound.origin !== 'recorded') {
      await updateResource(deps.db, context.sandboxId, 'cloudflare_record', {
        metadata: { fqdn: record.fqdn, value: record.requiredValue, boundAt: Date.now() },
      });
    }

    await deps.db
      .update(sandboxes)
      .set({ customHostname: hostname, updatedAt: new Date() })
      .where(eq(sandboxes.id, context.sandboxId));

    return { resourceRef: hostname };
  };
}

/** Railway names record types as enum values; DNS - and Cloudflare - use the bare type. */
function dnsTypeOf(railwayType: string): string {
  return railwayType.replace(/^DNS_RECORD_TYPE_/, '');
}

export function createDomainVerifyStep(deps: CloudflareProvisioningDeps) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  return async function verifyDomain(context: StepContext): Promise<StepOutcome> {
    const [sandbox] = await deps.db
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.id, context.sandboxId));
    const hostname = sandbox?.customHostname;
    if (!hostname) throw new Error('no hostname was bound');

    const service = await findResource(deps.db, context.sandboxId, 'railway_service');
    const project = await findResource(deps.db, context.sandboxId, 'railway_project');
    if (!service || !project) throw new Error('hosting must exist before a domain can be verified');
    const environmentId = await environmentIdFor(deps, {
      sandboxId: context.sandboxId,
      userId: context.userId,
    });

    // The hosting provider is the authority on whether this hostname reaches this service.
    // A plain HTTPS check is not: a wildcard record in the zone will happily answer 200 from
    // something else entirely, which is exactly what happened the first time this ran.
    const status = await callProvider(
      deps,
      { userId: context.userId, provider: 'railway' },
      (token) =>
        railwayQuery<{
          domains: {
            customDomains: {
              domain: string;
              status: { verified: boolean; certificateStatus: string | null };
            }[];
          };
        }>(
          token,
          `query($p:String!,$e:String!,$s:String!){
           domains(projectId:$p, environmentId:$e, serviceId:$s){
             customDomains { domain status { verified certificateStatus } }
           }
         }`,
          { p: project.externalId, e: environmentId, s: service.externalId },
          fetchImpl,
        ),
    );

    const domain = status.domains.customDomains.find((candidate) => candidate.domain === hostname);
    if (!domain) throw new Error(`${hostname} is not registered on the hosting service`);

    // Anchored to when the record was created, not to the sandbox's last write: anything that
    // touches the sandbox would otherwise keep pushing the deadline away.
    const record = await findResource(deps.db, context.sandboxId, 'cloudflare_record');
    const boundAtValue = record?.metadata?.boundAt;
    const boundAt =
      typeof boundAtValue === 'number'
        ? boundAtValue
        : (record?.createdAt?.getTime() ?? Date.now());
    const overdue = Date.now() - boundAt > VERIFY_TIMEOUT_MS;

    if (!domain.status.verified) {
      if (overdue) {
        throw new UserActionRequiredError(
          `${hostname} has not been verified by the hosting provider within ${Math.round(VERIFY_TIMEOUT_MS / 60_000)} minutes (certificate: ${domain.status.certificateStatus ?? 'unknown'}).`,
          'Check the DNS record and the domain on Railway, then retry.',
        );
      }
      throw new ProviderNotReadyError(
        new Date(Date.now() + POLL_INTERVAL_MS),
        `Waiting for the hosting provider to verify ${hostname} (certificate: ${domain.status.certificateStatus ?? 'pending'}).`,
      );
    }

    // Verified by the provider and answering: only now is it the sandbox's address.
    const answered = await fetchImpl(`https://${hostname}/healthz`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);

    if (!answered?.ok) {
      if (overdue) {
        throw new UserActionRequiredError(
          `${hostname} is verified by the hosting provider but does not answer over HTTPS.`,
          'Check the deployment on Railway, then retry.',
        );
      }
      throw new ProviderNotReadyError(
        new Date(Date.now() + POLL_INTERVAL_MS),
        `${hostname} is verified; waiting for it to start answering.`,
      );
    }

    await deps.db
      .update(sandboxes)
      .set({ liveUrl: `https://${hostname}`, updatedAt: new Date() })
      .where(eq(sandboxes.id, context.sandboxId));

    return { resourceRef: hostname };
  };
}
