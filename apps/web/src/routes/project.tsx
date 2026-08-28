import { useEffect } from 'react';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConnectionState, ConnectionView, ProviderId } from '@zerotomvp/contract';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  disconnectProvider,
  fetchConnections,
  fetchSession,
  providerLabels,
  signOut,
  startAuthorization,
  type ConnectionsResponse,
} from '@/lib/api';

export const Route = createFileRoute('/project')({
  component: ProjectPage,
});

const stateLabels: Record<ConnectionState, string> = {
  not_connected: 'Not connected',
  connecting: 'Connecting…',
  connected: 'Connected',
  needs_reconnect: 'Needs attention',
  disconnected: 'Disconnected',
};

function stateVariant(state: ConnectionState): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (state === 'connected') return 'default';
  if (state === 'needs_reconnect') return 'destructive';
  if (state === 'connecting') return 'secondary';
  return 'outline';
}

function ProviderCard({
  connection,
  preview,
  available,
  onDisconnect,
}: {
  connection: ConnectionView;
  preview: string[];
  available: boolean;
  onDisconnect: (provider: ProviderId) => void;
}) {
  const { provider, state } = connection;
  const isLive = state === 'connected';

  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between gap-4 space-y-0">
        <div className="space-y-1.5">
          <CardTitle>{providerLabels[provider]}</CardTitle>
          <CardDescription>
            {connection.accountLabel ?? 'Grant access to your own account.'}
          </CardDescription>
        </div>
        <Badge variant={stateVariant(state)}>{stateLabels[state]}</Badge>
      </CardHeader>

      <CardContent className="space-y-4">
        {connection.message ? (
          <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {connection.message}
          </p>
        ) : null}

        {!isLive && available ? (
          <ul className="space-y-1 text-sm text-muted-foreground">
            {preview.map((line) => (
              <li key={line}>&middot; {line}</li>
            ))}
          </ul>
        ) : null}

        {!available ? (
          <p className="text-sm text-muted-foreground">
            This provider is not available yet on zerotomvp.
          </p>
        ) : null}

        <div className="flex gap-2">
          {isLive ? (
            <Button variant="outline" size="sm" onClick={() => onDisconnect(provider)}>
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
      </CardContent>
    </Card>
  );
}

function ProjectPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const session = useQuery({ queryKey: ['session'], queryFn: fetchSession });
  const connections = useQuery<ConnectionsResponse>({
    queryKey: ['connections'],
    queryFn: fetchConnections,
    enabled: Boolean(session.data?.viewer),
  });

  useEffect(() => {
    if (session.isSuccess && !session.data.viewer) void navigate({ to: '/' });
  }, [session.isSuccess, session.data, navigate]);

  const disconnect = useMutation({
    mutationFn: disconnectProvider,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['connections'] }),
  });

  const leave = useMutation({
    mutationFn: signOut,
    onSuccess: async () => {
      await queryClient.invalidateQueries();
      void navigate({ to: '/' });
    },
  });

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

      {connections.isLoading ? <p className="text-muted-foreground">Loading…</p> : null}

      <div className="grid gap-4">
        {connections.data?.connections.map((connection) => (
          <ProviderCard
            key={connection.provider}
            connection={connection}
            preview={connections.data.previews[connection.provider] ?? []}
            available={connections.data.available[connection.provider] ?? false}
            onDisconnect={(provider) => disconnect.mutate(provider)}
          />
        ))}
      </div>
    </main>
  );
}
