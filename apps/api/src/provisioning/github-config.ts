import sodium from 'libsodium-wrappers';
import { githubRequest } from './github-api.js';

/**
 * Repository configuration the delivery pipeline needs. Secrets are sealed with the
 * repository's own public key, so the value only exists in the clear inside this process.
 */
export interface RepoTarget {
  accessToken: string;
  owner: string;
  repo: string;
  fetchImpl?: typeof globalThis.fetch;
}

export async function enableActions(target: RepoTarget): Promise<void> {
  await githubRequest(
    target.accessToken,
    {
      method: 'PUT',
      path: `/repos/${target.owner}/${target.repo}/actions/permissions`,
      body: { enabled: true, allowed_actions: 'all' },
    },
    target.fetchImpl,
  );
}

export async function putSecret(target: RepoTarget, name: string, value: string): Promise<void> {
  const { body } = await githubRequest<{ key_id: string; key: string }>(
    target.accessToken,
    { path: `/repos/${target.owner}/${target.repo}/actions/secrets/public-key` },
    target.fetchImpl,
  );
  if (!body) throw new Error('GitHub returned no repository public key');

  await sodium.ready;
  const sealed = sodium.crypto_box_seal(
    sodium.from_string(value),
    sodium.from_base64(body.key, sodium.base64_variants.ORIGINAL),
  );

  await githubRequest(
    target.accessToken,
    {
      method: 'PUT',
      path: `/repos/${target.owner}/${target.repo}/actions/secrets/${name}`,
      body: {
        encrypted_value: sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL),
        key_id: body.key_id,
      },
    },
    target.fetchImpl,
  );
}

/** Variables are not secret, so they are written in the clear and updated in place. */
export async function putVariable(target: RepoTarget, name: string, value: string): Promise<void> {
  const created = await githubRequest(
    target.accessToken,
    {
      method: 'POST',
      path: `/repos/${target.owner}/${target.repo}/actions/variables`,
      body: { name, value },
      expect: [409],
    },
    target.fetchImpl,
  );

  if (created.status === 409) {
    await githubRequest(
      target.accessToken,
      {
        method: 'PATCH',
        path: `/repos/${target.owner}/${target.repo}/actions/variables/${name}`,
        body: { name, value },
      },
      target.fetchImpl,
    );
  }
}
