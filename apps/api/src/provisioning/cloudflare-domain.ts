import { eq } from 'drizzle-orm';
import type { TargetChoice } from '@zerotomvp/contract';
import type { Database } from '../db/client.js';
import { sandboxes } from '../db/schema.js';
import { callProvider, type CredentialDeps } from '../oauth/credentials.js';
import { ChoiceRequiredError, ProviderNotReadyError, UserActionRequiredError } from './errors.js';
import { findResource, reconcileOrCreate } from './idempotency.js';
import { cloudflareRequest, findRecords, listZones } from './cloudflare-api.js';
import { railwayQuery } from './railway-api.js';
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
    const required = await callProvider(
      deps,
      { userId: context.userId, provider: 'railway' },
      async (token) => {
        const environmentId = project.metadata?.environmentId;
        if (typeof environmentId !== 'string') throw new Error('hosting environment is unknown');

        const existing = await findResource(deps.db, context.sandboxId, 'railway_domain');
        void existing;

        const created = await railwayQuery<{
          customDomainCreate: { id: string; status: { dnsRecords: RailwayDnsRecord[] } };
        }>(
          token,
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
          fetchImpl,
        ).catch(async (error: Error) => {
          // Already registered here: read it back rather than treating it as a conflict.
          if (!/already exists|already in use|taken/i.test(error.message)) throw error;
          const found = await railwayQuery<{
            domains: {
              customDomains: {
                id: string;
                domain: string;
                status: { dnsRecords: RailwayDnsRecord[] };
              }[];
            };
          }>(
            token,
            `query($p:String!,$e:String!,$s:String!){
               domains(projectId:$p, environmentId:$e, serviceId:$s){
                 customDomains { id domain status { dnsRecords { fqdn recordType requiredValue currentValue status zone } } }
               }
             }`,
            { p: project.externalId, e: environmentId, s: service.externalId },
            fetchImpl,
          );
          const match = found.domains.customDomains.find((domain) => domain.domain === hostname);
          if (!match) throw error;
          return { customDomainCreate: { id: match.id, status: match.status } };
        });

        return {
          id: created.customDomainCreate.id,
          records: created.customDomainCreate.status.dnsRecords,
        };
      },
    );

    const record = required.records[0];
    if (!record) throw new Error('hosting asked for no DNS record');

    await reconcileOrCreate({
      db: deps.db,
      sandboxId: context.sandboxId,
      kind: 'cloudflare_record',

      async find() {
        const existing = await callProvider(
          deps,
          { userId: context.userId, provider: 'cloudflare' },
          (token) => findRecords(token, selection.targetId, record.fqdn, fetchImpl),
        );
        const match = existing.find((candidate) => candidate.type === record.recordType);
        if (!match) return null;

        // Someone else's record with the same name is never overwritten silently.
        if (match.content !== record.requiredValue) {
          throw new UserActionRequiredError(
            `${record.fqdn} already points at ${match.content}, not at your sandbox.`,
            `Remove or change that ${record.recordType} record in Cloudflare, then retry - zerotomvp will not overwrite it.`,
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
                  type: record.recordType,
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

    await deps.db
      .update(sandboxes)
      .set({ customHostname: hostname, updatedAt: new Date() })
      .where(eq(sandboxes.id, context.sandboxId));

    return { resourceRef: hostname };
  };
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

    const started = sandbox.updatedAt.getTime();

    // Live truth, not bookkeeping: the domain counts as bound when it answers over HTTPS.
    const answered = await fetchImpl(`https://${hostname}/healthz`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);

    if (answered?.ok) {
      await deps.db
        .update(sandboxes)
        .set({ liveUrl: `https://${hostname}`, updatedAt: new Date() })
        .where(eq(sandboxes.id, context.sandboxId));
      return { resourceRef: hostname };
    }

    if (Date.now() - started > VERIFY_TIMEOUT_MS) {
      throw new UserActionRequiredError(
        `${hostname} has not started answering over HTTPS within ${Math.round(VERIFY_TIMEOUT_MS / 60_000)} minutes.`,
        'Check the domain on Railway for a certificate or verification error, then retry.',
      );
    }

    throw new ProviderNotReadyError(
      new Date(Date.now() + POLL_INTERVAL_MS),
      `Waiting for ${hostname}: DNS has to propagate and a certificate has to be issued.`,
    );
  };
}
