import { useEffect, useMemo } from 'react';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ProviderId, SandboxView, StepView, TargetChoice } from '@zerotomvp/contract';
import { providerIds } from '@zerotomvp/contract';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { StepList } from '@/components/step-list';
import {
  chooseTarget,
  disconnectProvider,
  fetchConnections,
  fetchSandbox,
  fetchSession,
  fetchTargets,
  providerLabels,
  retryStep,
  signOut,
  startAuthorization,
  type ConnectionsResponse,
} from '@/lib/api';

export const Route = createFileRoute('/project')({
  component: ProjectPage,
});

/** Anything not terminal means the page is still watching something happen. */
function isSettled(sandbox: SandboxView | undefined): boolean {
  if (!sandbox) return true;
  return sandbox.steps.every((step) =>
    ['succeeded', 'blocked', 'failed', 'awaiting_choice', 'awaiting_user'].includes(step.state),
  );
}

function ProviderCard({
  provider,
  connection,
  steps,
  preview,
  available,
  choices,
  onChoose,
  onRetry,
  onDisconnect,
  busy,
}: {
  provider: ProviderId;
  connection: ConnectionsResponse['connections'][number] | undefined;
  steps: StepView[];
  preview: string[];
  available: boolean;
  choices: Record<string, TargetChoice[] | undefined>;
  onChoose: (provider: ProviderId, choice: TargetChoice) => void;
  onRetry: (step: string) => void;
  onDisconnect: (provider: ProviderId) => void;
  busy: boolean;
}) {
  const state = connection?.state ?? 'not_connected';
  const connected = state === 'connected';

  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between gap-4 space-y-0">
        <div className="space-y-1.5">
          <CardTitle>{providerLabels[provider]}</CardTitle>
          <CardDescription>
            {connection?.accountLabel ?? 'Grant access to your own account.'}
          </CardDescription>
        </div>
        <Badge
          variant={connected ? 'default' : state === 'needs_reconnect' ? 'destructive' : 'outline'}
        >
          {connected
            ? 'Connected'
            : state === 'needs_reconnect'
              ? 'Needs attention'
              : 'Not connected'}
        </Badge>
      </CardHeader>

      <CardContent className="space-y-4">
        {connection?.message ? (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {connection.message}
          </p>
        ) : null}

        {!connected && available ? (
          <ul className="space-y-1 text-sm text-muted-foreground">
            {preview.map((line) => (
              <li key={line}>&middot; {line}</li>
            ))}
          </ul>
        ) : null}

        {!available ? (
          <p className="text-sm text-muted-foreground">Not available on zerotomvp yet.</p>
        ) : null}

        <div className="flex gap-2">
          {connected ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => onDisconnect(provider)}
            >
              Disconnect
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={!available || state === 'connecting'}
              onClick={() => startAuthorization(provider, '/project')}
            >
              {state === 'needs_reconnect' ? 'Reconnect' : 'Connect'}
            </Button>
          )}
        </div>

        <StepList
          steps={steps}
          choices={choices}
          onChoose={onChoose}
          onRetry={onRetry}
          busy={busy}
        />
      </CardContent>
    </Card>
  );
}

function ProjectPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const session = useQuery({ queryKey: ['session'], queryFn: fetchSession });
  const signedIn = Boolean(session.data?.viewer);

  const connections = useQuery<ConnectionsResponse>({
    queryKey: ['connections'],
    queryFn: fetchConnections,
    enabled: signedIn,
  });

  const sandbox = useQuery({
    queryKey: ['sandbox'],
    queryFn: fetchSandbox,
    enabled: signedIn,
    // Poll while something is moving, then stop: a settled page does not need traffic.
    refetchInterval: (query) => (isSettled(query.state.data) ? false : 4000),
  });

  // Options are only fetched for a step that is actually asking for a decision.
  const asking = useMemo(
    () =>
      (sandbox.data?.steps ?? [])
        .filter((step) => step.state === 'awaiting_choice')
        .map((step) => step.provider),
    [sandbox.data],
  );

  const targetQueries = useQueries({
    queries: asking.map((provider) => ({
      queryKey: ['targets', provider],
      queryFn: () => fetchTargets(provider),
    })),
  });

  const choices = useMemo(() => {
    const map: Record<string, TargetChoice[] | undefined> = {};
    asking.forEach((provider, index) => {
      map[provider] = targetQueries[index]?.data;
    });
    return map;
  }, [asking, targetQueries]);

  useEffect(() => {
    if (session.isSuccess && !session.data.viewer) void navigate({ to: '/' });
  }, [session.isSuccess, session.data, navigate]);

  const refresh = () => queryClient.invalidateQueries();

  const choose = useMutation({
    mutationFn: ({ provider, choice }: { provider: ProviderId; choice: TargetChoice }) =>
      chooseTarget(provider, choice),
    onSuccess: refresh,
  });
  const retry = useMutation({ mutationFn: retryStep, onSuccess: refresh });
  const disconnect = useMutation({ mutationFn: disconnectProvider, onSuccess: refresh });
  const leave = useMutation({
    mutationFn: signOut,
    onSuccess: async () => {
      await queryClient.invalidateQueries();
      void navigate({ to: '/' });
    },
  });

  const busy = choose.isPending || retry.isPending || disconnect.isPending;
  const address = sandbox.data?.liveUrl ?? sandbox.data?.hostingUrl ?? null;

  return (
    <main className="mx-auto w-full max-w-3xl space-y-8 px-6 py-12">
      <header className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-3xl font-semibold tracking-tight">Your sandbox</h1>
          <p className="text-muted-foreground">
            Connect each provider to wire your sandbox end to end.
          </p>
        </div>
        {session.data?.viewer ? (
          <div className="flex items-center gap-3">
            <span className="text-sm text-muted-foreground">{session.data.viewer.githubLogin}</span>
            <Button variant="ghost" size="sm" onClick={() => leave.mutate()}>
              Sign out
            </Button>
          </div>
        ) : null}
      </header>

      {address ? (
        <Card>
          <CardHeader className="space-y-1.5">
            <CardDescription>
              {sandbox.data?.liveUrl ? 'Your sandbox is live at' : 'Reachable for now at'}
            </CardDescription>
            <CardTitle className="text-xl">
              <a
                className="underline underline-offset-4"
                href={address}
                target="_blank"
                rel="noreferrer"
              >
                {address.replace(/^https:\/\//, '')}
              </a>
            </CardTitle>
            {!sandbox.data?.liveUrl && sandbox.data?.hostingUrl ? (
              <CardDescription>Your own domain takes over once it is verified.</CardDescription>
            ) : null}
          </CardHeader>
        </Card>
      ) : null}

      {sandbox.data?.check ? (
        <p className="text-sm text-muted-foreground">
          Repository check for{' '}
          <span className="font-mono text-xs">{sandbox.data.check.commitSha.slice(0, 7)}</span>:{' '}
          <span
            className={
              sandbox.data.check.state === 'failing'
                ? 'text-destructive'
                : sandbox.data.check.state === 'running'
                  ? ''
                  : 'text-foreground'
            }
          >
            {sandbox.data.check.state === 'failing'
              ? 'failing — hosting will deploy a broken commit'
              : sandbox.data.check.state === 'running'
                ? 'running'
                : 'passing'}
          </span>
          {sandbox.data.check.url ? (
            <>
              {' '}
              <a
                className="underline underline-offset-2"
                href={sandbox.data.check.url}
                target="_blank"
                rel="noreferrer"
              >
                view
              </a>
            </>
          ) : null}
        </p>
      ) : null}

      {sandbox.isLoading || connections.isLoading ? (
        <p className="text-muted-foreground">Loading…</p>
      ) : null}

      <div className="grid gap-4">
        {providerIds.map((provider) => (
          <ProviderCard
            key={provider}
            provider={provider}
            connection={connections.data?.connections.find((c) => c.provider === provider)}
            steps={(sandbox.data?.steps ?? []).filter((step) => step.provider === provider)}
            preview={connections.data?.previews[provider] ?? []}
            available={connections.data?.available[provider] ?? false}
            choices={choices}
            onChoose={(target, choice) => choose.mutate({ provider: target, choice })}
            onRetry={(step) => retry.mutate(step)}
            onDisconnect={(target) => disconnect.mutate(target)}
            busy={busy}
          />
        ))}
      </div>
    </main>
  );
}
